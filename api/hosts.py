"""Host hub: host agents dial in here.

- ws `/hosts/connect`: the host sends `Hello` first, then run status, run events and command replies.
  The control plane sends commands and waits for each `Reply` (`hub.command`).
- ws `/hosts/tunnel/{tunnel_id}`: the host's end of a VNC tunnel asked for with `hub.open_tunnel`.
- `PUT /hosts/runs/{run_id}/files/{kind}/{path}`: output and video uploads, and a live run's Save now copy (kind
  `live_copy`, core.hostproto.SaveFiles and SaveFile), kept apart from its outputs. A `live_copy` row's `created_at` is
  when its file was last stored, so a copy can be told from an older one (api/teams.py download_file).
- `GET /hosts/runs/{run_id}/user-files/{path}`: one of the run's input files (a path in `run.input_files`).
- `PUT /hosts/runs/{run_id}/user-files/{path}`: write a file back into the run owner's files, within their quota.

Uploads and tunnels authenticate with header `X-Host-Token`. The token names the host, and the run must
be assigned to that host.
"""

import asyncio
import contextlib
import hashlib
import hmac
import logging
import time
import uuid
from contextlib import asynccontextmanager
from datetime import datetime, timezone

import pydantic
from fastapi import APIRouter, Depends, HTTPException, Request, WebSocket
from sqlalchemy import exc as sa_exc
from sqlalchemy import func, select, update
from sqlalchemy.ext.asyncio import AsyncSession
from starlette.websockets import WebSocketDisconnect

from api.events import record_event
from core.extensions import emit_computer_ended, emit_computer_flagged
from core.hostproto import Hello, OpenTunnel, Reply, RunEventMsg, RunStatus, StopRun, parse
from core.sessions.lifecycle import LIVE, IllegalTransition, Status, transition
from core.settings import settings
from core.preview import split_preview
from core.storage import get_storage, live_copy_key, output_key, preview_key, video_key
from core.slots.harness.external import is_external
from db.models import Host, Run, RunEvent, RunFile, UserFile
from db.session import get_db

log = logging.getLogger("api.hosts")

FILES_DIR = "/home/agent/files"


def files_in_note(paths) -> str:
    """What Claude Code is told once files the owner added (POST /runs/{id}/files, MCP add_files) are in place."""
    names = [str(p) for p in paths] if isinstance(paths, list) else []
    shown = ", ".join(names[:20]) + (f" and {len(names) - 20} more" if len(names) > 20 else "")
    return f"The files the owner added are now in {FILES_DIR}: {shown or 'see the folder'}."

router = APIRouter(prefix="/hosts")

COMMAND_TIMEOUT = 30.0
TUNNEL_TIMEOUT = 15.0
HELLO_TIMEOUT = 10.0
# A host's status or event that cannot be written because the database is briefly unreachable is tried again for this
# long (ws-l). The host has already let go of it, so a message given up on is lost (a lost `done` leaves the run live).
APPLY_RETRY_SECONDS = 60.0
APPLY_RETRY_MAX_DELAY = 10.0
POLICY_VIOLATION = 1008
UPLOAD_KINDS = ("output", "video", "preview", "live_copy")
VIDEO_PATH = "video.mp4"


class HostError(Exception):
    """Base for every hub failure a caller should handle."""


class HostNotConnected(HostError):
    """The host is not connected, or it disconnected before replying."""


class HostCommandTimeout(HostError):
    """The host did not reply in time."""


class TunnelError(HostError):
    """The host refused the tunnel or did not open it in time."""


class TunnelClosed(Exception):
    pass


# -- auth --------------------------------------------------------------------------------------------


def _eq(a: str, b: str) -> bool:
    return hmac.compare_digest(a.encode(), b.encode())


def token_ok(host: str, token: str) -> bool:
    expected = settings.host_tokens.get(host)
    return bool(expected) and bool(token) and _eq(token, expected)


