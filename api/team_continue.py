"""Team saving: a stopped team can be started again and carries on where it was. The open edition only
(`api.teams.open_edition`, the one gate): with an add-on loaded nothing here runs and nothing is kept.

How the files survive. Every team member's computer starts with `StartRun.keep_home` (`start_fields`, read by
api/routes/runs.py `_launch`): its /home/agent is a named Docker volume of its own and the team's shared folder is a
volume too, both kept by the host until the team is deleted (host_agent/docker_runner.py). So the files are there after
any end: the owner's Stop, the idle stop, or an unclean end (the PC crashed, Docker was closed). Programs installed
outside the home folder are not kept: they are in the computer's own layer, which goes with it.

Start again (`start_again`) keeps the team, its members, its tree, its chat and its page address: each member's run row
is put back to a fresh start under the same run id (`_revive`) and sent to the host again, the members level by level
from the top of the tree. A run id is a member's identity (its agent's set-up and history name it), so no new run is
made. The host is asked what it kept (`KeptFiles`): a team from before team saving has no kept files and is refused
with a plain reason, as is a team with a computer still saving, a team the PC has no room for (never half a team), and
a host that does not answer. Each refusal is a dict detail {"code", "message", ...}: the web app shows its own words
for the code, the command-line tool and MCP show the message.

What stops a team, and what this module does for each:
- The owner's Stop (api.teams.stop_team): nothing more is needed.
- An unclean end: the host fails the runs (`host_lost` from a Hello that no longer lists them, `computer_lost` from the
  host's look at its kept runs' containers). Nothing marked the team stopped: `settle` does, when the team is read and
  on every sweep, and adds one line saying what happened.
- The idle stop: only with SCRUTIFAI_EXTERNAL_IDLE_STOP on (off by default in the open edition). The reaper stops an
  idle team as a whole, workers first (worker/reaper.py `stop_idle_teams`, both editions), and adds `IDLE_LINE`.

The last recording. A run has one stored recording, which the next stop overwrites. Before a computer starts again
its recording is copied aside as a `recording` file of the run (`recordings`, `recording_file`).

Deleting a team (`delete_team`) removes its kept volumes on the host, its stored files and its rows.

Kept files do not pile up. A team that has been stopped for longer than SCRUTIFAI_KEEP_DAYS (`settings.keep_days`,
default 14, 0 = until the team is deleted) loses its kept volumes on a reaper pass (`expire`). Only the volumes go:
the team, its chat, its recordings and its saved files stay, and the team is then `not_kept` with `kept_days` set.
The record that a team was dealt with is a RunEvent of kind `kept_ended` on one of its runs: no table of its own.
The days count from the team's last stop (`Team.stopped_at`), which a start again clears.

A nearly full disk. A kept home is a disk volume with no size limit of its own, so the host refuses a start with a
kept home while Docker's disk has less than SCRUTIFAI_MIN_FREE_GB free (host_agent/main.py `disk_low`). `disk_low`
and `disk_words` read that refusal: start again answers 409 `disk_low`, a first start says the same sentence.
"""

import logging
import math
import re
import uuid
from datetime import datetime, timedelta, timezone

from fastapi import HTTPException, Request
from fastapi.responses import StreamingResponse
from sqlalchemy import delete, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from api import github
from api import teams as team_api
from api.events import record_event
from api.file_links import signed_url
from api.hosts import HostError
from api.routes import runs as runs_api
from core.compute.pool import STARTED, is_gpu
from core.hostproto import KeptFiles, SaveKept
from core.sessions.lifecycle import LIVE, Status
from core.settings import settings
from core.storage import get_storage, output_key, video_key
from db.models import Host, Run, RunEvent, RunFile, Team, TeamMessage, TeamPin, TeamProposal, TeamReceipt

log = logging.getLogger("api.team_continue")

KEPT_WAIT_S = 60.0  # the host measures the volumes: longer than an ordinary command
RECORDING = "recording"  # the RunFile kind of a recording kept from before a start again
RECORDING_DIR = "earlier-recordings"
_LIVE = {s.value for s in LIVE}
LOST_REASONS = team_api.LOST_REASONS
ENDED = "kept_ended"  # the RunEvent kind that says a team's kept files were dealt with after the keep days
EXPIRE_LOCK_WAIT_S = 1.0  # a team that is being started is left for the next pass
DISK_LOW = "disk_low"  # the start of the host's refusal for a nearly full disk: "disk_low <free bytes> <needed bytes>"
GB = 1024 ** 3

