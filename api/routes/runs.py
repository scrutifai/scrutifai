"""Runs API for the web app: read a computer, chat, take control, hand back, stop, files, events, live view.

Every route is scoped to the signed-in user, and another user's run is a 404. Every status change is
recorded as a `status` event (`record_event`), and the run row is loaded FOR UPDATE before it.

Host commands:
- start_run commits `starting` before it sends StartRun, so the host's `running` always finds `starting`.
  When no host has room (see core.compute.pool), or an older run waits for the same hardware, the run stays
  `queued` and `queue_loop` starts it later through the same path. Stopping a queued run fails it at once.
- take-control and messages hold the run row while the host acknowledges, and commit the change only after
  an ok Reply. A failed command rolls back and returns 502, so the run never shows a state the host did not
  reach. take-control does not wait for the pause: the host sends `control_ready` when the desktop is the
  user's. Its `status` and `takeover` events share one commit, so `control_ready` always lands after both.
  password-pause works the same way, and its `password_pause` event lands before the host's `recording_paused`.
- hand-back commits `running` first. A failed
  HandBack restores `user_control` and returns 502. The `handback` event is recorded only after an ok Reply,
  so the view stays unlocked on a failure.
- stop commits `finishing` first (the host's `done` is legal only from finishing). If StopRun then fails,
  the run stays in finishing; the next Hello resends it, else the reaper fails it after 10 minutes.
  A `starting` run is failed("user") at once and then sent a best-effort StopRun.
"""

import asyncio
import contextlib
import logging
import mimetypes
import uuid
from datetime import datetime, timezone
from urllib.parse import quote, urlsplit

import pydantic
from fastapi import APIRouter, Body, Depends, HTTPException, Request, WebSocket
from fastapi.responses import StreamingResponse
from sqlalchemy import delete, func, select
from sqlalchemy.ext.asyncio import AsyncSession

import core.slots  # noqa: F401  (registers options)
from api import hosts
from api.auth import current_user, is_admin, queue_owner_ids, websocket_user
from api.desktop_activity import WatchedBrowser
from api.events import broker, event_dict, record_event, record_events
from api.file_links import file_user, signed_url
from api.hosts import HostCommandTimeout, HostError
from core import caps, registry, start_route
from core.extensions import emit_computer_ended, emit_computer_started, ext
from core.compute.pool import pick_host, unavailable_hardware
from core.hostproto import AddFiles, HandBack, LoginWindow, PasswordPause, SendMessage, StartRun, StopRun, TakeControl
from core.run_config import ClientRunConfig, ConfigError, RunConfig, validate
from core.sessions.lifecycle import LIVE, Status, transition
from core.settings import settings
from core.slots.harness.external import is_external
from core.preview import attach, preview_media_type, split_preview
from core.storage import get_storage, input_key, live_copy_key, output_key, preview_key, video_key
from core.storage.base import rel_path_ok
from db.models import (
    Host,
    Run,
    RunEvent,
    RunFile,
    User,
    UserFile,
)
from db.session import get_db

log = logging.getLogger("api.runs")


router = APIRouter()

# Serializes run creation: the one-live-run check and the host pick both see every committed run.
CREATE_LOCK = 0x5C12_0001
POLICY_VIOLATION = 1008
INTERNAL_ERROR = 1011
# Run states with a desktop to watch. During `credit_hold` and `saving` the user keeps the view but cannot take control.
LIVE_VIEW = (Status.running.value, Status.user_control.value, Status.credit_hold.value, Status.saving.value)
FILE_KINDS = ("output", "video", "preview")
MAX_RUN_FILES = 50
_background: set[asyncio.Task] = set()


def get_hub():
    """The host hub. Tests override this dependency with a fake."""
    return hosts.hub


class CreateRun(pydantic.BaseModel):
    task_text: str = pydantic.Field(min_length=1)
    config: dict = {}
    files: list[str] = pydantic.Field(default=[], max_length=MAX_RUN_FILES)  # the user's file paths
    title: str | None = pydantic.Field(default=None, max_length=80)  # Simple mode: the job's name


class MessageIn(pydantic.BaseModel):
    text: str = pydantic.Field(min_length=1)
    voice: bool = False  # said in voice mode: the reply is read aloud, so the agent is asked to keep it short


class AddFilesIn(pydantic.BaseModel):
    paths: list[str] = pydantic.Field(min_length=1, max_length=20)


class HandBackIn(pydantic.BaseModel):
    note: str | None = None


class LoginIn(pydantic.BaseModel):
    """The website to sign in to: "github.com" or a full http(s) address."""

    url: str = pydantic.Field(min_length=1, max_length=2000)

    @pydantic.field_validator("url")
    @classmethod
    def _web_address(cls, value: str) -> str:
        url = value.strip()
        if "://" not in url:
            url = f"https://{url}"
        try:
            parts = urlsplit(url)
            host = parts.hostname
            parts.port  # noqa: B018  (raises on a bad one)
        except ValueError:
            host = None
        bad = any(c.isspace() or ord(c) < 32 for c in url)
        if bad or not host or parts.scheme not in ("http", "https") or parts.username is not None or parts.password is not None:
            raise ValueError("not a web address")
        return url

    @property
    def site(self) -> str:
        return urlsplit(self.url).hostname or ""


class RunFileLinkIn(pydantic.BaseModel):
    kind: str
    path: str


def _iso(dt):
    return dt.isoformat() if dt is not None else None


def _duration(run: Run) -> float | None:
    if run.started_at is None or run.ended_at is None:
        return None
    return (run.ended_at - run.started_at).total_seconds()


def run_dict(run: Run) -> dict:
    return {
        "id": str(run.id),
        "status": run.status,
        "task_text": run.task_text,
        "title": run.title,
        "config": run.config,
        "agent_busy": run.agent_busy,
        "end_reason": run.end_reason,
        "created_at": _iso(run.created_at),
        "started_at": _iso(run.started_at),
        "ended_at": _iso(run.ended_at),
        "status_changed_at": _iso(run.status_changed_at),
        "duration_s": _duration(run),
        "input_files": list(run.input_files or []),
        "credit_hold_until": _iso(run.credit_hold_until),
    }


