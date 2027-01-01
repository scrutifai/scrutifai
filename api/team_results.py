"""A team's results and saved files for the team page (docs/superpowers/plans/ws-g-report.md).

- `deliver`: the Lead marks the finished files (under /home/agent/team or its /home/agent/output) as the team's
  results, each with a one-line note. Kept on the team (`Team.deliverables`). With none delivered, the results are the
  files under /home/agent/team/final/.
- `results`: what the Results section shows: each file with its note, size, a download link and, for a picture once
  saved, a small thumbnail. Live, files come from the Lead's computer; after the stop, from the saved outputs.
- `outputs`: one computer's saved files, asked for only when the owner opens that computer in All files.
- Links: the page never fetches a file into memory. It asks for a signed link (`link`) and the browser downloads it.
- Zips are streamed from the saved files as they are read, never built whole, and leave out hidden files
  (api.teams.hidden_file) unless asked.
- Thumbnails: a JPEG at most THUMB_PX wide, made once from the saved picture (or an output's own preview picture) and
  kept in storage next to the run's files.
- Recordings: a stopped computer's screen recording plays on the team page through a signed link (`link` kind
  "recording", then `recording`), with Range support so the player can seek, and downloads under a name that says whose
  it is.
- While the team is live, a computer's Save files now copy stands for its saved files (api.teams.files_kind): zips,
  `outputs` and saved single files (`copy_file`) work from it, and `results` offers the results zip once the copy
  holds any of them (docs/superpowers/plans/ws-j-report.md).
"""

import asyncio
import io
import re
import shlex
import uuid
import zipfile
from datetime import datetime, timezone
from urllib.parse import quote

from fastapi import HTTPException
from fastapi.responses import Response, StreamingResponse
from PIL import Image
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from api import teams as team_api
from api.file_links import signed_url
from api.routes import runs as runs_api
from core.sessions.lifecycle import LIVE, Status
from core.storage import get_storage, live_copy_key, output_key, preview_key
from core.storage.base import rel_path_ok
from db.models import Run, RunFile, Team

OUTPUT_DIR = "/home/agent/output"
FINAL_DIR = f"{team_api.TEAM_DIR}/final"
DELIVER_ROOTS = (team_api.TEAM_DIR, OUTPUT_DIR)
DELIVER_MAX = 50  # deliverables a team keeps
DELIVER_NOTE_MAX = 300
THUMB_PX = 480
THUMB_SOURCE_MAX = 80 * 1024 * 1024  # a picture bigger than this gets no thumbnail
LINK_TTL_S = 12 * 3600  # results stay on the page after the stop: their links last the evening
IMAGE_EXT = {"png", "jpg", "jpeg", "webp", "gif", "bmp"}
_LIVE = {s.value for s in LIVE}


def _is_image(path: str) -> bool:
    name = path.rsplit("/", 1)[-1].lower()
    return "." in name and name.rsplit(".", 1)[-1] in IMAGE_EXT


def _member(runs: list[Run], label) -> Run:
    run = next((r for r in runs if isinstance(label, str) and r.team_label.lower() == label.strip().lower()), None)
    if run is None:
        raise HTTPException(404, f"no member {label!r} in this team")
    return run


def _lead(runs: list[Run]) -> Run | None:
    return next((r for r in runs if r.team_role == "lead"), None)


def saved_place(runs: list[Run], label: str, path: str) -> tuple[Run, str] | None:
    """Where a computer path is kept after the stop: (run, output path). The shared folder is in the Lead's `team/`;
    /home/agent/output/x is that member's output x. None for anything else (files sent between agents)."""
    if path.startswith(team_api.TEAM_DIR + "/"):
        keeper = _lead(runs) or _member(runs, label)
        return keeper, "team/" + path[len(team_api.TEAM_DIR) + 1:]
    if path.startswith(OUTPUT_DIR + "/"):
        return _member(runs, label), path[len(OUTPUT_DIR) + 1:]
    return None


def _scope_saved(team: Team, runs: list[Run]) -> bool:
    return team_api._saved(team, runs)


# -- deliver ---------------------------------------------------------------------------------------