# What people read. Plain words, no time estimates.
NOT_KEPT = "This team was made before teams could be started again, so its computers' files were not kept."
STARTED_LINE = (
    "The team was started again. Each computer has its files back. Programs installed outside the home folder are not kept."
)
LOST_LINE = (
    "The team's computers stopped without a clean stop (the PC or Docker was closed). Their files are kept. "
    "Start the team again to carry on."
)
IDLE_LINE = "The team was stopped because nothing happened for {n} minutes. Its files are kept. Start it again to carry on."
ENDED_LINE = (
    "This team's files were kept for {n} after it stopped. That time is over, so the computers' files were removed "
    "and the team cannot be started again. The chat, the recordings and the saved files are still here."
)
EXPIRED = (
    "This team's files were kept for {days} after it stopped. That time is over, so it cannot be started again. "
    "Its chat, recordings and saved files are still here."
)
# What each member's agent is told at the top of its next tool result.
AGENT_NOTE = (
    "The team was stopped and started again. Your computer is a fresh start with your files in place: /home/agent and "
    "the shared folder are as you left them, but programs that were running are not, and programs installed outside "
    "the home folder are gone. Read the chat (read_messages) and carry on. Do not redo work that is done."
)
MESSAGES = {
    "running": "The team is running.",
    "saving": "The team is still saving its files. Try again when that is done.",
    "not_kept": NOT_KEPT,
    "files_missing": "The kept files of {labels} are missing on this PC, so the team cannot be started again.",
    "no_room": "This team needs {needed} and {free} available now. Stop another team, then try again.",
    # pc_full: the team is bigger than this PC runs at once. Its words are api.teams.pc_full's (`say`).
    "host_away": "The part of ScrutifAI that runs the computers is not answering. Check that Docker is running, then try again.",
    "host_old": "The part of ScrutifAI that runs the computers is from an older version. Update ScrutifAI, then try again.",
    "start_failed": "{label}'s computer could not start, so the team was not started. Try again.",
    "disk_low": (
        "Only {free_gb} GB is free on the disk Docker uses on this PC, and a computer needs {min_gb} GB free to start: "
        "delete stopped teams you do not need, then try again."
    ),
}


def start_fields(run: Run) -> dict:
    """What a StartRun gets for team saving: a team member's computer keeps its home (the open edition only)."""
    return {"keep_home": True} if team_api.open_edition() and run.team_id is not None else {}


def _computers(n: int) -> str:
    return "1 computer" if n == 1 else f"{n} computers"


def _days(n: int) -> str:
    return "1 day" if n == 1 else f"{n} days"


def say(code: str, needed: int = 0, free: int | None = None, labels=(), label: str = "", pc: int | None = None,
        kept_days: int | None = None, free_gb: float | None = None, min_gb: float | None = None) -> str:
    """The plain words of a refusal code. `pc_full` says what the team code says when a team is too big for this PC
    (api.teams.pc_full), as a sentence. `not_kept` with `kept_days`: the files were kept that long and are gone."""
    free = free or 0
    if code == "pc_full":
        why = team_api.pc_full(0, needed) or f"this PC cannot run {_computers(needed)} at once"
        return f"{why[0].upper()}{why[1:]}."
    if code == "not_kept" and kept_days:
        return EXPIRED.format(days=_days(kept_days))
    return MESSAGES[code].format(
        needed=_computers(needed), free=f"{free} is" if free == 1 else f"{free} are", labels=", ".join(labels), label=label,
        free_gb=f"{free_gb or 0:g}", min_gb=f"{min_gb or 0:g}",
    )


def disk_low(error: str | None) -> dict | None:
    """The host's refusal of a start for a nearly full disk ("disk_low <free bytes> <needed bytes>") as {"free_gb",
    "min_gb"}. None for any other error."""
    parts = (error or "").split()
    if len(parts) != 3 or parts[0] != DISK_LOW:
        return None
    try:
        free, need = int(parts[1]), int(parts[2])
    except ValueError:
        return None
    # The free space is cut to one decimal, never rounded up: the sentence must not say more than is there.
    return {"free_gb": math.floor(free / GB * 10 + 1e-6) / 10, "min_gb": round(need / GB, 1)}


def disk_words(error: str | None) -> str | None:
    """The one plain sentence for that refusal, or None."""
    low = disk_low(error)
    return say(DISK_LOW, **low) if low else None


def refusal(code: str, status: int = 409, **fields) -> HTTPException:
    """A refusal the page can say in its own words: {"code", "message", ...fields}."""
    return HTTPException(status, {"code": code, "message": say(code, **fields), **fields})