def _uuid(value: str) -> uuid.UUID | None:
    try:
        return uuid.UUID(value)
    except ValueError:
        return None


async def _user_run(db: AsyncSession, user_id: uuid.UUID, run_id: str, *, lock: bool = False) -> Run:
    """The user's run, or 404. `lock` loads it FOR UPDATE."""
    rid = _uuid(run_id)
    if rid is None:
        raise HTTPException(404, "run not found")
    q = select(Run).where(Run.id == rid, Run.user_id == user_id).execution_options(populate_existing=True)
    if lock:
        q = q.with_for_update()
    run = (await db.execute(q)).scalar_one_or_none()
    if run is None:
        raise HTTPException(404, "run not found")
    return run


async def _viewable_run(db: AsyncSession, user: User, run_id: str) -> Run:
    """The user's own run, or any run for an admin (read routes only), otherwise 404."""
    if not is_admin(user):
        return await _user_run(db, user.id, run_id)
    rid = _uuid(run_id)
    run = (await db.execute(select(Run).where(Run.id == rid).execution_options(populate_existing=True))).scalar_one_or_none() if rid else None
    if run is None:
        raise HTTPException(404, "run not found")
    return run


async def _control_run(db: AsyncSession, user: User, run_id: str) -> Run:
    """The user's own run, or any run for an admin, locked FOR UPDATE: the routes that drive a live run."""
    if not is_admin(user):
        return await _user_run(db, user.id, run_id, lock=True)
    rid = _uuid(run_id)
    q = select(Run).where(Run.id == rid).with_for_update().execution_options(populate_existing=True)
    run = (await db.execute(q)).scalar_one_or_none() if rid else None
    if run is None:
        raise HTTPException(404, "run not found")
    return run


async def _set_status(db: AsyncSession, run: Run, to: Status, reason: str | None = None) -> None:
    first_end = run.ended_at is None
    transition(run, to, reason=reason)
    if first_end and run.ended_at is not None:
        await emit_computer_ended(db, run)  # before record_event: that commits, and the hook's rows go with it
    await record_event(db, run, "status", {"status": to.value, "reason": reason})


async def _host_name(db: AsyncSession, run: Run) -> str | None:
    if run.host_id is None:
        return None
    host = await db.get(Host, run.host_id)
    return host.name if host is not None else None


def _spawn(coro) -> None:
    task = asyncio.create_task(coro)
    _background.add(task)
    task.add_done_callback(_background.discard)


async def _send(db: AsyncSession, hub, run: Run, msg) -> str | None:
    """Send a command to the run's host. Returns None when the host accepted it, else the error."""
    name = await _host_name(db, run)
    if name is None:
        return "run has no host"
    try:
        reply = await hub.command(name, msg)
    except HostError as e:
        return f"{type(e).__name__}: {e}"
    return None if reply.ok else (reply.error or "refused")


def _req() -> str:
    return uuid.uuid4().hex


# -- catalog and reads -------------------------------------------------------------------------------


@router.get("/runs/{run_id}")
async def get_run(run_id: str, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)):
    run = await _viewable_run(db, user, run_id)
    out = run_dict(run)
    if run.status == Status.queued.value:
        out["queue_position"] = await queue_position(db, run)
    return out


# -- create ------------------------------------------------------------------------------------------


async def own_files(db: AsyncSession, user_id: uuid.UUID, paths: list[str]) -> list[str]:
    """Those of `paths` that are in the user's Files, once each."""
    if not paths:
        return []
    found = set(
        (await db.execute(select(UserFile.path).where(UserFile.user_id == user_id, UserFile.path.in_(paths)))).scalars()
    )
    return [p for p in dict.fromkeys(paths) if p in found]


async def start_run(
    db: AsyncSession,
    hub,
    user_id: uuid.UUID,
    body: CreateRun,
    *,
    run_id: uuid.UUID | None = None,
    team_seat=None,
) -> dict:
    """Create a computer for the user's own agent (harness `external`) and start it, or queue it. `run_id`: the new
    run's id, when the caller stores it too. What the caller has changed is committed with the run, or rolled back.
    Any other harness is a 422: the job product is retired (D6).
    `team_seat`: an api.teams.TeamSeat, for a member of an agent team (api/routes/teams.py): its team, label and role.
"""
    if not is_external(body.config):
        await db.rollback()
        raise HTTPException(422, {"field": "harness", "message": "only computers for your own agent start here"})
    user = await db.get(User, user_id)
    try:
        client_cfg = ClientRunConfig.model_validate(body.config).model_dump()
        cfg = validate(RunConfig(**client_cfg))
    except ConfigError as e:
        raise HTTPException(422, {"field": e.field, "message": e.message}) from None
    except pydantic.ValidationError as e:
        err = e.errors()[0]
        field = str(err["loc"][0]) if err.get("loc") else "config"
        raise HTTPException(422, {"field": field, "message": err["msg"]}) from None
    config = cfg.model_dump()
    hardware = registry.get("hardware", cfg.hardware)
    if cfg.hardware in await unavailable_hardware(db):
        await db.rollback()
        raise HTTPException(
            409, {"field": "hardware", "message": f"{cfg.hardware.upper()} is not available right now. Pick another, or try again later."}
        )
    user_files = list(dict.fromkeys(body.files))  # once each, in the order given
    files = list(user_files)
    if user_files:
        known = set(
            (
                await db.execute(select(UserFile.path).where(UserFile.user_id == user_id, UserFile.path.in_(user_files)))
            ).scalars()
        )
        unknown = [p for p in user_files if p not in known]
        if unknown:
            await db.rollback()
            raise HTTPException(422, {"field": "files", "message": "unknown file", "paths": unknown})

    # Held until the `starting` (or `failed`) commit below.
    await db.execute(select(func.pg_advisory_xact_lock(CREATE_LOCK)))
    # A computer for the user's own connected agent (`external`, team members included) is never charged and never
    # limited by a plan or credit (owner 2026-12-19). Only the technical limits stay: settings.external_live_max live
    # computers per user and the rest of the start policy. Decided under the lock, so parallel starts count each other.
    try:
        caps.check_hardware(config, user_id)
        await ext.starts.check_computer(db, user, config, datetime.now(timezone.utc))
    except HTTPException:
        await db.rollback()
        raise

    output_limit = await _output_limit(db, user_id)

    run = Run(
        id=run_id or uuid.uuid4(),
        user_id=user_id,
        status=Status.queued.value,
        config=config,
        task_text=body.task_text,
        input_files=files,
        title=(body.title or "").strip() or None,
        team_id=team_seat.team_id if team_seat is not None else None,
        team_label=team_seat.label if team_seat is not None else None,
        team_role=team_seat.role if team_seat is not None else None,
        team_model=getattr(team_seat, "model", None),
        team_task=getattr(team_seat, "task", None),
        team_job=getattr(team_seat, "job", None),
    )
    db.add(run)
    await db.flush()
    new_id = run.id
    # A run ahead in the line for the same hardware goes first, so a free slot is never taken out of turn.
    host = None if await _waiting_ahead(db, run) else await pick_host(db, hardware)
    if host is None and is_external(config) and settings.external_when_full == "refuse":
        await db.rollback()
        caps.note_refused(user=user_id, reason="full")
        raise HTTPException(503, {"field": "computers", "code": "full", "message": caps.BUSY})
    # Kept or dropped with this run row. The add-on writes the first-computer event here.
    await emit_computer_started(db, run, via=start_route.current(), queued=host is None)
    if host is None:
        await record_event(db, run, "status", {"status": Status.queued.value, "reason": None})  # releases the lock
        out = {"id": str(run.id), "status": run.status}
        return out
    started = await _launch(db, hub, run, host, output_limit)
    out = {"id": str(started.id), "status": started.status} if started is not None else None
    if out is None:
        raise HTTPException(503, await _refused_words(db, new_id) or "the host could not start this run")
    return out