def host_for_token(token: str | None) -> str | None:
    """The host whose configured token equals `token`. Every entry is compared."""
    if not token:
        return None
    found = None
    for name, expected in settings.host_tokens.items():
        if expected and _eq(token, expected):
            found = name
    return found


def _sessions(app):
    """Fresh DB session per unit of work (honours dependency overrides)."""
    factory = app.dependency_overrides.get(get_db, get_db)

    @asynccontextmanager
    async def ctx():
        agen = factory()
        s = await agen.__anext__()
        try:
            yield s
        finally:
            await agen.aclose()

    return ctx


def _uuid(value) -> uuid.UUID | None:
    try:
        return uuid.UUID(str(value))
    except ValueError:
        return None


async def _locked_run(db: AsyncSession, run_id: uuid.UUID) -> Run | None:
    """Load a run with SELECT ... FOR UPDATE, so the reaper and the API cannot race this transition."""
    return (
        await db.execute(select(Run).where(Run.id == run_id).with_for_update().execution_options(populate_existing=True))
    ).scalar_one_or_none()


async def _finishing_reason(db: AsyncSession, run_id: uuid.UUID) -> str:
    """The reason recorded with the run's move to `finishing` (user, idle, max_duration), else "user"."""
    payloads = (
        await db.execute(
            select(RunEvent.payload)
            .where(RunEvent.run_id == run_id, RunEvent.kind == "status")
            .order_by(RunEvent.id.desc())
            .limit(20)
        )
    ).scalars().all()
    for p in payloads:
        if isinstance(p, dict) and p.get("status") == Status.finishing.value:
            reason = p.get("reason")
            return reason if isinstance(reason, str) and reason else "user"
    return "user"


async def mark_all_offline(db: AsyncSession) -> None:
    """At API startup no host is connected yet, whatever the table says after a crash. Hosts that are up
    re-Hello and flip back to online. Without this a dead host never reaches `host_lost`."""
    await db.execute(update(Host).values(online=False, last_seen=datetime.now(timezone.utc)))
    await db.commit()


# -- tunnel ------------------------------------------------------------------------------------------


class HostTunnel:
    """The host's end of a VNC tunnel. Bytes in both directions. `close()` ends it."""

    def __init__(self, ws: WebSocket):
        self.ws = ws
        self._closed = asyncio.Event()

    async def send_bytes(self, data: bytes) -> None:
        await self.ws.send_bytes(data)

    async def receive_bytes(self) -> bytes:
        m = await self.ws.receive()
        if m["type"] == "websocket.disconnect":
            self._closed.set()
            raise TunnelClosed()
        return m.get("bytes") or (m.get("text") or "").encode()

    async def close(self) -> None:
        self._closed.set()

    async def wait_closed(self) -> None:
        await self._closed.wait()

    async def pipe(self, browser: WebSocket) -> None:
        """Relay between an accepted browser websocket and this tunnel until either side ends."""

        async def up():
            while True:
                m = await browser.receive()
                if m["type"] == "websocket.disconnect":
                    return
                await self.send_bytes(m.get("bytes") or (m.get("text") or "").encode())

        async def down():
            with contextlib.suppress(TunnelClosed):
                while True:
                    await browser.send_bytes(await self.receive_bytes())

        tasks = [asyncio.create_task(up()), asyncio.create_task(down())]
        try:
            await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        finally:
            for t in tasks:
                t.cancel()
            for t in tasks:
                with contextlib.suppress(asyncio.CancelledError, Exception):
                    await t
            await self.close()


class _PendingTunnel:
    def __init__(self, host: str, run_id: str):
        self.host = host
        self.run_id = run_id
        self.future: asyncio.Future[HostTunnel] = asyncio.get_running_loop().create_future()


# -- hub ---------------------------------------------------------------------------------------------