def _deliver_items(files, note) -> list[tuple[str, str | None]]:
    if note is not None and not isinstance(note, str):
        raise HTTPException(422, "note must be text")
    if not isinstance(files, list) or not files:
        raise HTTPException(422, "files must be a list of the finished files: paths, or {path, note}")
    if len(files) > DELIVER_MAX:
        raise HTTPException(422, f"deliver at most {DELIVER_MAX} files")
    out: list[tuple[str, str | None]] = []
    for f in files:
        path, own = (f, None) if isinstance(f, str) else ((f.get("path"), f.get("note")) if isinstance(f, dict) else (None, None))
        if own is not None and not isinstance(own, str):
            raise HTTPException(422, "a file's note must be text")
        try:
            norm = team_api.clean_path(path)
        except HTTPException:
            norm = None
        if norm is None or not any(norm.startswith(root + "/") for root in DELIVER_ROOTS):
            raise HTTPException(422, f"{path!r}: deliver files under {team_api.TEAM_DIR} or {OUTPUT_DIR}")
        text = ((own or note or "").strip() or None)
        out.append((norm, text[:DELIVER_NOTE_MAX] if text else None))
    return out


def _check_command(paths: list[str]) -> str:
    roots = "|".join(f"{root}/*" for root in DELIVER_ROOTS)
    q = " ".join(shlex.quote(p) for p in paths)
    return (
        f'for f in {q}; do r=$(realpath -e -- "$f" 2>/dev/null); case "$r" in {roots}) '
        "if [ -f \"$r\" ]; then printf 'OK %s\\t%s\\n' \"$(stat -c %s -- \"$r\")\" \"$f\"; continue; fi;; esac; "
        "printf 'NO\\t%s\\n' \"$f\"; done"
    )


async def deliver(db: AsyncSession, hub, team_id: uuid.UUID, lead_run_id: uuid.UUID, files, note=None) -> dict:
    """The Lead's `deliver`: checks each file on its computer, then keeps it (with its note and size) among the team's
    results; a file delivered again gets its new note in its old place. HTTPException 422/409 when refused."""
    try:
        items = _deliver_items(files, note)
    except HTTPException:
        await db.rollback()
        raise
    team = await db.get(Team, team_id, populate_existing=True)
    lead = await db.get(Run, lead_run_id, populate_existing=True)
    if team is None or team.stopped_at is not None or lead is None or lead.status != Status.running.value:
        await db.rollback()
        raise HTTPException(409, "your computer is not running")
    host_name = await runs_api._host_name(db, lead)
    await db.commit()
    if host_name is None:
        raise HTTPException(409, "your computer has no host")
    data = await team_api._shell(hub, host_name, lead_run_id, _check_command([p for p, _ in items]))
    sizes: dict[str, int] = {}
    for line in str(data.get("output", "")).splitlines():
        head, _, path = line.partition("\t")
        if head.startswith("OK "):
            try:
                sizes[path] = int(head[3:])
            except ValueError:
                pass
    missing = [p for p, _ in items if p not in sizes]
    if missing:
        raise HTTPException(422, f"not a file on your computer: {', '.join(missing)}")
    team = await db.get(Team, team_id, with_for_update=True, populate_existing=True)
    kept = [dict(d) for d in team.deliverables or []]
    now = datetime.now(timezone.utc).isoformat()
    for path, text in items:
        entry = {"label": team_api.LEAD, "path": path, "note": text, "size": sizes[path], "ts": now}
        at = next((i for i, d in enumerate(kept) if d.get("path") == path), None)
        if at is None:
            kept.append(entry)
        else:
            kept[at] = entry
    if len(kept) > DELIVER_MAX:
        await db.rollback()
        raise HTTPException(422, f"a team keeps at most {DELIVER_MAX} results")
    team.deliverables = kept
    await db.commit()
    n = len(items)
    return {
        "delivered": [p for p, _ in items],
        "message": f"Delivered {n} file{'' if n == 1 else 's'}. The owner sees the team's results first on the team "
        f"page ({team_api.watch_url(team_id)}); call deliver again if a file changes.",
    }


# -- results ---------------------------------------------------------------------------------------


def _name(path: str) -> str:
    return path.rsplit("/", 1)[-1]