BELOW = 99  # the level of a label that is no member's: after every member of the tree


def level(label) -> int:
    """How deep a member is in the team's tree: the Lead 0, W1 and L1 1, L1·W1 and a group Lead L1·G1 2, L1·G1·W1 3.
    Counted by walking up `team_api.lead_of`, the team code's own tree, never by a level's name: a deeper tree needs
    no change here. A member's part of the tree starts after the members above it."""
    n, at = 0, str(label)
    while at != team_api.LEAD:
        at = team_api.lead_of(at)
        if at is None or n >= BELOW:
            return BELOW
        n += 1
    return n


def by_level(runs: list[Run]) -> list[Run]:
    return sorted(runs, key=lambda r: (level(r.team_label), team_api._order(r.team_label), str(r.team_label)))


# -- what the host kept ------------------------------------------------------------------------------


async def _team_host(db: AsyncSession, hub, runs: list[Run]) -> Host | None:
    """The one host the team's computers ran on, when it is online and connected. None otherwise."""
    ids = {r.host_id for r in runs if r.host_id is not None}
    if len(ids) != 1:
        return None
    host = await db.get(Host, ids.pop(), populate_existing=True)
    if host is None or not host.online or not hub.connected(host.name):
        return None
    return host


async def ask_kept(hub, host_name: str, team_id: str | None = None) -> dict:
    """What the host keeps: {team id: {"shared", "shared_bytes", "homes": {run id: bytes}}}. Raises a refusal when
    the host does not answer (host_away) or is from before team saving (host_old)."""
    msg = KeptFiles(req_id=uuid.uuid4().hex, action="list", team_id=team_id)
    try:
        reply = await hub.command(host_name, msg, timeout=KEPT_WAIT_S)
    except HostError:
        raise refusal("host_away", 503) from None
    if not reply.ok:
        raise refusal("host_old" if reply.error == "bad message" else "host_away", 503)
    return dict((reply.data or {}).get("teams") or {})


async def _room(db: AsyncSession, host: Host) -> int:
    """Computers that could start on `host` now: its free slots, and no more than the cap across all hosts leaves."""
    started = (await db.execute(select(Run.host_id, Run.config).where(Run.status.in_(STARTED)))).all()
    free = host.total_slots - sum(1 for host_id, _ in started if host_id == host.id)
    if settings.max_cpu_runs:
        free = min(free, settings.max_cpu_runs - sum(1 for _, config in started if not is_gpu(config)))
    return max(free, 0)


def _startable(runs: list[Run], homes: dict) -> list[Run]:
    """The members to start again: every one whose home the host keeps, and every one that ran (its home is then
    missing). One that never started holds no files and is left as it is."""
    return [r for r in runs if str(r.id) in homes or r.started_at is not None]


async def state(db: AsyncSession, hub, team: Team, kept: dict | None = None) -> dict:
    """Whether `team` can be started again now, and what it holds: {"kept", "bytes", "can_start", "why", "message",
    "needed", "free", "labels", "pc", "days_left", "kept_until", "kept_days"}. `why` is a refusal code, None when it
    can start. `days_left` and `kept_until`: how long the kept files stay (None: until the team is deleted).
    `kept_days`: with `not_kept`, the days the files were kept before they ended by themselves. `kept`: the host's
    answer when the caller already has it (one call for many teams). Does not commit."""
    runs = await team_api.members(db, team.id)
    out = {"kept": False, "bytes": None, "can_start": False, "why": None, "message": None, "needed": len(runs),
           "free": None, "labels": [], "runs": [], "pc": None, "days_left": None, "kept_until": None, "kept_days": None}

    def no(code: str, **fields) -> dict:
        out.update(fields)
        out["why"] = code
        out["message"] = say(code, needed=out["needed"], free=out["free"], labels=out["labels"], pc=out["pc"],
                             kept_days=out["kept_days"])
        return out

    if any(r.status in _LIVE for r in runs):
        return no("running" if team.stopped_at is None else "saving")
    if not any(r.host_id is not None for r in runs):
        return no("not_kept")  # no computer of it ever reached a host
    host = await _team_host(db, hub, runs)
    if host is None:
        return no("host_away")
    if kept is None:
        try:
            kept = await ask_kept(hub, host.name, str(team.id))
        except HTTPException as e:
            return no(e.detail["code"])
    entry = kept.get(str(team.id))
    if not entry or not entry.get("homes"):
        return no("not_kept", kept_days=await _ended_days(db, runs))
    homes = entry["homes"]
    sizes = [homes[k] for k in homes] + [entry.get("shared_bytes")]
    known = [s for s in sizes if isinstance(s, int)]
    out["kept"], out["bytes"] = True, sum(known) if known else None
    until = keep_until(team)
    if until is not None:
        left = (until - datetime.now(timezone.utc)) / timedelta(days=1)
        out["days_left"], out["kept_until"] = max(math.ceil(left), 1), until.isoformat()
    members = by_level(_startable(runs, homes))
    out["needed"], out["runs"] = len(members), [r.id for r in members]
    missing = [r.team_label for r in members if str(r.id) not in homes]
    if missing or not entry.get("shared"):
        return no("files_missing", labels=missing or ["the shared folder"])
    # Bigger than this PC runs at once (its setting was lowered since): the team code's own check and words.
    if team_api.pc_full(0, len(members)):
        return no("pc_full", pc=team_api.pc_computers())
    out["free"] = await _room(db, host)
    if out["free"] < len(members):
        return no("no_room")
    out["can_start"] = True
    return out