async def _refused_words(db: AsyncSession, run_id: uuid.UUID) -> str | None:
    """Team saving: the plain sentence when the host refused the start because Docker's disk is nearly full."""
    from api import team_continue  # imports this module

    return team_continue.disk_words(await db.scalar(select(Run.error).where(Run.id == run_id)))


def _keep_fields(run: Run) -> dict:
    from api import team_continue  # imports this module

    return team_continue.start_fields(run)


def _host_config(config: dict | None) -> dict:
    """Only the keys of today's RunConfig. A stored row from before the model catalog was retired still has model and
    reasoning keys, and the host agent refuses unknown keys."""
    return {k: v for k, v in (config or {}).items() if k in RunConfig.model_fields}


async def _output_limit(db: AsyncSession, user_id: uuid.UUID) -> int | None:
    """The most a computer may store: the machine cap (`max_output_bytes`, 0 = none), or the user's remaining storage
    when that is less. None: no limit at all (the open defaults)."""
    remaining = await ext.storage.remaining(db, user_id)
    machine = settings.max_output_bytes or None
    if remaining is None or machine is None:
        return machine if remaining is None else remaining
    return min(machine, remaining)


async def _launch(db: AsyncSession, hub, run: Run, host: Host, output_limit: int | None) -> Run | None:
    """Send `run` to `host`. Commits `starting` first (which ends the caller's CREATE_LOCK transaction), then sends
    StartRun. Returns the run, or None once it is marked failed."""
    host_name = host.name
    run.host_id = host.id
    await _set_status(db, run, Status.starting)
    rid, user_id, files = str(run.id), run.user_id, list(run.input_files or [])

    msg = StartRun(
        req_id=_req(),
        run_id=rid,
        config=_host_config(run.config),
        task_text=run.task_text,
        gateway_url="",
        gateway_token="",
        files=files,
        output_limit_bytes=output_limit,
        snapshot_max_bytes=0,
        resume=None,
        max_minutes=run.max_minutes,
        team_id=str(run.team_id) if run.team_id is not None else None,
        team_lead=run.team_role == "lead",
        **(caps.limits() if is_external(run.config) else {}),  # a free computer's CPU, memory and process caps
        **_keep_fields(run),  # team saving (the open edition): a team member's home is kept
    )
    try:
        reply = await hub.command(host_name, msg)
        error = None if reply.ok else (reply.error or "refused")
    except HostError as e:
        error = f"{type(e).__name__}: {e}"
        timed_out = isinstance(e, HostCommandTimeout)
    else:
        timed_out = False
    if error is None:
        return run

    log.warning("run %s: StartRun to %s failed: %s", rid, host_name, error)
    run = await _user_run(db, user_id, rid, lock=True)
    if run.status == Status.starting.value:
        run.error = error  # admin only
        await _set_status(db, run, Status.failed, "start_failed")
        if timed_out:
            # The host may have started it after all. Stop it in the background (best effort).
            _spawn(_stop_quietly(hub, host_name, rid, "start_failed"))
        return None
    await db.commit()
    if run.status in (Status.running.value, Status.user_control.value):
        # The reply was lost, but the host started the run and reported it.
        return run
    return None


# -- waiting line ------------------------------------------------------------------------------------


def _hardware(run: Run) -> str:
    return (run.config or {}).get("hardware", "cpu")


async def _queued(db: AsyncSession, *, lock: bool = False) -> list[Run]:
    """Every waiting run in the order they start: oldest first."""
    q = (
        select(Run)
        .where(Run.status == Status.queued.value)
        .order_by(Run.created_at, Run.id)
    )
    owners = queue_owner_ids()  # an add-on may keep the line to some users (hosted: the admins, while only they get in)
    if owners is not None:
        q = q.where(Run.user_id.in_(owners))
    if lock:
        q = q.with_for_update()
    return list((await db.execute(q.execution_options(populate_existing=True))).scalars().all())


async def _waiting_ahead(db: AsyncSession, run: Run) -> bool:
    """Whether a run that starts before `run` is waiting for the same hardware."""
    same = [r.id for r in await _queued(db) if _hardware(r) == _hardware(run)]
    return run.id in same and same.index(run.id) > 0