def _file_url(user_id, team_id, label: str, path: str) -> str:
    return signed_url(user_id, f"/teams/{team_id}/get/{label}{path}", LINK_TTL_S)


def _thumb_url(user_id, team_id, label: str, rel: str) -> str:
    return signed_url(user_id, f"/teams/{team_id}/thumbs/{label}/{rel}", LINK_TTL_S)


async def _saved_rows(db: AsyncSession, run_ids: list[uuid.UUID], kind: str = "output") -> dict[tuple, RunFile]:
    if not run_ids:
        return {}
    rows = (await db.execute(select(RunFile).where(RunFile.run_id.in_(run_ids), RunFile.kind == kind))).scalars()
    return {(r.run_id, r.path): r for r in rows}


async def _final_live(hub, db: AsyncSession, lead: Run) -> list[dict]:
    """The files under /home/agent/team/final on the running Lead's computer."""
    host_name = await runs_api._host_name(db, lead)
    await db.commit()
    if host_name is None:
        return []
    cmd = (
        f"find {FINAL_DIR} -type f -printf '%y\\t%s\\t%T@\\t%p\\n' 2>/dev/null "
        f"| head -n {DELIVER_MAX} | head -c {team_api.LIST_MAX_CHARS}"
    )
    try:
        data = await team_api._shell(hub, host_name, lead.id, cmd)
    except HTTPException:
        return []
    entries, _ = team_api.parse_listing(str(data.get("output", "")))
    return [{"label": team_api.LEAD, "path": e["path"], "note": None, "size": e["size"]} for e in entries
            if not e["dir"] and not team_api.hidden_file(e["path"])]


async def results(db: AsyncSession, hub, team: Team, user_id: uuid.UUID) -> dict:
    """{"source", "saving", "delivered", "files": [{label, path, name, note, size, image, missing, url, thumb_url}],
    "zip_url"}. While the Lead is still saving, `files` is empty and `saving` true. `name` is the name the file is
    saved under (a name storage does not take is cleaned, host_agent/supervisor.py SavedNames); `path` stays the
    file's own path on the computer."""
    runs = await team_api.members(db, team.id)
    if team_api.lost_members(runs):  # a computer ended without a clean stop: its files are saved now if they can be
        tid = team.id
        await team_api.settle_lost(db, hub, team, runs)
        team = await db.get(Team, tid, populate_existing=True)
        runs = await team_api.members(db, tid)
    lead = _lead(runs)
    saved = _scope_saved(team, runs)
    delivered = [dict(d) for d in team.deliverables or []]
    out = {"source": "saved" if saved else "live", "saving": False, "delivered": bool(delivered), "files": [],
           "zip_url": None}
    if lead is None:
        await db.commit()
        return out
    if not saved:
        items = delivered
        if not items and lead.status == Status.running.value:
            items = await _final_live(hub, db, lead)
        copies = await _saved_rows(db, [r.id for r in runs if team_api.files_kind(team, r) == team_api.COPY], team_api.COPY)
        await db.commit()
        for d in items:
            out["files"].append({
                "label": d["label"], "path": d["path"], "name": _name(d["path"]), "note": d.get("note"),
                "size": d.get("size"), "image": _is_image(d["path"]), "missing": False,
                "url": _file_url(user_id, team.id, d["label"], d["path"]), "thumb_url": None,
            })
        held = await team_api.named_places(
            db, [saved_place(runs, f["label"], f["path"]) for f in out["files"]], {rid: team_api.COPY for rid, _ in copies}
        )
        await db.commit()
        if any(p is not None and (p[0].id, p[1]) in copies for p in held):
            out["zip_url"] = signed_url(user_id, f"/teams/{team.id}/zip/results", LINK_TTL_S)
        return out
    # Saving: the Lead's stop is still saving, or a computer that ended without a clean stop is being saved from
    # its kept folder.
    lost = await team_api.lost_states(db, runs)
    if lead.status in _LIVE or any(st["state"] == "saving" for st in lost.values()):
        out["saving"] = True
        await db.commit()
        return out
    rows = await _saved_rows(db, [r.id for r in runs])
    previews = await _saved_rows(db, [r.id for r in runs], "preview")
    items = await _named_items(db, _result_items(runs, lead, delivered, rows))
    await db.commit()
    for d, place in items:
        row = rows.get((place[0].id, place[1])) if place else None
        label = place[0].team_label if place else d["label"]
        thumb = None
        if row is not None and (
            (_is_image(row.path) and row.size_bytes <= THUMB_SOURCE_MAX) or (row.run_id, f"{row.path}/thumb.png") in previews
        ):
            thumb = _thumb_url(user_id, team.id, label, row.path)
        out["files"].append({
            "label": label, "path": d["path"], "name": _name(row.path if row else d["path"]), "note": d.get("note"),
            "size": row.size_bytes if row else d.get("size"), "image": _is_image(d["path"]), "missing": row is None,
            "url": signed_url(user_id, f"/runs/{row.run_id}/files/output/{row.path}", LINK_TTL_S) if row else None,
            "thumb_url": thumb,
        })
    if any(not f["missing"] for f in out["files"]):
        out["zip_url"] = signed_url(user_id, f"/teams/{team.id}/zip/results", LINK_TTL_S)
    return out