class _Conn:
    def __init__(self, name: str, host_id: uuid.UUID, ws: WebSocket, gen: int):
        self.name = name
        self.gen = gen
        self.host_id = host_id
        self.ws = ws
        self.pending: dict[str, asyncio.Future[Reply]] = {}
        self.send_lock = asyncio.Lock()
        self.inbox: asyncio.Queue[RunStatus | RunEventMsg | None] = asyncio.Queue()

    def fail_pending(self) -> None:
        for fut in self.pending.values():
            if not fut.done():
                fut.set_exception(HostNotConnected(f"host {self.name} disconnected"))


class HostHub:
    def __init__(self):
        self._conns: dict[str, _Conn] = {}
        self._tunnels: dict[str, _PendingTunnel] = {}
        # Bumped for every authenticated Hello. Only the newest connection of a host may mark it offline.
        self._gen: dict[str, int] = {}
        self._tasks: set[asyncio.Task] = set()
        self.command_timeout = COMMAND_TIMEOUT
        self.tunnel_timeout = TUNNEL_TIMEOUT

    def connected(self, host_name: str) -> bool:
        return host_name in self._conns

    def _conn_for_host_id(self, host_id) -> _Conn | None:
        for conn in self._conns.values():
            if conn.host_id == host_id:
                return conn
        return None

    async def command(self, host_name: str, msg: pydantic.BaseModel, timeout: float | None = None) -> Reply:
        """Send a command and return the host's Reply. Raises HostNotConnected or HostCommandTimeout. `timeout`: the
        wait for the reply, `command_timeout` when None (a RunExec waits as long as its own time limit)."""
        conn = self._conns.get(host_name)
        if conn is None:
            raise HostNotConnected(f"host {host_name} is not connected")
        req_id = msg.req_id
        if req_id in conn.pending:
            raise ValueError(f"duplicate req_id {req_id}")
        fut: asyncio.Future[Reply] = asyncio.get_running_loop().create_future()
        conn.pending[req_id] = fut
        try:
            try:
                async with conn.send_lock:
                    await conn.ws.send_text(msg.model_dump_json())
            except Exception as e:  # noqa: BLE001  (any send failure means the socket is gone)
                raise HostNotConnected(f"host {host_name}: send failed: {type(e).__name__}") from e
            try:
                return await asyncio.wait_for(fut, self.command_timeout if timeout is None else timeout)
            except TimeoutError:
                raise HostCommandTimeout(f"host {host_name} did not reply to {msg.type} in time") from None
        finally:
            conn.pending.pop(req_id, None)

    async def open_tunnel(self, run: Run, screen: str = "desktop") -> HostTunnel:
        """Ask the run's host for a VNC tunnel and return its end once the host dials in (15 s). `screen`: the desktop,
        or "login" for the private login window."""
        conn = self._conn_for_host_id(run.host_id)
        if conn is None:
            raise HostNotConnected(f"host of run {run.id} is not connected")
        tunnel_id = uuid.uuid4().hex
        pending = self._tunnels[tunnel_id] = _PendingTunnel(conn.name, str(run.id))
        returned = False
        try:
            reply = await self.command(
                conn.name, OpenTunnel(req_id=uuid.uuid4().hex, run_id=str(run.id), tunnel_id=tunnel_id, screen=screen)
            )
            if not reply.ok:
                raise TunnelError(f"host refused the tunnel: {reply.error}")
            try:
                tunnel = await asyncio.wait_for(pending.future, self.tunnel_timeout)
            except TimeoutError:
                raise TunnelError("host did not open the tunnel in time") from None
            returned = True
            return tunnel
        finally:
            self._tunnels.pop(tunnel_id, None)
            if not returned:
                if not pending.future.done():
                    pending.future.cancel()
                elif not pending.future.cancelled() and pending.future.exception() is None:
                    await pending.future.result().close()

    # -- host connection ---------------------------------------------------------------------------

    async def serve(self, ws: WebSocket) -> None:
        await ws.accept()
        hello = await self._read_hello(ws)
        if hello is None:
            return
        # Claim the name before any await, so an older connection dying from here on cannot mark it offline.
        gen = self._gen[hello.host] = self._gen.get(hello.host, 0) + 1
        sessions = _sessions(ws.app)
        try:
            async with sessions() as db:
                host_id = await self._apply_hello(db, hello)
        except Exception:
            log.exception("host %s: applying hello", hello.host)
            with contextlib.suppress(Exception):
                async with sessions() as db:
                    await self._mark_offline(db, hello.host, gen)
            with contextlib.suppress(Exception):
                await ws.close()
            return
        conn = _Conn(hello.host, host_id, ws, gen)
        old = self._conns.get(hello.host)
        self._conns[hello.host] = conn
        if old is not None:
            log.warning("host %s reconnected; closing the old connection", hello.host)
            with contextlib.suppress(Exception):
                await old.ws.close()
        log.info("host %s connected", hello.host)
        worker = asyncio.create_task(self._work(conn, sessions))
        if hello.active_runs:
            sweep = asyncio.create_task(self._stop_orphans(conn, sessions, hello.active_runs))
            self._tasks.add(sweep)
            sweep.add_done_callback(self._tasks.discard)
        try:
            while True:
                m = await ws.receive()
                if m["type"] == "websocket.disconnect":
                    break
                raw = m.get("text") if m.get("text") is not None else m.get("bytes")
                try:
                    msg = parse(raw or b"")
                except pydantic.ValidationError as e:
                    log.warning("host %s: bad message: %s", hello.host, e.errors()[:1])
                    continue
                if isinstance(msg, Reply):
                    fut = conn.pending.get(msg.req_id)
                    if fut is not None and not fut.done():
                        fut.set_result(msg)
                elif isinstance(msg, (RunStatus, RunEventMsg)):
                    conn.inbox.put_nowait(msg)
                else:
                    log.warning("host %s: unexpected message %s", hello.host, msg.type)
        except WebSocketDisconnect:
            pass
        finally:
            conn.fail_pending()
            conn.inbox.put_nowait(None)
            with contextlib.suppress(Exception):
                await worker
            if self._conns.get(hello.host) is conn:
                del self._conns[hello.host]
            with contextlib.suppress(Exception):
                async with sessions() as db:
                    await self._mark_offline(db, hello.host, gen)
            log.info("host %s disconnected", hello.host)

    async def _read_hello(self, ws: WebSocket) -> Hello | None:
        try:
            m = await asyncio.wait_for(ws.receive(), HELLO_TIMEOUT)
            if m["type"] == "websocket.disconnect":
                return None
            msg = parse(m.get("text") if m.get("text") is not None else (m.get("bytes") or b""))
        except (TimeoutError, pydantic.ValidationError) as e:
            log.warning("host connection: no valid hello: %s", type(e).__name__)
            msg = None
        if not isinstance(msg, Hello) or not token_ok(msg.host, msg.token):
            if isinstance(msg, Hello):
                log.warning("host %s: bad token", msg.host)
            with contextlib.suppress(Exception):
                await ws.close(code=POLICY_VIOLATION)
            return None
        return msg

    async def _apply_hello(self, db: AsyncSession, hello: Hello) -> uuid.UUID:
        """Upsert the host online, then fail every LIVE run assigned to it that it no longer has."""
        now = datetime.now(timezone.utc)
        host = (
            await db.execute(select(Host).where(Host.name == hello.host).with_for_update())
        ).scalar_one_or_none()
        if host is None:
            host = Host(name=hello.host)
            db.add(host)
        host.token_hash = hashlib.sha256(hello.token.encode()).hexdigest()
        host.total_slots = hello.total_slots
        host.gpu_slots = hello.gpu_slots
        host.online = True
        host.last_seen = now
        await db.commit()
        host_id = host.id

        active = {u for u in (_uuid(r) for r in hello.active_runs) if u is not None}
        candidates = (
            await db.execute(
                select(Run.id).where(Run.host_id == host_id, Run.status.in_([s.value for s in LIVE]))
            )
        ).scalars().all()
        await db.commit()
        for run_id in candidates:
            if run_id in active:
                continue
            run = await _locked_run(db, run_id)
            if run is None or run.host_id != host_id or Status(run.status) not in LIVE:
                await db.rollback()
                continue
            first_end = run.ended_at is None
            transition(run, Status.failed, reason="host_lost")
            if first_end:
                await emit_computer_ended(db, run)  # before record_event: that commits, and the hook's rows go with it
            await record_event(db, run, "status", {"status": Status.failed.value, "reason": "host_lost"})
            log.warning("run %s failed: host %s no longer has it", run_id, hello.host)
        return host_id

    async def _stop_orphans(self, conn: _Conn, sessions, active_runs: list[str]) -> None:
        """StopRun("orphan") for every run the host reports that is unknown, ended, or another host's, and
        StopRun again (with the stop's own reason) for each of its runs still in `finishing`: a stop sent
        while the host was away never arrived. Runs off the reader, so the replies it waits for still arrive."""
        try:
            ids = {r: _uuid(r) for r in active_runs}
            async with sessions() as db:
                rows = (
                    await db.execute(
                        select(Run.id, Run.status, Run.host_id).where(Run.id.in_([u for u in ids.values() if u]))
                    )
                ).all()
                known = {row.id: row for row in rows}
                live = {s.value for s in LIVE}
                stops: list[tuple[str, str]] = []
                for r, u in ids.items():
                    row = known.get(u) if u is not None else None
                    if row is None or row.status not in live or row.host_id != conn.host_id:
                        stops.append((r, "orphan"))
                    elif row.status == Status.finishing.value:
                        stops.append((r, await _finishing_reason(db, u)))
        except Exception:  # noqa: BLE001
            log.exception("host %s: orphan check", conn.name)
            return
        for run_id, reason in stops:
            log.warning("host %s: stopping run %s (%s)", conn.name, run_id, reason)
            try:
                reply = await self.command(conn.name, StopRun(req_id=uuid.uuid4().hex, run_id=run_id, reason=reason))
                if not reply.ok:
                    log.warning("host %s: stop of %s refused: %s", conn.name, run_id, reply.error)
            except HostError as e:
                log.warning("host %s: stop of %s: %s", conn.name, run_id, e)
                if isinstance(e, HostNotConnected):
                    return

    async def _mark_offline(self, db: AsyncSession, name: str, gen: int) -> None:
        """Mark the host offline unless a newer Hello claimed it. The check runs under the row lock, and a
        newer Hello bumps the generation before it waits for that lock to write online=true."""
        host = (await db.execute(select(Host).where(Host.name == name).with_for_update())).scalar_one_or_none()
        if host is None or self._gen.get(name) != gen:
            await db.rollback()
            return
        host.online = False
        host.last_seen = datetime.now(timezone.utc)
        await db.commit()

    async def _work(self, conn: _Conn, sessions) -> None:
        """Apply run status and events in arrival order. Replies never wait behind this. A message that fails because
        the database is unreachable is tried again with backoff for APPLY_RETRY_SECONDS, holding back the ones after it
        so the order stays."""
        while (msg := await conn.inbox.get()) is not None:
            deadline = time.monotonic() + APPLY_RETRY_SECONDS
            delay = 0.5
            while True:
                try:
                    async with sessions() as db:
                        await self._apply(db, conn, msg)
                    if isinstance(msg, RunStatus) and msg.status == Status.running.value:
                        # The computer is ready: its team's GitHub repositories are copied onto it in a task of its
                        # own (api/github.py), so nothing here waits for it.
                        from api import github  # imports this module

                        github.set_up_soon(sessions, self, msg.run_id)
                    break
                except Exception as e:  # noqa: BLE001  (one bad message must not stop the rest)
                    if db_unreachable(e) and time.monotonic() + delay < deadline:
                        log.warning(
                            "host %s: database unreachable applying %s for run %s, trying again in %.1f s: %s",
                            conn.name, msg.type, msg.run_id, delay, type(e).__name__,
                        )
                        await asyncio.sleep(delay)
                        delay = min(delay * 2, APPLY_RETRY_MAX_DELAY)
                        continue
                    log.exception("host %s: applying %s for run %s", conn.name, msg.type, msg.run_id)
                    break

    async def _apply(self, db: AsyncSession, conn: _Conn, msg: RunStatus | RunEventMsg) -> None:
        run_id = _uuid(msg.run_id)
        run = await _locked_run(db, run_id) if run_id is not None else None
        if run is None or run.host_id != conn.host_id:
            log.warning("host %s: ignoring %s for run %s it is not assigned", conn.name, msg.type, msg.run_id)
            await db.rollback()
            return
        if isinstance(msg, RunStatus):
            to = Status(msg.status)
            reason = msg.reason
            if to == Status.done:
                # The host's `done` ends the run; the user must rate it before it becomes `done`.
                to = Status.rating_pending
            if to == Status.running and run.status != Status.starting.value:
                # `running` is the host's start report only. A resent copy must not end a takeover.
                log.warning("run %s: ignoring running from host %s in %s", run.id, conn.name, run.status)
                await db.rollback()
                return
            first_end = run.ended_at is None
            try:
                transition(run, to, reason=reason)
            except IllegalTransition as e:
                log.warning("run %s: ignoring status %s from host %s: %s", run.id, msg.status, conn.name, e)
                await db.rollback()
                return
            if first_end and run.ended_at is not None:
                await emit_computer_ended(db, run)  # before record_event: that commits, and the hook's rows go with it
            ended = ("status", {"status": to.value, "reason": reason})
            await record_event(db, run, *ended)
            return
        if msg.kind == "cpu_flag":  # for the admin only: a run event would reach the computer's owner
            if run.cpu_flagged_at is None:
                run.cpu_flagged_at = datetime.now(timezone.utc)
            # An add-on hears it (the hosted one writes its abuse log); the open edition only keeps the time.
            await emit_computer_flagged(
                db, run, "cpu_flag", host=conn.name, minutes=msg.payload.get("minutes"), cpus=msg.payload.get("cpus")
            )
            await db.commit()
            return
        if msg.kind in ("busy", "idle"):
            run.agent_busy = msg.kind == "busy"
            run.last_activity_at = datetime.now(timezone.utc)
            if msg.kind == "busy":  # a new turn: what was finished is being worked on again
                run.agent_finished_at = None
        await record_event(db, run, msg.kind, msg.payload)
        if msg.kind == "files_in" and is_external(run.config):
            # Claude Code's harness on the host sends nothing, so the note that added files are in reaches it as a
            # system line at the top of its next tool result (api/routes/mcp.py take_owner_messages).
            await record_event(db, run, "user_message", {"text": files_in_note(msg.payload.get("paths")), "system": True})


