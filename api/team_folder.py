"""Open folder on the person's own PC (open edition only, api/routes/local.py): what the host helper copies into a
normal folder of the PC when the owner presses Open folder on the team page (cli/src/folder/).

The page gives ids only: the team's id and a scope, the same scopes a zip has ("all", "results", "<label>",
"<label>/<folder>", api/team_results.py). The helper never takes a name or a path from the page. It asks here, and gets
the team's name, the place to open and the files of the scope, each with its saved path, size, time and a signed link
to its bytes (the links of the existing download routes, api/file_links.py). The files are the ones a zip of the scope
would hold: each computer's saved outputs, or while it and the team are live its Save files now copy, without the
hidden files (api.teams.hidden_file).

A big scope comes in pages of PAGE files, each page asked for with the `next` of the one before, so a team with a
hundred thousand files is never one answer.
"""

import uuid

from fastapi import HTTPException
from sqlalchemy import and_, or_, select, tuple_
from sqlalchemy.ext.asyncio import AsyncSession

from api import team_results
from api import teams as team_api
from api.file_links import signed_url
from db.models import RunFile, Team

KIND = "open_folder"  # the helper's kind (cli/src/helper_folder.ts)
PAGE = 500
RESULTS_DIR = "Results"  # the folder of the team's results, beside the computers' folders
NOT_SAVED = "These files are not saved yet. Press Save files now, or stop the team, then try again."
UNKNOWN = "ScrutifAI does not know these files."


def _cursor(after: str | None) -> tuple[uuid.UUID, str] | None:
    """`next` of the page before: "<run id>/<saved path>"."""
    if after is None:
        return None
    head, _, path = after.partition("/")
    try:
        run_id = uuid.UUID(head)
    except ValueError:
        run_id = None
    if run_id is None or not path or len(after) > 1100:
        raise HTTPException(422, "unknown page")
    return run_id, path


def _file(team: Team, user_id: uuid.UUID, label: str, kind: str, row: RunFile, parts: list[str]) -> dict:
    if kind == team_api.COPY:
        url = signed_url(user_id, f"/teams/{team.id}/copy/{label}/{row.path}", team_results.LINK_TTL_S)
    else:
        url = signed_url(user_id, f"/runs/{row.run_id}/files/output/{row.path}", team_results.LINK_TTL_S)
    when = int(row.created_at.timestamp() * 1000) if row.created_at is not None else 0
    return {"path": parts, "size": row.size_bytes, "time": when, "url": url}


async def listing(db: AsyncSession, team: Team, user_id: uuid.UUID, scope, after: str | None = None) -> dict:
    """{"team": {"id", "name", "started"}, "open": [folder, ...], "files": [{"path": [folder, ..., name], "size",
    "time", "url"}], "next"}. `path` and `open` are below the team's own folder: "<label>/<saved path>", or
    "Results/<name>". `time` and `started` (when the team was made) are numbers, in milliseconds: the helper makes
    the day in a folder's name from the number itself. `next` is null on the last page. 409 until the files are
    saved."""
    if not isinstance(scope, str) or not scope or len(scope) > 1000:
        raise HTTPException(422, UNKNOWN)
    cursor = _cursor(after)
    runs = await team_api.members(db, team.id)
    kinds = {r.id: team_api.files_kind(team, r) for r in runs}
    saved = team_api._saved(team, runs)
    head, _, folder = scope.partition("/")
    try:
        if head in ("all", "results"):
            if folder:
                raise HTTPException(404, UNKNOWN)
            chosen = runs
        else:
            chosen = [team_results._member(runs, head)]
            folder = team_results._clean_folder(folder)
    except HTTPException:
        await db.rollback()
        raise
    copied = [r.id for r in runs if kinds[r.id] == team_api.COPY] if not saved else []
    have: set[uuid.UUID] = set()  # while live: the members that have a Save files now copy
    if copied:
        have = set((await db.execute(
            select(RunFile.run_id).where(RunFile.run_id.in_(copied), RunFile.kind == team_api.COPY).distinct()
        )).scalars())
    one = chosen[0] if head not in ("all", "results") else None
    if (one is not None and one.status in team_results._LIVE and (saved or one.id not in have)) or (not saved and not have):
        await db.rollback()
        raise HTTPException(409, NOT_SAVED)
    started = int(team.created_at.timestamp() * 1000) if team.created_at is not None else 0
    out = {"team": {"id": str(team.id), "name": team.name, "started": started}, "open": [], "files": [], "next": None}
    label_of = {r.id: r.team_label for r in runs}
    if head == "results":
        rows = await team_results._saved_rows(db, [r.id for r in runs if kinds[r.id] == "output"])
        rows.update(await team_results._saved_rows(db, [r.id for r in runs if kinds[r.id] == team_api.COPY], team_api.COPY))
        lead = team_results._lead(runs)
        delivered = [dict(d) for d in team.deliverables or []]
        # After the stop, nothing until the Lead has saved (as the results zip).
        ready = lead is not None and not (team.stopped_at is not None and lead.status in team_results._LIVE)
        # Each result under the name it is saved under (as the results zip): a file whose own name Windows cannot
        # keep was saved under a cleaned one, and is found by that.
        items = await team_results._named_items(db, team_results._result_items(runs, lead, delivered, rows), kinds) if ready else []
        await db.commit()
        out["open"] = [RESULTS_DIR]
        used: set[str] = set()
        for _, place in items:
            row = rows.get((place[0].id, place[1])) if place else None
            if row is not None:
                name = team_results._unique(team_results._name(row.path), used)
                out["files"].append(_file(team, user_id, label_of[row.run_id], kinds[row.run_id], row, [RESULTS_DIR, name]))
        return out
    outputs = [r.id for r in chosen if kinds[r.id] == "output"]
    copies = [r.id for r in chosen if kinds[r.id] == team_api.COPY]
    query = select(RunFile).where(or_(
        and_(RunFile.run_id.in_(outputs), RunFile.kind == "output"),
        and_(RunFile.run_id.in_(copies), RunFile.kind == team_api.COPY),
    ))
    if folder:
        query = query.where(RunFile.path.startswith(folder + "/", autoescape=True))
    if cursor is not None:
        query = query.where(tuple_(RunFile.run_id, RunFile.path) > tuple_(*cursor))
    rows = (await db.execute(query.order_by(RunFile.run_id, RunFile.path).limit(PAGE))).scalars().all()
    await db.commit()
    if one is not None:
        out["open"] = [one.team_label, *(folder.split("/") if folder else [])]
    for row in rows:
        if team_api.hidden_file(row.path):
            continue
        label = label_of[row.run_id]
        out["files"].append(_file(team, user_id, label, kinds[row.run_id], row, [label, *row.path.split("/")]))
    if len(rows) == PAGE:
        out["next"] = f"{rows[-1].run_id}/{rows[-1].path}"
    return out