async def _named_items(db: AsyncSession, items: list[tuple[dict, tuple | None]], kinds: dict | None = None) -> list:
    """`_result_items` with each place under the name the file is saved under (api.teams.named_places)."""
    places = await team_api.named_places(db, [place for _, place in items], kinds)
    return [(d, place) for (d, _), place in zip(items, places)]


def _result_items(runs: list[Run], lead: Run, delivered: list[dict], rows: dict[tuple, RunFile]) -> list[tuple[dict, tuple | None]]:
    """The results among the saved files `rows`: each delivered file and where it is kept, or with none delivered the
    Lead's team/final/ files."""
    if delivered:
        return [(d, saved_place(runs, d["label"], d["path"])) for d in delivered]
    return [
        ({"label": team_api.LEAD, "path": f"{team_api.TEAM_DIR}/{path[len('team/'):]}", "note": None}, (lead, path))
        for (rid, path) in sorted(k for k in rows if k[0] == lead.id)
        if path.startswith("team/final/") and not team_api.hidden_file(path)
    ]


# -- one computer's saved files --------------------------------------------------------------------


async def outputs(db: AsyncSession, team: Team, label) -> dict:
    """{"label", "saving", "copy", "files": [{"path", "size", "hidden"}]}: the computer's saved outputs, sorted by path;
    while it and the team are live, its Save files now copy (`copy` true)."""
    runs = await team_api.members(db, team.id)
    try:
        run = _member(runs, label)
    except HTTPException:
        await db.rollback()
        raise
    kind = team_api.files_kind(team, run)
    rows = (
        await db.execute(
            select(RunFile.path, RunFile.size_bytes).where(RunFile.run_id == run.id, RunFile.kind == kind)
            .order_by(RunFile.path)
        )
    ).all()
    await db.commit()
    return {
        "label": run.team_label,
        "copy": kind == team_api.COPY,
        "saving": team.stopped_at is not None and run.status in _LIVE,
        "files": [{"path": p, "size": s, "hidden": team_api.hidden_file(p)} for p, s in rows],
    }


# -- links -----------------------------------------------------------------------------------------


def _clean_folder(folder: str) -> str:
    folder = folder.strip("/")
    if folder and not rel_path_ok(folder):
        raise HTTPException(400, "not a folder of the saved files")
    return folder