def db_unreachable(e: BaseException) -> bool:
    """True when `e` says the database could not be reached (a lost connection, a restart, a full pool), not that the
    statement was wrong."""
    if isinstance(e, (OSError, ConnectionError, TimeoutError, sa_exc.TimeoutError)):
        return True
    if isinstance(e, sa_exc.DBAPIError):
        return bool(e.connection_invalidated) or isinstance(e, (sa_exc.OperationalError, sa_exc.InterfaceError))
    return False


hub = HostHub()


@router.websocket("/connect")
async def connect_ws(websocket: WebSocket) -> None:
    await hub.serve(websocket)


@router.websocket("/tunnel/{tunnel_id}")
async def tunnel_ws(websocket: WebSocket, tunnel_id: str) -> None:
    name = host_for_token(websocket.headers.get("x-host-token"))
    pending = hub._tunnels.get(tunnel_id)
    if name is None or pending is None or pending.host != name or pending.future.done():
        log.warning("tunnel %s refused (host %s)", tunnel_id, name)
        await websocket.close(code=POLICY_VIOLATION)
        return
    await websocket.accept()
    tunnel = HostTunnel(websocket)
    hub._tunnels.pop(tunnel_id, None)
    pending.future.set_result(tunnel)
    await tunnel.wait_closed()
    with contextlib.suppress(Exception):
        await websocket.close()