def _public(st: dict) -> dict:
    keys = ("kept", "bytes", "can_start", "why", "message", "needed", "free", "pc", "days_left", "kept_until", "kept_days")
    return {k: st[k] for k in keys}


async def kept_of(db: AsyncSession, hub, team: Team) -> dict:
    """GET /teams/{id}/kept: what the stopped team's page shows next to Start again."""
    await settle(db, team)
    out = _public(await state(db, hub, team))
    await db.commit()
    return out


async def kept_teams(db: AsyncSession, hub, user_id: uuid.UUID) -> dict:
    """GET /kept-teams: for each of the user's teams with no computer running, {"kept", "bytes", "can_start", "why",
    "days_left", "kept_days"}. One question to each host, whatever the number of teams."""
    teams = (await db.execute(select(Team).where(Team.user_id == user_id))).scalars().all()
    listings: dict[uuid.UUID, dict | None] = {}
    out: dict[str, dict] = {}
    for team in teams:
        runs = await team_api.members(db, team.id)
        if any(r.status in _LIVE for r in runs):
            continue
        kept = None
        host = await _team_host(db, hub, runs)
        if host is not None:
            if host.id not in listings:
                try:
                    listings[host.id] = await ask_kept(hub, host.name)
                except HTTPException:
                    listings[host.id] = None
            kept = listings[host.id]
            if kept is None:  # the host did not answer: say so, without asking it again for each team
                out[str(team.id)] = {"kept": False, "bytes": None, "can_start": False, "why": "host_away"}
                continue
        st = await state(db, hub, team, kept=kept)
        out[str(team.id)] = {k: st[k] for k in ("kept", "bytes", "can_start", "why", "days_left", "kept_days")}
    await db.commit()
    return {"teams": out}


# -- the ways a team stops ---------------------------------------------------------------------------


async def settle(db: AsyncSession, team: Team) -> bool:
    """A team whose computers have all ended is stopped, whatever ended them. After an unclean end nothing said so:
    mark it stopped, with one line for the owner when a computer was lost. True when it marked it. Commits then."""
    if not team_api.open_edition() or team.stopped_at is not None:
        return False
    runs = await team_api.members(db, team.id)
    if not runs or any(r.status in _LIVE for r in runs):
        return False
    team = await db.get(Team, team.id, with_for_update=True, populate_existing=True)
    if team is None or team.stopped_at is not None:
        await db.rollback()
        return False
    ends = [r.ended_at for r in runs if r.ended_at is not None]
    team.stopped_at = max(ends) if ends else datetime.now(timezone.utc)
    if any(r.end_reason in LOST_REASONS for r in runs):
        team_api.add_system_line(db, team.id, LOST_LINE)
    await db.commit()
    return True