async def link(db: AsyncSession, team: Team, user_id: uuid.UUID, kind, label=None, path=None, rel=None, scope=None) -> dict:
    """A signed link the browser downloads with no sign-in header: {"url"}.
    kind "file": `label` and an absolute `path` (live or saved), or `rel`, a path among that computer's saved files
    (its Save files now copy while live).
    kind "zip": `scope` "all", "results", "<label>" or "<label>/<folder>", from saved files, or while the team is live
    from the Save files now copies (409 until there is one).
    kind "recording": `label`, a stopped computer's screen recording (404 when it has none)."""
    runs = await team_api.members(db, team.id)
    if kind == "recording":
        try:
            run = _member(runs, label)
        except HTTPException:
            await db.rollback()
            raise
        row = await _recording_row(db, run)
        await db.commit()
        if row is None:
            raise HTTPException(404, NO_RECORDING)
        return {"url": signed_url(user_id, f"/teams/{team.id}/recording/{run.team_label}", LINK_TTL_S)}
    saved = _scope_saved(team, runs)
    have: set[uuid.UUID] = set()  # while live: the members that have a Save files now copy
    copied = [r.id for r in runs if team_api.files_kind(team, r) == team_api.COPY] if not saved else []
    if copied:
        have = set((await db.execute(
            select(RunFile.run_id).where(RunFile.run_id.in_(copied), RunFile.kind == team_api.COPY).distinct()
        )).scalars())
    await db.commit()
    if kind == "file":
        run = _member(runs, label)
        if rel is not None:
            if not isinstance(rel, str) or not rel_path_ok(rel):
                raise HTTPException(400, "not a saved file")
            if team_api.files_kind(team, run) == team_api.COPY:
                return {"url": signed_url(user_id, f"/teams/{team.id}/copy/{run.team_label}/{rel}")}
            return {"url": signed_url(user_id, f"/runs/{run.id}/files/output/{rel}")}
        norm = team_api.clean_path(path)
        return {"url": _file_url(user_id, team.id, run.team_label, norm)}
    if kind != "zip" or not isinstance(scope, str) or not scope:
        raise HTTPException(422, "kind must be file, zip or recording, and a zip needs a scope")
    head, _, folder = scope.partition("/")
    if head not in ("all", "results"):
        run = _member(runs, head)
        folder = _clean_folder(folder)
        scope = run.team_label + (f"/{folder}" if folder else "")
        if run.status in _LIVE and (saved or run.id not in have):
            raise HTTPException(409, f"{run.team_label}'s files are not saved yet: {NOT_SAVED}")
    elif folder:
        raise HTTPException(400, "unknown zip")
    if not saved and not have:
        raise HTTPException(409, f"zips are made from the saved files: {NOT_SAVED}")
    return {"url": signed_url(user_id, f"/teams/{team.id}/zip/{scope}")}


NOT_SAVED = "press Save files now (or stop the team) first"


# -- zips ------------------------------------------------------------------------------------------


class _Sink(io.RawIOBase):
    """Where the zip writer puts its bytes until the response takes them. Not seekable, so zipfile writes each
    entry's sizes after its data."""

    def __init__(self) -> None:
        self.parts: list[bytes] = []
        self.pos = 0

    def writable(self) -> bool:
        return True

    def write(self, b) -> int:
        self.parts.append(bytes(b))
        self.pos += len(b)
        return len(b)

    def tell(self) -> int:
        return self.pos

    def take(self) -> bytes:
        out = b"".join(self.parts)
        self.parts = []
        return out


def _unique(name: str, used: set[str]) -> str:
    if name not in used:
        used.add(name)
        return name
    stem, dot, ext = name.rpartition(".")
    base, ext = (stem, f".{ext}") if dot and stem else (name, "")
    i = 2
    while f"{base} ({i}){ext}" in used:
        i += 1
    used.add(f"{base} ({i}){ext}")
    return f"{base} ({i}){ext}"


def _zip_filename(team: Team, what: str) -> str:
    base = re.sub(r"[^\w .-]+", "", f"{team.name} - {what}").strip() or "team"
    return f"{base}.zip"