async def queue_position(db: AsyncSession, run: Run) -> int:
    """1 for the next run to start on this hardware."""
    same = [r.id for r in await _queued(db) if _hardware(r) == _hardware(run)]
    return same.index(run.id) + 1 if run.id in same else 1


async def start_queued(db: AsyncSession, hub) -> list[uuid.UUID]:
    """Start waiting runs, in line order per hardware, while there is room. Returns the runs it sent to a host
    or failed. Each one is picked under CREATE_LOCK, like a new run, so a create and this never race."""
    handled: list[uuid.UUID] = []
    while True:
        await db.execute(select(func.pg_advisory_xact_lock(CREATE_LOCK)))
        picked: tuple[Run, Host] | None = None
        full: set[str] = set()
        retired: Run | None = None
        for run in await _queued(db, lock=True):
            if not is_external(run.config):
                retired = run  # queued before the job product was retired (D6)
                break
            hw = _hardware(run)
            if hw in full:
                continue  # a run ahead in the line for this hardware is waiting too
            try:
                host = await pick_host(db, registry.get("hardware", hw))
            except registry.UnknownOption:
                host = None
            if host is not None:
                picked = (run, host)
                break
            full.add(hw)
        if retired is not None:
            await _set_status(db, retired, Status.failed, "retired")  # failed, never started
            handled.append(retired.id)
            continue
        if picked is None:
            await db.rollback()
            return handled
        run, host = picked
        handled.append(run.id)
        output_limit = await _output_limit(db, run.user_id)
        if await _launch(db, hub, run, host, output_limit) is None:
            return handled  # a host that just refused one start would likely refuse the next: wait a pass


async def queue_loop(session_factory, hub, interval: float = 2.0) -> None:
    """Start waiting runs forever, with a fresh session per pass. Survives exceptions, stops on cancellation."""
    while True:
        try:
            async with session_factory() as db:
                started = await start_queued(db, hub)
            if started:
                log.info("started %d waiting run(s): %s", len(started), started)
        except asyncio.CancelledError:
            raise
        except Exception:  # noqa: BLE001
            log.exception("queue pass failed")
        await asyncio.sleep(interval)


async def _stop_quietly(hub, host_name: str, run_id: str, reason: str) -> None:
    try:
        await hub.command(host_name, StopRun(req_id=_req(), run_id=run_id, reason=reason))
    except Exception as e:  # noqa: BLE001
        log.warning("run %s: best-effort StopRun failed: %s", run_id, e)


# -- control -----------------------------------------------------------------------------------------


def _require(run: Run, *allowed: Status) -> None:
    if run.status not in {s.value for s in allowed}:
        raise HTTPException(409, f"run is {run.status}")


async def _fail_502(db: AsyncSession, error: str):
    await db.rollback()
    raise HTTPException(502, f"host did not accept the command: {error}")


async def send_user_message(
    db: AsyncSession, hub, run: Run, text: str, *, voice: bool = False
) -> str | None:
    """Store the user's words. The caller has locked the run and checked it is running. Returns None after storing the
    event. Commits. The user's Claude Code gets the message with its next tool call for the run (api/routes/mcp.py),
    which marks it delivered."""
    run.last_activity_at = datetime.now(timezone.utc)
    run.agent_finished_at = None  # the user wants more, so the session must not end on the earlier finish
    await record_event(
        db, run, "user_message",
        {"text": text, **({"voice": True} if voice else {})},
    )
    return None


PASSWORD_NOTE = (
    "The owner paused the recording, typed a password on this computer and gave it back to you. You were not shown "
    "what they typed. Take a screenshot to see the screen as it is now, then go on."
)


async def password_steps(db: AsyncSession, runs: list[Run]) -> dict[uuid.UUID, str]:
    """How far the password pause of each run is, for the runs that are in one: "pausing" (asked for; the recording may
    still run) or "ready" (the host has stopped it: the owner may type). It ends with the hand back."""
    ids = [r.id for r in runs if r.status == Status.user_control.value]
    if not ids:
        return {}
    kinds = ("takeover", "password_pause", "recording_paused", "handback")
    rows = await db.execute(
        select(RunEvent.run_id, RunEvent.kind).distinct(RunEvent.run_id)
        .where(RunEvent.run_id.in_(ids), RunEvent.kind.in_(kinds))
        .order_by(RunEvent.run_id, RunEvent.id.desc())
    )
    steps = {"password_pause": "pausing", "recording_paused": "ready"}
    return {rid: steps[kind] for rid, kind in rows if kind in steps}


async def hand_back_run(db: AsyncSession, hub, run: Run, note: str | None) -> str | None:
    """Give the desktop back to the agent. The caller has locked the run and checked it is under user control.
    Returns the host's error, with the run put back under user control, else None. Commits."""
    run_id = run.id
    password = bool(await password_steps(db, [run]))
    # The idle clock restarts here, or a long takeover would idle-stop the run before the agent resumes.
    run.last_activity_at = datetime.now(timezone.utc)
    await _set_status(db, run, Status.running)
    error = await _send(db, hub, run, HandBack(req_id=_req(), run_id=str(run_id), note=note))
    if error is not None:
        run = await db.get(Run, run_id, with_for_update=True, populate_existing=True)
        if run is not None and run.status == Status.running.value:
            await _set_status(db, run, Status.user_control)
        return error
    await record_event(db, run, "handback", {"note": note})
    if password and is_external(run.config):
        # The host's summary cannot reach the owner's own agent, which may be waiting for this login.
        await record_event(db, run, "user_message", {"text": PASSWORD_NOTE, "system": True})
    return None


@router.post("/runs/{run_id}/messages")
async def send_message(
    run_id: str,
    body: MessageIn,
    user: User = Depends(current_user),
    db: AsyncSession = Depends(get_db),
    hub=Depends(get_hub),
):
    run = await _control_run(db, user, run_id)
    if is_external(run.config) and run.user_id != user.id:
        # It reaches the owner's own Claude Code as their instructions: nobody else, an admin neither, may write it.
        await db.rollback()
        raise HTTPException(403, "only the job's owner can write to its Claude Code")
    _require(run, Status.running)
    error = await send_user_message(db, hub, run, body.text, voice=body.voice)
    if error is not None:
        await _fail_502(db, error)
    await db.commit()
    return {"id": str(run.id), "status": run.status}