async def save_kept(db: AsyncSession, hub, team: Team, run: Run) -> str:
    """Ask the host of a member that ended without a clean stop to save its files from its kept folder
    (core.hostproto.SaveKept): its output folder and, for the Lead, the shared folder, as its stop would have saved
    them. "saving": the host took it (a `kept_saving` event is recorded, and the host's `kept_saved` says when it is
    done). "refused": no kept folder, or a host from before this (a failed `kept_saved` is recorded, so it is asked
    once). "away": the host does not answer now, nothing is recorded. Commits."""
    if not start_fields(run):
        await db.rollback()
        return "refused"
    host = await db.get(Host, run.host_id, populate_existing=True) if run.host_id is not None else None
    if host is None or not host.online or not hub.connected(host.name):
        await db.rollback()
        return "away"
    msg = SaveKept(
        req_id=uuid.uuid4().hex, run_id=str(run.id), team_id=str(team.id), team_lead=run.team_role == "lead",
        output_limit_bytes=await runs_api._output_limit(db, run.user_id),
    )
    host_name, rid = host.name, run.id
    await db.commit()
    try:
        reply = await hub.command(host_name, msg, timeout=KEPT_WAIT_S)
    except HostError:
        return "away"
    if not reply.ok and str(reply.error or "").startswith("this computer is still"):
        return "away"  # its host has not let go of it yet
    # The host's `kept_saved` is applied under the same lock (api/hosts.py _apply), so a save that is already done,
    # or one another reader of the page asked for at the same moment, is seen here and not marked as going again.
    run = await db.get(Run, rid, with_for_update=True, populate_existing=True)
    asked = (await team_api.lost_states(db, [run])).get(rid, {}).get("asked")
    if asked:
        await db.rollback()
        return "saving" if reply.ok else "refused"
    if reply.ok:
        await record_event(db, run, "kept_saving", {})
        return "saving"
    await record_event(db, run, "kept_saved", {"error": str(reply.error or "the host refused")[:300]})
    return "refused"


async def sweep(db: AsyncSession, hub, now: datetime) -> list[tuple[uuid.UUID, str]]:
    """One pass over the teams that are not marked stopped, before the reaper's own (worker/main.py): mark the ones
    whose computers are all gone as stopped ("lost"). Returns what it did. A failure on one team never stops the pass.
    Nothing with an add-on loaded."""
    if not team_api.open_edition() or not settings.teams_enabled:
        return []
    ids = (await db.execute(select(Team.id).where(Team.stopped_at.is_(None)))).scalars().all()
    await db.rollback()
    done: list[tuple[uuid.UUID, str]] = []
    for team_id in ids:
        try:
            team = await db.get(Team, team_id, populate_existing=True)
            if team is None:
                continue
            if await settle(db, team):
                done.append((team_id, "lost"))
                # The files of its lost computers are saved now, from their kept folders, without waiting for the page.
                await team_api.settle_lost(db, hub, await db.get(Team, team_id, populate_existing=True))
            else:
                await db.rollback()
        except Exception:  # noqa: BLE001
            log.exception("team %s: sweep failed", team_id)
            await db.rollback()
    return done


# -- kept files end by themselves ----------------------------------------------------------------------


def keep_until(team: Team) -> datetime | None:
    """When a stopped team's kept files end by themselves: `settings.keep_days` after its last stop. None for a team
    that is not stopped, and with keep_days 0 (kept until the team is deleted)."""
    if not settings.keep_days or team.stopped_at is None:
        return None
    return team.stopped_at + timedelta(days=settings.keep_days)


async def _ended_days(db: AsyncSession, runs: list[Run]) -> int | None:
    """The days a team's files were kept before `expire` removed them. None when it removed none (or never ran)."""
    if not runs:
        return None
    payload = await db.scalar(
        select(RunEvent.payload).where(RunEvent.run_id.in_([r.id for r in runs]), RunEvent.kind == ENDED)
        .order_by(RunEvent.id.desc()).limit(1)
    )
    if not isinstance(payload, dict) or not payload.get("removed"):
        return None
    days = payload.get("days")
    return days if isinstance(days, int) and days > 0 else None


async def expire(db: AsyncSession, hub, now: datetime) -> list[uuid.UUID]:
    """One pass, after `sweep` (worker/main.py): every team stopped for longer than `settings.keep_days` loses its
    kept volumes on its host. Returns the teams whose files were removed now. Each team is dealt with once (a
    `kept_ended` RunEvent), so later passes ask the host nothing. A host that is away, a volume still in use and a
    team being started are left for the next pass. A failure on one team never stops the pass. Nothing with an
    add-on loaded, and nothing with keep_days 0."""
    if not team_api.open_edition() or not settings.teams_enabled or not settings.keep_days:
        return []
    cutoff = now - timedelta(days=settings.keep_days)
    dealt = select(Run.team_id).join(RunEvent, RunEvent.run_id == Run.id).where(RunEvent.kind == ENDED, Run.team_id.is_not(None))
    ids = (
        await db.execute(select(Team.id).where(Team.stopped_at.is_not(None), Team.stopped_at < cutoff, Team.id.not_in(dealt)))
    ).scalars().all()
    await db.rollback()
    done: list[uuid.UUID] = []
    for team_id in ids:
        try:
            if await _expire_one(db, hub, team_id, cutoff):
                done.append(team_id)
        except Exception:  # noqa: BLE001  (also a team that is being started: its lock is held)
            log.info("team %s: its kept files were not ended on this pass", team_id, exc_info=True)
            await db.rollback()
    return done