async def zip_response(db: AsyncSession, team: Team, scope: str, hidden: bool = False) -> StreamingResponse:
    """The zip of `scope` ("all", "results", "<label>", "<label>/<folder>"), streamed as it is read: each computer's
    saved outputs, or while it and the team are live its Save files now copy."""
    runs = await team_api.members(db, team.id)
    kinds = {r.id: team_api.files_kind(team, r) for r in runs}
    rows = await _saved_rows(db, [r.id for r in runs if kinds[r.id] == "output"])
    rows.update(await _saved_rows(db, [r.id for r in runs if kinds[r.id] == team_api.COPY], team_api.COPY))
    if not _scope_saved(team, runs) and not any(kinds[rid] == team_api.COPY for rid, _ in rows):
        await db.rollback()
        raise HTTPException(409, f"zips are made from the saved files: {NOT_SAVED}")
    entries: list[tuple[str, uuid.UUID, str, datetime | None]] = []  # (name in the zip, run, saved path, time)
    if scope == "results":
        lead = _lead(runs)
        delivered = [dict(d) for d in team.deliverables or []]
        used: set[str] = set()
        # After the stop, nothing until the Lead has saved (as `results` says).
        ready = lead is not None and not (team.stopped_at is not None and lead.status in _LIVE)
        items = await _named_items(db, _result_items(runs, lead, delivered, rows), kinds) if ready else []
        await db.commit()
        for d, place in items:
            row = rows.get((place[0].id, place[1])) if place else None
            if row is not None:  # under the name it is saved under: a zip is opened on Windows too
                entries.append((_unique(_name(row.path), used), row.run_id, row.path, row.created_at))
        what = "results"
    else:
        head, _, folder = scope.partition("/")
        chosen = runs if head == "all" else [_member(runs, head)]
        folder = _clean_folder(folder) if head != "all" else ""
        if head == "all" and scope != "all":
            raise HTTPException(404, "unknown zip")
        await db.commit()
        label_of = {r.id: r.team_label for r in chosen}
        mine = {k: row for k, row in rows.items() if k[0] in label_of}
        for (rid, path), row in sorted(mine.items(), key=lambda kv: (label_of[kv[0][0]] != team_api.LEAD, label_of[kv[0][0]], kv[0][1])):
            if not hidden and team_api.hidden_file(path):
                continue
            if folder and not path.startswith(folder + "/"):
                continue
            name = path[len(folder) + 1:] if folder else path
            entries.append((f"{label_of[rid]}/{name}" if head == "all" else name, rid, path, row.created_at))
        what = "all files" if head == "all" else f"{chosen[0].team_label}" + (f" - {folder.replace('/', '-')}" if folder else "")
    if not entries:
        raise HTTPException(404, "no saved files here")
    storage = get_storage()

    async def body():
        sink = _Sink()
        zf = zipfile.ZipFile(sink, "w", zipfile.ZIP_STORED, allowZip64=True)
        for name, rid, path, when in entries:
            key = live_copy_key if kinds[rid] == team_api.COPY else output_key
            chunks = storage.open(key(str(rid), path))
            try:
                first = await anext(chunks)
            except StopAsyncIteration:
                first = b""
            except (FileNotFoundError, ValueError):
                continue  # a row whose file is gone: left out
            stamp = (when or datetime.now(timezone.utc)).timetuple()[:6]
            info = zipfile.ZipInfo(name, date_time=stamp if stamp[0] >= 1980 else (1980, 1, 1, 0, 0, 0))
            info.compress_type = zipfile.ZIP_STORED
            try:
                with zf.open(info, "w", force_zip64=True) as w:
                    w.write(first)
                    async for chunk in chunks:
                        w.write(chunk)
                        yield sink.take()
            finally:
                await chunks.aclose()
            yield sink.take()
        zf.close()
        yield sink.take()

    name = _zip_filename(team, what)
    fallback = "".join(c if c.isascii() and c.isprintable() and c not in '"\\' else "_" for c in name)
    headers = {
        "Content-Disposition": f"attachment; filename=\"{fallback}\"; filename*=UTF-8''{quote(name, safe='')}",
        "X-Content-Type-Options": "nosniff",
    }
    async def filled():
        async for part in body():
            if part:
                yield part

    return StreamingResponse(filled(), media_type="application/zip", headers=headers)


# -- screen recordings -----------------------------------------------------------------------------

NO_RECORDING = "no screen recording was saved for this computer"


async def _recording_row(db: AsyncSession, run: Run) -> RunFile | None:
    """The row of the video a computer uploaded when it stopped (one per run), or None. A live computer has none to
    play: its screen is on the page."""
    if run.status in _LIVE:
        return None
    return (await db.execute(select(RunFile).where(RunFile.run_id == run.id, RunFile.kind == "video"))).scalars().first()


def _recording_filename(team: Team, label: str) -> str:
    base = re.sub(r"[^\w .-]+", "", f"{team.name} - {label.replace(team_api.SEP, '-')} - screen recording").strip()
    return f"{base}.mp4"