# -- uploads -----------------------------------------------------------------------------------------


def _safe_rel(path: str) -> bool:
    if not path or path.startswith("/") or "\\" in path or "\x00" in path:
        return False
    return all(p not in ("", ".", "..") for p in path.split("/"))


async def _host_run(db: AsyncSession, request: Request, run_id: str) -> Run:
    """The run named in the URL, when the X-Host-Token names the host it is assigned to (else 401, 404, 403)."""
    name = host_for_token(request.headers.get("x-host-token"))
    if name is None:
        raise HTTPException(401, "bad host token")
    rid = _uuid(run_id)
    run = await db.get(Run, rid, populate_existing=True) if rid is not None else None
    if run is None:
        raise HTTPException(404, "unknown run")
    host = (await db.execute(select(Host).where(Host.name == name))).scalar_one_or_none()
    if host is None or run.host_id != host.id:
        raise HTTPException(403, "run is not assigned to this host")
    return run


@router.put("/runs/{run_id}/files/{kind}/{path:path}", status_code=201)
async def upload_file(run_id: str, kind: str, path: str, request: Request, db: AsyncSession = Depends(get_db)):
    run = await _host_run(db, request, run_id)
    rid = run.id
    if kind not in UPLOAD_KINDS:
        raise HTTPException(400, f"unknown kind {kind!r}")
    if not _safe_rel(path):
        raise HTTPException(400, "bad path")
    rid_s = str(run.id)
    if kind == "video":
        path = VIDEO_PATH  # the key ignores the path, so the row does too: one video per run
        key = video_key(rid_s)
    elif kind == "preview":
        if split_preview(path) is None:  # only the names the page may show (core/preview.py)
            raise HTTPException(400, "bad preview path")
        key = preview_key(rid_s, path)
    elif kind == "live_copy":
        key = live_copy_key(rid_s, path)
    else:
        key = output_key(rid_s, path)
    await db.commit()  # no connection held while the body streams
    try:
        size = await get_storage().put(key, request.stream())
    except ValueError as e:
        raise HTTPException(400, str(e)) from None
    row = (
        await db.execute(select(RunFile).where(RunFile.run_id == rid, RunFile.kind == kind, RunFile.path == path))
    ).scalar_one_or_none()
    if row is None:
        db.add(RunFile(run_id=rid, kind=kind, path=path, size_bytes=size))
    else:
        row.size_bytes = size
        if kind == "live_copy":
            row.created_at = func.now()
    await db.commit()
    return {"kind": kind, "path": path, "size_bytes": size}