async def _expire_one(db: AsyncSession, hub, team_id: uuid.UUID, cutoff: datetime) -> bool:
    """Remove one team's kept volumes and write down that it was done. True when volumes were removed."""
    async with team_api.team_lock(db, team_id, wait_s=EXPIRE_LOCK_WAIT_S):
        team = await db.get(Team, team_id, populate_existing=True)
        runs = await team_api.members(db, team_id)
        if team is None or team.stopped_at is None or team.stopped_at >= cutoff or not runs \
                or any(r.status in _LIVE for r in runs):
            await db.rollback()
            return False
        removed = 0
        for host_id in {r.host_id for r in runs if r.host_id is not None}:
            host = await db.get(Host, host_id, populate_existing=True)
            if host is None:
                continue
            if not host.online or not hub.connected(host.name):
                await db.rollback()
                return False
            try:
                reply = await hub.command(
                    host.name, KeptFiles(req_id=uuid.uuid4().hex, action="remove", team_id=str(team_id)), timeout=KEPT_WAIT_S
                )
            except HostError:
                await db.rollback()
                return False
            if reply.ok:
                removed += len((reply.data or {}).get("removed") or [])
            elif reply.error != "bad message":  # a host from before team saving keeps nothing
                log.warning("team %s: its kept files could not be removed: %s", team_id, reply.error)
                await db.rollback()
                return False
        mark = next((r for r in runs if r.team_role == "lead"), runs[0])
        db.add(RunEvent(run_id=mark.id, kind=ENDED, payload={"days": settings.keep_days, "removed": removed}))
        if removed:
            team_api.add_system_line(db, team_id, ENDED_LINE.format(n=_days(settings.keep_days)))
        await db.commit()
        return removed > 0


# -- start again -------------------------------------------------------------------------------------


def _revive(run: Run, now: datetime) -> None:
    """Put an ended run back to before its start, under the same id: the next step is `starting`, like a new run's."""
    run.status = Status.queued.value
    run.status_changed_at = now
    run.started_at = run.ended_at = None
    run.end_reason = run.error = None
    run.compute_end_at = run.compute_paused_at = None
    run.agent_busy = False
    run.agent_finished_at = None
    run.last_activity_at = now  # the idle clock starts again
    run.team_agent_state = run.team_agent_detail = None  # its agent is started again too


async def _keep_recording(db: AsyncSession, run: Run) -> None:
    """Copy the run's recording aside before the next stop overwrites it, and take the run's own recording row away:
    the run has none until its next stop saves one, so a stop that saves none (a crash) never has the old one kept
    twice. Best effort: a start never fails on it."""
    video = (
        await db.execute(select(RunFile).where(RunFile.run_id == run.id, RunFile.kind == "video"))
    ).scalars().first()
    if video is None:
        return
    n = (await db.scalar(
        select(func.count()).select_from(RunFile).where(RunFile.run_id == run.id, RunFile.kind == RECORDING)
    ) or 0) + 1
    path = f"{RECORDING_DIR}/recording-{n}.mp4"
    try:
        size = await get_storage().copy(video_key(str(run.id)), output_key(str(run.id), path))
    except Exception as e:  # noqa: BLE001
        log.warning("run %s: its recording could not be kept: %s", run.id, e)
        return
    db.add(RunFile(run_id=run.id, kind=RECORDING, path=path, size_bytes=size))
    await db.delete(video)