@router.post("/runs/{run_id}/files")
async def add_files(
    run_id: str,
    body: AddFilesIn,
    user: User = Depends(current_user),
    db: AsyncSession = Depends(get_db),
    hub=Depends(get_hub),
):
    """Put some of the owner's Files into a live run and tell the agent. Only the owner: an upload goes to the
    uploader's own Files. A path already in the run is sent again, so a re-dropped file replaces the old one."""
    run = await _control_run(db, user, run_id)
    if run.user_id != user.id:
        raise HTTPException(403, "only the run's owner can add files")
    _require(run, Status.running, Status.user_control)
    paths = list(dict.fromkeys(body.paths))
    found = await own_files(db, run.user_id, paths)
    if missing := [p for p in paths if p not in found]:
        raise HTTPException(400, f"not in your files: {', '.join(missing)}")
    error = await give_files(db, hub, run, paths)
    if error is not None:
        raise HTTPException(502, f"host did not accept the command: {error}")
    return {"id": str(run.id), "status": run.status, "added": paths}


async def give_files(db: AsyncSession, hub, run: Run, paths: list[str]) -> str | None:
    """Put some of the owner's Files into a live run and tell the agent. The caller has locked the run and checked it
    is live. Returns the host's error, else None. Commits."""
    run_id = run.id
    old = list(run.input_files or [])
    new = [p for p in paths if p not in old]
    run.input_files = old + new  # a new list, so the change is saved
    # Committed before the command: the host fetches each file at once, through a route that reads input_files.
    await db.commit()
    error = await _send(db, hub, run, AddFiles(req_id=_req(), run_id=str(run.id), files=paths))
    if error is not None:
        run = await db.get(Run, run_id, with_for_update=True, populate_existing=True)
        if run is not None:
            run.input_files = [p for p in (run.input_files or []) if p not in new]
        await db.commit()
        return error
    run.last_activity_at = datetime.now(timezone.utc)
    run.agent_finished_at = None  # the agent has new files to work on, so the session must not end on its finish
    await record_event(db, run, "files_added", {"paths": paths})
    return None


@router.post("/runs/{run_id}/take-control")
async def take_control(
    run_id: str, user: User = Depends(current_user), db: AsyncSession = Depends(get_db), hub=Depends(get_hub)
):
    run = await _control_run(db, user, run_id)
    _require(run, Status.running)
    error = await _send(db, hub, run, TakeControl(req_id=_req(), run_id=str(run.id)))
    if error is not None:
        await _fail_502(db, error)
    transition(run, Status.user_control)
    await record_events(
        db, run, [("status", {"status": Status.user_control.value, "reason": None}), ("takeover", {})]
    )
    return {"id": str(run.id), "status": run.status}


@router.post("/runs/{run_id}/password-pause")
async def password_pause(
    run_id: str, user: User = Depends(current_user), db: AsyncSession = Depends(get_db), hub=Depends(get_hub)
):
    """Pause the recording so the user can type a password. A running run is taken over privately, and a
    takeover in progress turns private. The host sends `recording_paused` once the recorder has stopped, and
    the hand back starts it again."""
    run = await _control_run(db, user, run_id)
    _require(run, Status.running, Status.user_control)
    if run.status == Status.running.value:
        msg = TakeControl(req_id=_req(), run_id=str(run.id), private=True)
    else:
        msg = PasswordPause(req_id=_req(), run_id=str(run.id))
    error = await _send(db, hub, run, msg)
    if error is not None:
        await _fail_502(db, error)
    events = [("password_pause", {})]
    if isinstance(msg, TakeControl):
        transition(run, Status.user_control)
        events = [("status", {"status": Status.user_control.value, "reason": None}), ("takeover", {}), *events]
    await record_events(db, run, events)
    return {"id": str(run.id), "status": run.status}


# -- the private login window -------------------------------------------------------------------------

LOGIN_WAIT_S = 75.0  # the host gives `open` 70 s (host_agent/supervisor.py LOGIN_SECONDS)


def login_note(site: str) -> str:
    return (
        f"The owner signed in to {site} for you, in a private window you were not shown. The signed-in browser is on "
        'your screen now, in the window "Signed-in browser": use it with the mouse and keyboard and read it from '
        "screenshots. Files it downloads are in /downloads. It cannot upload files, and it has no developer tools. If "
        'the site asks for a password again, ask the owner to press "Log in to a website" once more: never ask them to '
        "type a password on your screen."
    )


async def login_windows(db: AsyncSession, runs: list[Run]) -> dict[uuid.UUID, dict]:
    """The private login window of each live run that has one: {"state": "ready" (the owner is signing in, the agent
    cannot see it) or "shared" (the agent has the signed-in browser), "site": its host name}. None while
    `settings.login_window` is off, so the page and the private screen's websocket have none either."""
    if not settings.login_window:
        return {}
    ids = [r.id for r in runs if r.status in (Status.running.value, Status.user_control.value)]
    if not ids:
        return {}
    rows = await db.execute(
        select(RunEvent.run_id, RunEvent.payload).distinct(RunEvent.run_id)
        .where(RunEvent.run_id.in_(ids), RunEvent.kind == "login_window")
        .order_by(RunEvent.run_id, RunEvent.id.desc())
    )
    return {rid: {"state": p["state"], "site": p.get("site", "")} for rid, p in rows if p.get("state") in ("ready", "shared")}


async def _login_run(db: AsyncSession, user: User, run_id: str) -> Run:
    """The user's own live run, locked. An admin gets no login window on somebody else's computer."""
    if not settings.login_window:
        raise HTTPException(404, "the login window is switched off")
    run = await _user_run(db, user.id, run_id, lock=True)
    _require(run, Status.running, Status.user_control)
    return run