async def recording(request, db: AsyncSession, team: Team, label: str, download: bool = False):
    """A member's screen recording, streamed with Range support for the page's player. `download` sends it as a file
    named after the team and the member. The caller has checked that the user may see the team."""
    runs = await team_api.members(db, team.id)
    try:
        run = _member(runs, label)
    except HTTPException:
        await db.rollback()
        raise
    row = await _recording_row(db, run)
    await db.commit()  # no connection held while the body streams
    if row is None:
        raise HTTPException(404, NO_RECORDING)
    response = await runs_api.file_response(request, str(run.id), "video", row)
    if download:
        response.headers["Content-Disposition"] = runs_api._disposition("output", _recording_filename(team, run.team_label))
    return response


# -- single files and thumbnails -------------------------------------------------------------------


async def get_file(request, db: AsyncSession, hub, team: Team, label: str, path: str):
    """A signed link's file: the Files panel's download (live through the computer, or saved)."""
    return await team_api.download_file(request, db, hub, team, label, "/" + path.lstrip("/"))


async def copy_file(request, db: AsyncSession, team: Team, label: str, rel: str):
    """A signed link's file from a live computer's Save files now copy, streamed from storage (any size)."""
    runs = await team_api.members(db, team.id)
    try:
        run = _member(runs, label)
    except HTTPException:
        await db.rollback()
        raise
    row = await team_api.copy_row(db, run.id, rel) if rel_path_ok(rel) else None
    await db.commit()
    if row is None:
        raise HTTPException(404, "file not found")
    return await runs_api.file_response(request, str(run.id), team_api.COPY, row)


def _thumbnail(data: bytes) -> bytes:
    with Image.open(io.BytesIO(data)) as img:
        img.draft("RGB", (THUMB_PX, THUMB_PX))
        img.thumbnail((THUMB_PX, THUMB_PX))
        if img.mode not in ("RGB", "L"):
            bg = Image.new("RGB", img.size, (24, 26, 32))
            rgba = img.convert("RGBA")
            bg.paste(rgba, mask=rgba.split()[-1])
            img = bg
        out = io.BytesIO()
        img.convert("RGB").save(out, "JPEG", quality=78, optimize=True)
        return out.getvalue()


async def _read(key: str) -> bytes:
    parts = []
    async for chunk in get_storage().open(key):
        parts.append(chunk)
    return b"".join(parts)


async def thumb(db: AsyncSession, team: Team, label: str, rel: str) -> Response:
    """A small JPEG of a saved picture, or of an output's own preview picture. Made once, then kept."""
    runs = await team_api.members(db, team.id)
    try:
        run = _member(runs, label)
    except HTTPException:
        await db.rollback()
        raise
    if not rel_path_ok(rel):
        await db.rollback()
        raise HTTPException(404, "file not found")
    rows = (
        await db.execute(
            select(RunFile).where(
                RunFile.run_id == run.id,
                ((RunFile.kind == "output") & (RunFile.path == rel)) | ((RunFile.kind == "preview") & (RunFile.path == f"{rel}/thumb.png")),
            )
        )
    ).scalars().all()
    await db.commit()
    output = next((r for r in rows if r.kind == "output"), None)
    preview = next((r for r in rows if r.kind == "preview"), None)
    if output is None:
        raise HTTPException(404, "file not found")
    if preview is not None:
        source = preview_key(str(run.id), preview.path)
    elif _is_image(rel) and output.size_bytes <= THUMB_SOURCE_MAX:
        source = output_key(str(run.id), rel)
    else:
        raise HTTPException(404, "no picture for this file")
    key = f"runs/{run.id}/thumbs/{rel}.jpg"
    storage = get_storage()
    if any(k == key for k, _ in await storage.list(key)):
        data = await _read(key)
    else:
        try:
            data = await asyncio.to_thread(_thumbnail, await _read(source))
        except (FileNotFoundError, ValueError, OSError, Image.DecompressionBombError):
            raise HTTPException(404, "no picture for this file") from None

        async def one():
            yield data

        await storage.put(key, one())
    return Response(data, media_type="image/jpeg", headers={"Cache-Control": "private, max-age=86400"})