async def start_again(db: AsyncSession, hub, user_id: uuid.UUID, team: Team) -> dict:
    """Start a stopped team again: every member that ran, level by level from the top of the tree, each under its own
    run id on its kept files. Returns {"id", "watch_url", "members"}. Refusals: see `state`. 503 `start_failed` (and
    the computers that had started are stopped, the team stays stopped) when one cannot start."""
    if not team_api.open_edition():
        raise HTTPException(404, "Not Found")
    team_id, name = team.id, team.name
    async with team_api.team_lock(db, team_id):
        team = await db.get(Team, team_id, populate_existing=True)
        await settle(db, team)
        team = await db.get(Team, team_id, populate_existing=True)
        st = await state(db, hub, team)
        if not st["can_start"]:
            await db.rollback()
            status = 503 if st["why"] in ("host_away", "host_old") else 409
            raise refusal(st["why"], status, **{k: st[k] for k in ("needed", "free", "labels", "pc", "kept_days")})
        order = list(st["runs"])
        host = await _team_host(db, hub, await team_api.members(db, team_id))
        if host is None:  # it went away since `state` asked it
            await db.rollback()
            raise refusal("host_away", 503)
        host_id = host.id
        output_limit = await runs_api._output_limit(db, user_id)
        await db.commit()
        started: list[uuid.UUID] = []
        for run_id in order:
            # As for a new computer: under the create lock, so starts at the same time count each other.
            await db.execute(select(func.pg_advisory_xact_lock(runs_api.CREATE_LOCK)))
            run = await db.get(Run, run_id, with_for_update=True, populate_existing=True)
            host = await db.get(Host, host_id, populate_existing=True)
            label = run.team_label
            if await _room(db, host) < 1:
                await db.rollback()
                await _undo(db, hub, user_id, started)
                raise refusal("no_room", needed=len(order), free=0)
            await _keep_recording(db, run)
            _revive(run, datetime.now(timezone.utc))
            if await runs_api._launch(db, hub, run, host, output_limit) is None:  # commits `starting`, or `failed`
                low = disk_low(await db.scalar(select(Run.error).where(Run.id == run_id)))
                await _undo(db, hub, user_id, started)
                if low:  # the host will not start a kept home on a nearly full disk
                    raise refusal(DISK_LOW, **low)
                raise refusal("start_failed", 503, label=label)
            started.append(run_id)
        team = await db.get(Team, team_id, with_for_update=True, populate_existing=True)
        team.stopped_at = None
        team.away_at = None  # the owner who starts it again is here
        team.extra_computers = 0
        await db.commit()
        runs = await team_api.members(db, team_id)
        models = list(team.models or [])
        repos = github.repos_of(team)  # each computer gets them again when it is ready (api/github.py)
        out = [team_api.member_dict(r, models) for r in runs if r.id in started]
        for run_id in started:  # each agent is told what happened: the first thing its next tool call returns
            run = await db.get(Run, run_id, with_for_update=True, populate_existing=True)
            await record_event(db, run, "user_message", {"text": AGENT_NOTE, "system": True})  # commits
        team_api.add_system_line(db, team_id, STARTED_LINE)  # last, so the chat ends on it
        await db.commit()
    url = team_api.watch_url(team_id)
    return {"id": str(team_id), "name": name, "watch_url": url, "members": out, "repos": repos}


async def _undo(db: AsyncSession, hub, user_id: uuid.UUID, started: list[uuid.UUID]) -> None:
    """A start again that failed part way: stop the computers that had started. The team stays stopped."""
    await db.rollback()
    await team_api._stop_runs(db, hub, user_id, started)
    await db.commit()


# -- the recordings from before ----------------------------------------------------------------------


async def recordings(db: AsyncSession, team: Team, user_id: uuid.UUID) -> dict:
    """The recordings kept from before each start again, oldest first: {"recordings": [{"label", "n", "size", "ts",
    "url"}]}. `url` is a signed link."""
    runs = await team_api.members(db, team.id)
    label_of = {r.id: r.team_label for r in runs}
    rows = (
        await db.execute(
            select(RunFile).where(RunFile.run_id.in_(list(label_of)), RunFile.kind == RECORDING).order_by(RunFile.id)
        )
    ).scalars().all() if runs else []
    out = []
    for f in rows:
        n = _recording_n(f.path)
        label = label_of[f.run_id]
        out.append({
            "label": label, "n": n, "size": f.size_bytes, "ts": f.created_at.isoformat() if f.created_at else None,
            "url": signed_url(user_id, f"/teams/{team.id}/recordings/{label}/{n}"),
        })
    out.sort(key=lambda r: (r["n"], r["label"]))
    await db.commit()
    return {"recordings": out}


def _recording_n(path: str) -> int:
    try:
        return int(path.rsplit("-", 1)[-1].split(".")[0])
    except ValueError:
        return 0