async def _login(db: AsyncSession, hub, run: Run, action: str, url: str = "") -> dict:
    """Send one LoginWindow and return the host's data, or raise the 502. The row is not locked while the host works:
    a browser takes seconds to open."""
    name = await _host_name(db, run)
    run.last_activity_at = datetime.now(timezone.utc)
    await db.commit()
    if name is None:
        await _fail_502(db, "run has no host")
    msg = LoginWindow(req_id=_req(), run_id=str(run.id), action=action, url=url)
    try:
        reply = await hub.command(name, msg, timeout=LOGIN_WAIT_S)
    except HostError as e:
        await _fail_502(db, f"{type(e).__name__}: {e}")
    if not reply.ok:
        await _fail_502(db, reply.error or "refused")
    return reply.data or {}


async def _login_state(db: AsyncSession, user: User, run_id: str, state: str, site: str) -> dict:
    run = await _login_run(db, user, run_id)  # locked again: it may have stopped meanwhile
    await record_event(db, run, "login_window", {"state": state, "site": site})
    return {"id": str(run.id), "login": None if state == "closed" else {"state": state, "site": site}}


@router.post("/runs/{run_id}/login")
async def open_login(
    run_id: str, body: LoginIn, user: User = Depends(current_user), db: AsyncSession = Depends(get_db), hub=Depends(get_hub)
):
    """Open the private login window at a website. The agent's window on it, if it had one, is closed first."""
    run = await _login_run(db, user, run_id)
    await _login(db, hub, run, "open", body.url)
    return await _login_state(db, user, run_id, "ready", body.site)


@router.post("/runs/{run_id}/login/done")
async def login_done(
    run_id: str, user: User = Depends(current_user), db: AsyncSession = Depends(get_db), hub=Depends(get_hub)
):
    """The owner is signed in: give the agent the browser, and tell it."""
    run = await _login_run(db, user, run_id)
    now = (await login_windows(db, [run])).get(run.id)
    if now is None or now["state"] != "ready":
        raise HTTPException(409, "there is no open login window")
    await _login(db, hub, run, "share")
    out = await _login_state(db, user, run_id, "shared", now["site"])
    run = await _login_run(db, user, run_id)
    text = login_note(now["site"])
    if is_external(run.config):
        await record_event(db, run, "user_message", {"text": text, "system": True})
    elif (error := await _send(db, hub, run, SendMessage(req_id=_req(), run_id=str(run.id), text=text))) is not None:
        log.warning("run %s: the agent was not told of the login: %s", run.id, error)
    await db.commit()
    return out


@router.post("/runs/{run_id}/login/cancel")
async def login_cancel(
    run_id: str, user: User = Depends(current_user), db: AsyncSession = Depends(get_db), hub=Depends(get_hub)
):
    """The owner gave up. A browser the agent already had is given back to it, else the login window ends."""
    run = await _login_run(db, user, run_id)
    now = (await login_windows(db, [run])).get(run.id) or {"site": ""}
    data = await _login(db, hub, run, "cancel")
    return await _login_state(db, user, run_id, "shared" if data.get("shared") else "closed", now["site"])


@router.post("/runs/{run_id}/hand-back")
async def hand_back(
    run_id: str,
    body: HandBackIn | None = Body(default=None),
    user: User = Depends(current_user),
    db: AsyncSession = Depends(get_db),
    hub=Depends(get_hub),
):
    note = body.note if body is not None else None
    run = await _control_run(db, user, run_id)
    _require(run, Status.user_control)
    error = await hand_back_run(db, hub, run, note)
    if error is not None:
        await _fail_502(db, error)
    return {"id": str(run.id), "status": run.status}


@router.post("/runs/{run_id}/stop")
async def stop_run(
    run_id: str, user: User = Depends(current_user), db: AsyncSession = Depends(get_db), hub=Depends(get_hub)
):
    return await stop_run_as(run_id, user, db, hub, "user")


async def stop_run_as(run_id: str, user: User, db: AsyncSession, hub, reason: str) -> dict:
    """Stop the user's run and record why: "user" for their own Stop, "idle" when an idle team is stopped as a whole
    (worker/reaper.py `stop_idle_teams`)."""
    run = await _control_run(db, user, run_id)
    _require(run, Status.queued, Status.starting, Status.running, Status.user_control, Status.credit_hold, Status.saving)
    if run.status == Status.queued.value:
        await _set_status(db, run, Status.failed, reason)  # no host has it yet
        return {"id": str(run.id), "status": run.status}
    if run.status == Status.starting.value:
        # Nothing to hand over yet: fail it now (the user's next run can start), then stop the host's copy.
        await _set_status(db, run, Status.failed, reason)
        error = await _send(db, hub, run, StopRun(req_id=_req(), run_id=str(run.id), reason=reason))
        await db.commit()
        if error is not None:
            log.warning("run %s: best-effort StopRun of a starting run failed: %s", run.id, error)
        return {"id": str(run.id), "status": run.status}
    await _set_status(db, run, Status.finishing, reason)
    error = await _send(db, hub, run, StopRun(req_id=_req(), run_id=str(run.id), reason=reason))
    await db.commit()
    if error is not None:
        # Left in finishing: the next Hello resends it, else the reaper fails it after 10 minutes.
        log.warning("run %s: StopRun failed: %s", run.id, error)
    return {"id": str(run.id), "status": run.status}


# -- files -------------------------------------------------------------------------------------------


@router.get("/runs/{run_id}/files")
async def list_files(run_id: str, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)):
    run = await _viewable_run(db, user, run_id)
    rows = (
        await db.execute(
            select(RunFile).where(RunFile.run_id == run.id, RunFile.kind.in_(FILE_KINDS)).order_by(RunFile.kind, RunFile.path)
        )
    ).scalars().all()
    out = [
        {"kind": f.kind, "path": f.path, "size_bytes": f.size_bytes, "viewable": viewable_type(f.path) is not None}
        for f in rows
        if f.kind != "preview"
    ]
    outputs = [f for f in out if f["kind"] == "output"]
    attach(outputs, [f.path for f in rows if f.kind == "preview"])  # each output's previews ride on it
    return out