@router.get("/runs/{run_id}/user-files/{path:path}")
async def get_user_file(run_id: str, path: str, request: Request, db: AsyncSession = Depends(get_db)):
    """Stream one of the run's input files. Any path not in `run.input_files`, or no longer stored, is a 404."""
    from api.routes.files import user_file_response  # api.routes imports this module

    run = await _host_run(db, request, run_id)
    user_id = run.user_id
    if user_id is None or path not in (run.input_files or []):
        raise HTTPException(404, "not an input file of this run")
    key = await db.scalar(select(UserFile.object_key).where(UserFile.user_id == user_id, UserFile.path == path))
    await db.commit()  # no connection held while the body streams
    if key is None:
        raise HTTPException(404, "file not found")
    return await user_file_response(key, path)


@router.put("/runs/{run_id}/user-files/{path:path}", status_code=201)
async def put_user_file(run_id: str, path: str, request: Request, db: AsyncSession = Depends(get_db)):
    """Write a file the run made or changed back into its owner's files. Over the remaining quota is a 413."""
    from api.routes.files import store_user_file  # api.routes imports this module

    run = await _host_run(db, request, run_id)
    user_id = run.user_id
    if user_id is None:
        raise HTTPException(404, "run has no owner")
    return await store_user_file(db, user_id, path, request)