async def recording_file(request: Request, db: AsyncSession, team: Team, label: str, n: int, download: bool = False):
    """One kept recording, streamed with Range support so the page's player can seek (as the last recording is,
    api/team_results.py `recording`). `download` sends it as a file named after the team, the member and its number."""
    run = team_api.find_member(await team_api.members(db, team.id), label)
    row = None
    if run is not None:
        row = (
            await db.execute(
                select(RunFile).where(
                    RunFile.run_id == run.id, RunFile.kind == RECORDING,
                    RunFile.path == f"{RECORDING_DIR}/recording-{n}.mp4",
                )
            )
        ).scalar_one_or_none()
    await db.commit()
    if row is None:
        raise HTTPException(404, "file not found")
    size = row.size_bytes or 0
    rng = runs_api.parse_range(request.headers.get("range"), size)
    key = output_key(str(run.id), row.path)
    chunks = get_storage().open(key) if rng is None else get_storage().open(key, *rng)
    try:
        first = await anext(chunks)
    except StopAsyncIteration:
        first = b""
    except (FileNotFoundError, ValueError):
        raise HTTPException(404, "file not found") from None

    async def body():
        try:
            yield first
            async for chunk in chunks:
                yield chunk
        finally:
            await chunks.aclose()

    name = re.sub(r"[^\w .-]+", "", f"{team.name} - {run.team_label.replace(team_api.SEP, '-')} - screen recording {n}").strip()
    headers = {
        "Content-Disposition": runs_api._disposition("output" if download else "video", f"{name}.mp4"),
        "X-Content-Type-Options": "nosniff", "Accept-Ranges": "bytes", "Content-Length": str(size),
    }
    status = 200
    if rng is not None:
        status = 206
        headers["Content-Range"] = f"bytes {rng[0]}-{rng[1]}/{size}"
        headers["Content-Length"] = str(rng[1] - rng[0] + 1)
    return StreamingResponse(body(), status_code=status, media_type="video/mp4", headers=headers)


# -- delete ------------------------------------------------------------------------------------------


async def delete_team(db: AsyncSession, hub, team: Team) -> dict:
    """Delete a stopped team: its kept volumes on the host first (so nothing is left on the disk when that fails, the
    team stays and can be deleted again), then its stored files and its rows. 409 `running` or `saving` while a
    computer is live, 503 `host_away` while the host that keeps its files does not answer."""
    if not team_api.open_edition():
        raise HTTPException(404, "Not Found")
    team_id = team.id
    runs = await team_api.members(db, team_id)
    if any(r.status in _LIVE for r in runs):
        code = "running" if team.stopped_at is None else "saving"
        await db.rollback()
        raise refusal(code)
    host_ids = {r.host_id for r in runs if r.host_id is not None}
    removed: list[str] = []
    for host_id in host_ids:
        host = await db.get(Host, host_id, populate_existing=True)
        if host is None:
            continue
        name = host.name
        if not host.online or not hub.connected(name):
            await db.rollback()
            raise refusal("host_away", 503)
        try:
            reply = await hub.command(
                name, KeptFiles(req_id=uuid.uuid4().hex, action="remove", team_id=str(team_id)), timeout=KEPT_WAIT_S
            )
        except HostError:
            await db.rollback()
            raise refusal("host_away", 503) from None
        if reply.ok:
            removed += list((reply.data or {}).get("removed") or [])
        elif reply.error != "bad message":  # a host from before team saving keeps nothing
            await db.rollback()
            raise HTTPException(502, {"code": "remove_failed", "message": f"The team's files could not be removed: {reply.error}"})
    run_ids = [r.id for r in runs]
    await db.commit()
    storage = get_storage()
    for rid in run_ids:
        try:
            await storage.delete_prefix(f"runs/{rid}/")
        except Exception:  # noqa: BLE001  the rows go next, so nothing reads these files again
            log.warning("run %s: could not delete its stored files", rid)
    messages = select(TeamMessage.id).where(TeamMessage.team_id == team_id)
    await db.execute(delete(TeamReceipt).where(TeamReceipt.message_id.in_(messages)))
    if run_ids:
        await db.execute(delete(TeamReceipt).where(TeamReceipt.run_id.in_(run_ids)))
        await db.execute(delete(RunEvent).where(RunEvent.run_id.in_(run_ids)))
        await db.execute(delete(RunFile).where(RunFile.run_id.in_(run_ids)))
    await db.execute(delete(TeamMessage).where(TeamMessage.team_id == team_id))
    await db.execute(delete(TeamPin).where(TeamPin.team_id == team_id))
    await db.execute(delete(TeamProposal).where(TeamProposal.team_id == team_id))
    await db.execute(delete(Run).where(Run.team_id == team_id))
    await db.execute(delete(Team).where(Team.id == team_id))
    await db.commit()
    return {"id": str(team_id), "deleted": True, "removed": len(removed)}