# Output types the page may show in place (`?view=1`), with the type they are served as. Anything else, HTML and
# SVG above all, is always a download, so a run's file can never run script on this site. Text is plain text.
_TEXT = "text/plain; charset=utf-8"
VIEWABLE = {
    "pdf": "application/pdf",
    "png": "image/png",
    "jpg": "image/jpeg",
    "jpeg": "image/jpeg",
    "gif": "image/gif",
    "webp": "image/webp",
    "mp4": "video/mp4",
    "mp3": "audio/mpeg",
    "wav": "audio/wav",
    "ogg": "audio/ogg",
    "flac": "audio/flac",
    "m4a": "audio/mp4",
    **{ext: _TEXT for ext in ("txt", "csv", "md", "json", "log", "m", "srt", "inp", "py", "sh", "yaml", "yml")},
}


def viewable_type(path: str) -> str | None:
    """The type a file is shown as in the page, or None if it may only be downloaded."""
    name = path.rsplit("/", 1)[-1].lower()
    return VIEWABLE.get(name.rsplit(".", 1)[-1]) if "." in name else None


def _disposition(kind: str, path: str, view: bool = False) -> str:
    name = path.rsplit("/", 1)[-1] or "file"
    fallback = "".join(c if c.isascii() and c.isprintable() and c not in '"\\' else "_" for c in name)
    mode = "inline" if kind == "video" or view else "attachment"
    return f"{mode}; filename=\"{fallback}\"; filename*=UTF-8''{quote(name, safe='')}"


@router.post("/runs/{run_id}/files/links")
async def file_link(run_id: str, body: RunFileLinkIn, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)):
    run = await _viewable_run(db, user, run_id)
    if body.kind not in FILE_KINDS or not rel_path_ok(body.path):
        raise HTTPException(404, "file not found")
    row = (
        await db.execute(select(RunFile).where(RunFile.run_id == run.id, RunFile.kind == body.kind, RunFile.path == body.path))
    ).scalar_one_or_none()
    if row is None:
        raise HTTPException(404, "file not found")
    return {"url": signed_url(user.id, f"/runs/{run.id}/files/{body.kind}/{row.path}")}


def parse_range(header: str | None, size: int) -> tuple[int, int] | None:
    """The inclusive (start, end) a Range header asks for, or None to answer in full (no header, another unit,
    or several ranges). An unsatisfiable or malformed single range is a 416."""
    if not header:
        return None
    unit, _, spec = header.partition("=")
    if unit.strip().lower() != "bytes" or "," in spec:
        return None
    bad = HTTPException(416, "range not satisfiable", headers={"Content-Range": f"bytes */{size}"})
    first, dash, last = (x.strip() for x in spec.partition("-"))
    if not dash or not (first or last) or not (first + last).isascii() or not (first + last).isdigit():
        raise bad
    if len(first) > 18 or len(last) > 18:  # no real size has more digits, and int() refuses very long strings
        raise bad
    if not first:
        n = int(last)
        if n == 0 or size == 0:
            raise bad
        return max(size - n, 0), size - 1
    start = int(first)
    end = size - 1 if not last else min(int(last), size - 1)
    if start >= size or end < start:
        raise bad
    return start, end


@router.get("/runs/{run_id}/files/{kind}/{path:path}")
async def download_file(
    request: Request,
    run_id: str,
    kind: str,
    path: str,
    view: bool = False,
    user: User = Depends(file_user),
    db: AsyncSession = Depends(get_db),
):
    run = await _viewable_run(db, user, run_id)
    if kind not in FILE_KINDS or (kind == "preview" and split_preview(path) is None):
        raise HTTPException(404, "file not found")
    # Only paths the host uploaded (and the hub checked) have a row. The key comes from the row.
    row = (
        await db.execute(select(RunFile).where(RunFile.run_id == run.id, RunFile.kind == kind, RunFile.path == path))
    ).scalar_one_or_none()
    await db.commit()  # no connection held while the body streams
    if row is None:
        raise HTTPException(404, "file not found")
    return await file_response(request, str(run.id), kind, row, view=view)


async def file_response(request: Request, run_id: str, kind: str, row: RunFile, view: bool = False) -> StreamingResponse:
    """Stream a stored file, with Range support for the video and previews. The caller has already checked access. `view` shows
    a viewable output in the page instead of downloading it; other types ignore it."""
    rid = run_id
    preview = split_preview(row.path) if kind == "preview" else None
    if kind == "preview" and preview is None:  # only the preview names, each as its fixed type
        raise HTTPException(404, "file not found")
    keys = {
        "video": lambda: video_key(rid), "input": lambda: input_key(rid, row.path), "preview": lambda: preview_key(rid, row.path),
        "live_copy": lambda: live_copy_key(rid, row.path),  # a team's Save now copy (api/team_results.py copy_file)
    }
    key = keys.get(kind, lambda: output_key(rid, row.path))()
    ranged = kind in ("video", "preview")  # a player seeks with Range requests
    rng = parse_range(request.headers.get("range"), row.size_bytes) if ranged else None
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

    shown = viewable_type(row.path) if view and kind == "output" else None
    if kind == "video":
        media_type = "video/mp4"
    elif preview is not None:
        media_type = preview_media_type(preview[1])
    elif shown:
        media_type = shown
    else:
        media_type = mimetypes.guess_type(row.path)[0] or "application/octet-stream"
        # A type a browser could run is sent as plain bytes, so even a direct link can only download it.
        if any(x in media_type for x in ("html", "svg", "xml", "javascript")):
            media_type = "application/octet-stream"
    headers = {"Content-Disposition": _disposition(kind, row.path, bool(shown) or preview is not None), "X-Content-Type-Options": "nosniff"}
    status = 200
    if ranged:
        headers["Accept-Ranges"] = "bytes"
        headers["Content-Length"] = str(row.size_bytes)
        if rng is not None:
            status = 206
            headers["Content-Range"] = f"bytes {rng[0]}-{rng[1]}/{row.size_bytes}"
            headers["Content-Length"] = str(rng[1] - rng[0] + 1)
    return StreamingResponse(body(), status_code=status, media_type=media_type, headers=headers)


@router.delete("/runs/{run_id}/outputs")
async def delete_outputs(run_id: str, user: User = Depends(current_user), db: AsyncSession = Depends(get_db)):
    """Remove the run's stored outputs and their rows, freeing quota. The video stays. A live run is a 409,
    since its host may still upload outputs."""
    run = await _user_run(db, user.id, run_id, lock=True)
    if run.status in {s.value for s in LIVE}:
        raise HTTPException(409, f"run is {run.status}")
    rows = (await db.execute(select(RunFile).where(RunFile.run_id == run.id, RunFile.kind == "output"))).scalars().all()
    # Objects first: if the delete fails the rows stay and the user can retry. Previews go with their outputs.
    await get_storage().delete_prefix(output_key(str(run.id), ""))
    await get_storage().delete_prefix(preview_key(str(run.id), ""))
    await db.execute(delete(RunFile).where(RunFile.run_id == run.id, RunFile.kind.in_(("output", "preview"))))
    await db.commit()
    return {"deleted": len(rows), "freed_bytes": sum(r.size_bytes for r in rows)}


# -- websockets --------------------------------------------------------------------------------------


async def _ws_run(websocket: WebSocket, db: AsyncSession, run_id: str) -> Run | None:
    """The user's own run, or any run for an admin. An admin gets the same live desktop as the owner."""
    user = await websocket_user(websocket, db)
    if user is None:
        # Accept first so the browser sees the 4401 close code instead of a bare handshake rejection.
        await websocket.accept()
        await websocket.close(code=4401)
        websocket.state.closed = True
        return None
    try:
        run = await _viewable_run(db, user, run_id)
    except HTTPException:
        return None
    return run


async def _stored_events(db: AsyncSession, run_id: uuid.UUID) -> list[dict]:
    rows = (await db.execute(select(RunEvent).where(RunEvent.run_id == run_id).order_by(RunEvent.id))).scalars().all()
    return [event_dict(e) for e in rows]


async def _until_disconnect(websocket: WebSocket) -> None:
    while (await websocket.receive())["type"] != "websocket.disconnect":
        pass


@router.websocket("/runs/{run_id}/events")
async def events_ws(websocket: WebSocket, run_id: str, db: AsyncSession = Depends(get_db)) -> None:
    run = await _ws_run(websocket, db, run_id)
    if run is None:
        if not getattr(websocket.state, "closed", False):
            await websocket.close(code=POLICY_VIOLATION)
        return
    # Subscribe before reading the stored events: nothing committed after this point is missed, and
    # whatever is both stored and published is sent once.
    async with broker.subscribe(run.id) as sub:
        stored = await _stored_events(db, run.id)
        await db.commit()  # release the connection for the life of the socket
        await websocket.accept()
        sent = set()
        try:
            for ev in stored:
                await websocket.send_json(ev)
                sent.add(ev["id"])
        except Exception:  # noqa: BLE001  (the browser left during the replay)
            return

        async def pump():
            async for ev in sub:
                if ev["id"] in sent:
                    continue
                await websocket.send_json(ev)

        tasks = [asyncio.create_task(pump()), asyncio.create_task(_until_disconnect(websocket))]
        try:
            await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        finally:
            for t in tasks:
                t.cancel()
            for t in tasks:
                with contextlib.suppress(asyncio.CancelledError, Exception):
                    await t


@router.websocket("/runs/{run_id}/login/live")
async def login_ws(websocket: WebSocket, run_id: str, db: AsyncSession = Depends(get_db), hub=Depends(get_hub)) -> None:
    """The private login window's screen, for the run's owner only (not an admin), and only while they are signing in.
    What passes here is read and kept nowhere."""
    run = await _ws_run(websocket, db, run_id)
    if run is not None:
        user = await websocket_user(websocket, db)
        now = (await login_windows(db, [run])).get(run.id)
        if user is None or run.user_id != user.id or now is None or now["state"] != "ready":
            run = None
    await db.commit()
    if run is None:
        if not getattr(websocket.state, "closed", False):
            await websocket.close(code=POLICY_VIOLATION)
        return
    offered = websocket.scope.get("subprotocols") or []
    await websocket.accept(subprotocol="binary" if "binary" in offered else None)
    try:
        tunnel = await hub.open_tunnel(run, screen="login")
    except HostError as e:
        log.warning("run %s: login window unavailable: %s", run.id, e)
        with contextlib.suppress(Exception):
            await websocket.close(code=INTERNAL_ERROR)
        return
    try:
        await tunnel.pipe(websocket)
    except Exception:  # noqa: BLE001
        log.exception("run %s: login relay", run.id)
    finally:
        await tunnel.close()
        with contextlib.suppress(Exception):
            await websocket.close()


@router.websocket("/runs/{run_id}/live")
async def live_ws(websocket: WebSocket, run_id: str, db: AsyncSession = Depends(get_db), hub=Depends(get_hub)) -> None:
    run = await _ws_run(websocket, db, run_id)
    await db.commit()
    if run is None or run.status not in LIVE_VIEW:
        if not getattr(websocket.state, "closed", False):
            await websocket.close(code=POLICY_VIOLATION)
        return
    offered = websocket.scope.get("subprotocols") or []
    await websocket.accept(subprotocol="binary" if "binary" in offered else None)
    try:
        tunnel = await hub.open_tunnel(run)
    except HostError as e:
        log.warning("run %s: live view unavailable: %s", run.id, e)
        with contextlib.suppress(Exception):
            await websocket.close(code=INTERNAL_ERROR)
        return
    try:
        # A Claude Code run's desktop is shared: the owner's input goes through unchanged and is noted, so Claude Code
        # hears that the owner is using it (api/desktop_activity.py).
        await tunnel.pipe(WatchedBrowser(websocket, str(run.id)) if is_external(run.config) else websocket)
    except Exception:  # noqa: BLE001
        log.exception("run %s: live relay", run.id)
    finally:
        await tunnel.close()
        with contextlib.suppress(Exception):
            await websocket.close()
