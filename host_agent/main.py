"""Host agent: dials out to the control plane, runs one supervisor per run, relays VNC tunnels.

Env: HOST_NAME, HOST_TOKEN, CONTROL_URL (ws:// or wss://), TOTAL_SLOTS, GPU_SLOTS, WSL_GPU (1 = pass
the WSL GPU into GPU runs), SNAPSHOT_DIR (the session snapshot spool, default /spool/snapshots), SCRUTIFAI_RUN_NOEXEC
(0 = a run may run programs saved in /tmp and /home/agent; on by default). It listens on no port.

Every command gets a `Reply` at once. `ok` means the command was accepted for a live run. What happens
next is reported through `RunStatus` and `RunEventMsg`. Commands for one run execute in order.
Messages sent while the control plane is unreachable wait in an outbox and go out after the next Hello.

RunExec (the Claude Code connector) is the one exception: it runs in a task of its own, off this command loop and off
the run's command queue, and its `Reply` (with the result in `data`) goes out through the outbox when it is done.
SaveFiles (Save now) also runs in a task of its own, off the queue, but replies at once; its `files_saved` event says
when the copy is done. SaveFile (one file of Save now) does the same for one file, with a `file_saved` event.

Team saving (core.hostproto.StartRun.keep_home, KeptFiles): a kept team member's home is a volume that outlives its
container. KeptFiles lists or removes those volumes in a task of its own and replies through the outbox, like RunExec.
Every LOST_SECONDS the agent looks whether each kept run's container is still running: one that ended without a stop
is failed as `computer_lost`, so its team shows as stopped and can be started again.

A kept home is a disk volume with no size limit of its own. So a StartRun with keep_home is refused while Docker's
disk, or the PC's own drive when it is mounted at /pc-disk (`docker_disk_free`), has less than SCRUTIFAI_MIN_FREE_GB
free (default 5, 0 = no check; `HostAgent.disk_low`): the Reply's error is
"disk_low <free bytes> <needed bytes>", which the server turns into a plain sentence (api/team_continue.py).
"""

import asyncio
import collections
import contextlib
import functools
import logging
import math
import os
import re
import shutil
import time
from pathlib import Path

import pydantic
from pydantic import BaseModel
from websockets.asyncio.client import connect

import core.slots  # noqa: F401  (registers options)
from core.hostproto import (
    AddFiles,
    HandBack,
    Hello,
    HoldRun,
    KeptFiles,
    LoginWindow,
    OpenTunnel,
    PasswordPause,
    Reply,
    ReleaseRun,
    RunEventMsg,
    RetryModel,
    RunExec,
    RunStatus,
    SaveFile,
    SaveFiles,
    SaveKept,
    SendMessage,
    StartRun,
    StopRun,
    TakeControl,
    parse,
)
from core.registry import get
from core.settings import settings
from host_agent.cpu_watch import SAMPLE_SECONDS, WINDOW_SECONDS, CpuWatch
from host_agent.docker_runner import DockerRunner, container_name, run_noexec, unframe
from host_agent.snapshots import SnapshotUploader
from host_agent.supervisor import (
    HttpDownloader,
    HttpSnapshotDownloader,
    ExecRefused,
    HttpUploader,
    LOGIN,
    LOGIN_USER,
    RunSupervisor,
    safe_output_path,
    save_kept_files,
)

log = logging.getLogger("host_agent")

VNC_PORT = 5900
BACKOFF_MIN, BACKOFF_MAX = 1.0, 10.0  # reconnect within 10 s of the network coming back (ws-l)
TUNNEL_CHUNK = 64 * 1024
TEAM_STOP_WAIT = 300.0  # s a stopping Lead waits for its workers before it saves the team folder anyway
LOST_SECONDS = 10.0  # how often the kept runs' containers are looked at (team saving)
RUN_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$")
GB = 1024 ** 3
MIN_FREE_GB = 5.0  # SCRUTIFAI_MIN_FREE_GB when it is not set
DISK_LOW = "disk_low"  # the start of a StartRun refusal for a nearly full disk
PC_DISK = "/pc-disk"  # one empty folder of the PC itself, mounted read-only (deploy/open/docker-compose.yml)


def docker_disk_free(pc: str = PC_DISK) -> int:
    """Bytes free for Docker's files: the smaller of two readings (statvfs). "/": this program runs in a container,
    so its root folder is on the disk that holds Docker's images, containers and volumes. `pc`, when that folder is
    there: the PC's own drive. Docker Desktop keeps Docker's disk in a file on that drive, and the disk can say it
    has more room than the drive has (seen: 847 GB against 130 GB). A `pc` that cannot be read is left out."""
    free = shutil.disk_usage("/").free
    if os.path.isdir(pc):
        try:
            free = min(free, shutil.disk_usage(pc).free)
        except OSError as e:
            log.warning("free space of the PC's drive could not be read: %s: %s", type(e).__name__, e)
    return free


def min_free_bytes(env) -> int:
    """SCRUTIFAI_MIN_FREE_GB in bytes: the free space a computer with a kept home needs to start. 0 = no check."""
    raw = (env.get("SCRUTIFAI_MIN_FREE_GB") or "").strip()
    try:
        gb = float(raw) if raw else MIN_FREE_GB
    except ValueError:
        log.warning("SCRUTIFAI_MIN_FREE_GB %r is not a number; using %s", raw, MIN_FREE_GB)
        gb = MIN_FREE_GB
    return int(max(gb, 0) * GB)


def harness_factory(cfg):
    return get("harness", cfg.harness)(cfg)


class Outbox:
    """Messages to the control plane. A message that fails to send goes back to the front."""

    def __init__(self):
        self._items: collections.deque[BaseModel] = collections.deque()
        self._ready = asyncio.Event()

    def put(self, msg: BaseModel) -> None:
        self._items.append(msg)
        self._ready.set()

    def put_front(self, msg: BaseModel) -> None:
        self._items.appendleft(msg)
        self._ready.set()

    async def get(self) -> BaseModel:
        while not self._items:
            self._ready.clear()
            await self._ready.wait()
        return self._items.popleft()


class _Run:
    def __init__(self, sup: RunSupervisor):
        self.sup = sup
        self.queue: asyncio.Queue = asyncio.Queue()
        self.busy = False  # a command is running: a finishing stop still has to destroy and send its status
        self.worker = asyncio.create_task(self._work())

    async def _work(self) -> None:
        while True:
            fn = await self.queue.get()
            self.busy = True
            try:
                await fn()
            except Exception:  # supervisors handle their own errors; this is a last resort
                log.exception("run %s: command crashed", self.sup.run_id)
            finally:
                self.busy = False

    def idle_and_finished(self) -> bool:
        return self.sup.finished and self.sup.reported and self.queue.empty() and not self.busy


class HostAgent:
    def __init__(
        self,
        host: str,
        token: str,
        control_url: str,
        total_slots: int,
        gpu_slots: int,
        runner,
        harness_factory=harness_factory,
        uploader=None,
        downloader=None,
        snapshots: SnapshotUploader | None = None,
        snapshot_downloader=None,
        min_free_bytes: int = 0,
        disk_free=docker_disk_free,
    ):
        self.min_free_bytes = min_free_bytes  # 0: a start is never refused for the disk
        self.disk_free = disk_free
        self.host = host
        self.token = token
        self.control_url = control_url.rstrip("/")
        self.total_slots = total_slots
        self.gpu_slots = gpu_slots
        self.runner = runner
        self.harness_factory = harness_factory
        self.uploader = uploader or HttpUploader(self.control_url, token)
        self.downloader = downloader or HttpDownloader(self.control_url, token)
        self.snapshots = snapshots  # None: runs take no snapshot
        self.snapshot_downloader = snapshot_downloader or HttpSnapshotDownloader(self.control_url, token)
        self.runs: dict[str, _Run] = {}
        self.outbox = Outbox()
        self._unsent_final: set[str] = set()  # runs whose final RunStatus is in the outbox, not yet sent
        self._tasks: set[asyncio.Task] = set()
        self._cpu_watches: dict[str, CpuWatch] = {}
        self._kept_saving: set[str] = set()  # runs whose kept files are being saved now (SaveKept)

    # -- connection --------------------------------------------------------------------------------

    async def run_forever(self) -> None:
        if self.snapshots is not None:
            task = asyncio.create_task(self.snapshots.run_forever())
            self._tasks.add(task)
            task.add_done_callback(self._tasks.discard)
        task = asyncio.create_task(self._cpu_watch_loop())
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)
        task = asyncio.create_task(self._lost_watch_loop())
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)
        try:
            await asyncio.to_thread(self.runner.remove_orphans, set())
        except Exception:  # noqa: BLE001  (a Docker hiccup must not keep the agent offline)
            log.exception("startup clean-up failed")
        delay = BACKOFF_MIN
        while True:
            try:
                async with connect(f"{self.control_url}/hosts/connect", proxy=None, max_size=None) as ws:
                    delay = BACKOFF_MIN
                    log.info("connected to %s", self.control_url)
                    await self.session(ws)
            except Exception as e:  # noqa: BLE001  (any failure: reconnect)
                log.warning("control plane connection: %s: %s", type(e).__name__, e)
            log.info("reconnecting in %.0f s", delay)
            await asyncio.sleep(delay)
            delay = min(delay * 2, BACKOFF_MAX)

    async def _cpu_watch_loop(self) -> None:
        """Sample every SAMPLE_SECONDS for the CPU flag. An error is logged and the loop goes on."""
        while True:
            await asyncio.sleep(SAMPLE_SECONDS)
            try:
                await self.cpu_watch_once(time.monotonic())
            except asyncio.CancelledError:
                raise
            except Exception:  # noqa: BLE001  (the flag must never disturb the agent)
                log.exception("cpu watch failed")

    async def cpu_watch_once(self, now: float) -> None:
        """One sample for every CPU run that is up (see cpu_watch). Sends one `cpu_flag` event per run, when its
        computer has sat at its CPU cap for 30 minutes with a still screen and no activity.

        The event is sent only when SCRUTIFAI_CPU_FLAG_EVENTS=1: an API older than the cpu_flag handling stores
        an unknown kind as a run event, which its owner sees. The log line is written either way."""
        live = set()
        for run_id, run in list(self.runs.items()):
            sup = run.sup
            if sup.container is None or sup.finished or sup.gpu:
                continue
            live.add(run_id)
            try:
                sample = await asyncio.to_thread(self.runner.cpu_sample, sup.container)
                if sample is None:
                    continue
                cpu_seconds, limit = sample
                watch = self._cpu_watches.setdefault(run_id, CpuWatch())

                def screen(container=sup.container) -> str | None:
                    return self.runner.screen_hash(container)

                # observe is sync and calls `screen` only at cap, so run it in a thread, away from the loop
                flagged = await asyncio.to_thread(watch.observe, now, cpu_seconds, limit, sup.last_activity, screen)
            except Exception:  # noqa: BLE001  (one run's failed sample must not stop the others)
                log.exception("cpu watch: run %s", run_id)
                continue
            if flagged:
                minutes = int(WINDOW_SECONDS // 60)
                log.warning("run %s: at its CPU cap (%s CPUs) for %d minutes with a still screen and no activity",
                            run_id, limit, minutes)
                if os.environ.get("SCRUTIFAI_CPU_FLAG_EVENTS") == "1":
                    await self.send(RunEventMsg(run_id=run_id, kind="cpu_flag",
                                                payload={"minutes": minutes, "cpus": limit}))
        for run_id in set(self._cpu_watches) - live:
            del self._cpu_watches[run_id]

    async def _lost_watch_loop(self) -> None:
        while True:
            await asyncio.sleep(LOST_SECONDS)
            try:
                await self.lost_watch_once()
            except asyncio.CancelledError:
                raise
            except Exception:  # noqa: BLE001
                log.exception("lost watch failed")

    async def lost_watch_once(self) -> list[str]:
        """Team saving: end every kept run whose container is no longer running (see RunSupervisor.lost). Only kept
        runs: for every other run nothing changes. Returns the runs it ended. Each is queued behind the run's own
        commands, once."""
        lost = []
        for run_id, run in list(self.runs.items()):
            sup = run.sup
            if not getattr(getattr(sup, "msg", None), "keep_home", False) or getattr(sup, "lost_seen", False):
                continue
            if sup.container is None or sup.finished or getattr(sup, "_stop_seen", False):
                continue  # not up yet, over, or a stop is on its way: the stop ends it
            if await asyncio.to_thread(self.runner.is_up, sup.container):
                continue
            sup.lost_seen = True
            run.queue.put_nowait(sup.lost)
            lost.append(run_id)
        return lost

    async def session(self, ws) -> None:
        """One connection: Hello, then send the outbox and handle commands until the socket closes."""
        await ws.send(self.hello().model_dump_json())
        sender = asyncio.create_task(self._send_outbox(ws))
        try:
            async for raw in ws:
                reply = await self.handle(raw)
                if reply is not None:  # None: a RunExec, which replies through the outbox
                    await ws.send(reply.model_dump_json())
        finally:
            sender.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await sender

    async def _send_outbox(self, ws) -> None:
        while True:
            msg = await self.outbox.get()
            try:
                await ws.send(msg.model_dump_json())
            except BaseException:
                self.outbox.put_front(msg)
                raise
            if _is_final(msg):
                self._unsent_final.discard(msg.run_id)

    def hello(self) -> Hello:
        """A run is active from StartRun until its final RunStatus has gone out on a socket. A run whose
        `done` still waits in the outbox is listed, so the control plane does not fail it as missing."""
        self._prune()
        active = [run_id for run_id, r in self.runs.items() if not r.sup.reported]
        active += sorted(self._unsent_final - set(active))
        return Hello(
            host=self.host, token=self.token, total_slots=self.total_slots, gpu_slots=self.gpu_slots, active_runs=active
        )

    async def send(self, msg: BaseModel) -> None:
        if _is_final(msg):
            self._unsent_final.add(msg.run_id)
        self.outbox.put(msg)

    # -- commands ----------------------------------------------------------------------------------

    def _prune(self) -> None:
        for run_id in [k for k, r in self.runs.items() if r.idle_and_finished()]:
            self.runs.pop(run_id).worker.cancel()

    async def handle(self, raw: str | bytes) -> Reply | None:
        try:
            msg = parse(raw)
        except pydantic.ValidationError as e:
            req_id = _req_id(raw)
            log.warning("bad message: %s", e)
            return Reply(req_id=req_id, ok=False, error="bad message")
        req_id = getattr(msg, "req_id", None)
        if req_id is None:
            return Reply(req_id="", ok=False, error=f"unexpected message {msg.type}")
        if isinstance(msg, RunExec):
            task = asyncio.create_task(self._run_exec(msg))
            self._tasks.add(task)
            task.add_done_callback(self._tasks.discard)
            return None
        if isinstance(msg, LoginWindow):
            task = asyncio.create_task(self._login_window(msg))
            self._tasks.add(task)
            task.add_done_callback(self._tasks.discard)
            return None
        if isinstance(msg, KeptFiles):
            task = asyncio.create_task(self._kept_files(msg))
            self._tasks.add(task)
            task.add_done_callback(self._tasks.discard)
            return None
        if isinstance(msg, SaveKept):
            task = asyncio.create_task(self._save_kept(msg))
            self._tasks.add(task)
            task.add_done_callback(self._tasks.discard)
            return None
        try:
            error = await self._dispatch(msg)
        except Exception as e:  # noqa: BLE001
            log.exception("handling %s", msg.type)
            error = f"{type(e).__name__}: {e}"
        return Reply(req_id=req_id, ok=error is None, error=error)

    def _team_workers(self, sup) -> list:
        """The live workers of the team `sup` leads on this host. Nothing for a worker or a run outside a team."""
        team = getattr(sup.msg, "team_id", None)
        if not (team and getattr(sup.msg, "team_lead", False)):
            return []
        return [
            r.sup for r in self.runs.values()
            if r.sup is not sup and getattr(r.sup.msg, "team_id", None) == team and not r.sup.finished
        ]

    async def _stop_after(self, sup, workers: list, reason: str) -> None:
        """Stop `sup` once `workers` have finished (their last writes to the shared folder are in), or after
        TEAM_STOP_WAIT s."""
        deadline = time.monotonic() + TEAM_STOP_WAIT
        while workers and not all(w.finished for w in workers) and time.monotonic() < deadline:
            await asyncio.sleep(0.1)
        await sup.stop(reason)

    def disk_low(self, msg) -> str | None:
        """Why a StartRun with a kept home cannot start: Docker's disk is nearly full ("disk_low <free bytes> <needed
        bytes>"). None when it can, when the home is not kept, when no limit is set, and when the disk cannot be read."""
        if not self.min_free_bytes or not getattr(msg, "keep_home", False):
            return None
        try:
            free = int(self.disk_free())
        except Exception as e:  # noqa: BLE001
            log.warning("free disk space could not be read: %s: %s", type(e).__name__, e)
            return None
        if free >= self.min_free_bytes:
            return None
        log.warning("run %s not started: %.1f GB free for Docker's files, %.1f GB needed", msg.run_id, free / GB,
                    self.min_free_bytes / GB)
        return f"{DISK_LOW} {free} {self.min_free_bytes}"

    async def _dispatch(self, msg) -> str | None:
        self._prune()
        if isinstance(msg, StartRun):
            if not RUN_ID.match(msg.run_id):
                return "bad run id"
            if msg.run_id in self.runs:
                return "run already exists"
            if why := self.disk_low(msg):
                return why
            snapshots = self.snapshots
            sup = RunSupervisor(
                msg.run_id,
                msg,
                self.runner,
                self.harness_factory,
                self.send,
                uploader=self.uploader,
                downloader=self.downloader,
                spool_dir=snapshots.spool_dir if snapshots else None,
                snapshot_sink=snapshots.accept if snapshots else None,
                snapshot_downloader=self.snapshot_downloader,
            )
            run = self.runs[msg.run_id] = _Run(sup)
            run.queue.put_nowait(sup.start)
            return None
        run = self.runs.get(msg.run_id)
        if run is None or run.sup.finished:
            return "unknown run"
        sup = run.sup
        if isinstance(msg, SendMessage):
            run.queue.put_nowait(lambda: sup.send_message(msg.text))
        elif isinstance(msg, AddFiles):
            if any(safe_output_path(p) is None for p in msg.files):
                return "bad file path"
            run.queue.put_nowait(lambda: sup.add_files(msg.files))
        elif isinstance(msg, TakeControl):
            sup.note_takeover()
            run.queue.put_nowait(lambda: sup.take_control(private=msg.private))
        elif isinstance(msg, PasswordPause):
            run.queue.put_nowait(sup.password_pause)
        elif isinstance(msg, HandBack):
            run.queue.put_nowait(lambda: sup.hand_back(msg.note))
        elif isinstance(msg, HoldRun):
            sup.note_hold()
            run.queue.put_nowait(sup.hold)
        elif isinstance(msg, ReleaseRun):
            run.queue.put_nowait(lambda: sup.release(msg.text))
        elif isinstance(msg, StopRun):
            sup.note_stop()
            workers = self._team_workers(sup)
            for w in workers:  # the Lead saves the team folder, so its workers stop first, whatever stopped the Lead
                w.note_stop()
                self.runs[w.run_id].queue.put_nowait(lambda w=w: w.stop(msg.reason))
            run.queue.put_nowait(lambda: self._stop_after(sup, workers, msg.reason))
        elif isinstance(msg, RetryModel):
            sup.retry_model()
        elif isinstance(msg, SaveFiles):
            # Off the queue, like RunExec: a long copy must not hold up messages, takeovers or the stop.
            if sup.saving_files:
                return "already saving this computer's files"
            task = asyncio.create_task(sup.save_files())
            self._tasks.add(task)
            task.add_done_callback(self._tasks.discard)
        elif isinstance(msg, SaveFile):
            # Off the queue too, and apart from SaveFiles: one file, beside any whole copy. A second ask for a file
            # already being copied is answered by that copy's `file_saved`.
            name = sup.live_copy_name(msg.path)
            if name is None:
                return "this file is not among the computer's saved files"
            if not sup.saving_file(name):
                task = asyncio.create_task(sup.save_file(msg.path))
                self._tasks.add(task)
                task.add_done_callback(self._tasks.discard)
        elif isinstance(msg, OpenTunnel):
            return await self._open_tunnel(msg)
        else:
            return f"unexpected message {msg.type}"
        return None

    async def _run_exec(self, msg: RunExec) -> None:
        """Run one RunExec and put its Reply in the outbox. Never raises (except cancellation)."""
        run = self.runs.get(msg.run_id)
        try:
            if run is None or run.sup.finished:
                raise ExecRefused("unknown run")
            data = await run.sup.run_exec(
                msg.kind, command=msg.command, tool=msg.tool, arguments=msg.arguments, timeout_s=msg.timeout_s,
                **({} if msg.stdin is None else {"stdin": msg.stdin}),
            )
            reply = Reply(req_id=msg.req_id, ok=True, data=data)
        except ExecRefused as e:
            reply = Reply(req_id=msg.req_id, ok=False, error=str(e))
        except Exception as e:  # noqa: BLE001
            log.warning("run %s: exec failed: %s: %s", msg.run_id, type(e).__name__, e)
            reply = Reply(req_id=msg.req_id, ok=False, error=f"{type(e).__name__}: {e}")
        self.outbox.put(reply)

    async def _kept_files(self, msg: KeptFiles) -> None:
        """List or remove the volumes kept for teams, and put the Reply in the outbox. Never raises (except
        cancellation). A team with a computer still on this host is never removed."""
        try:
            if msg.action == "remove":
                if not msg.team_id:
                    raise ValueError("no team named")
                if any(getattr(r.sup.msg, "team_id", None) == msg.team_id and not r.sup.finished for r in self.runs.values()):
                    raise ValueError("a computer of this team is still running")
                removed = await asyncio.to_thread(self.runner.remove_kept, msg.team_id)
                reply = Reply(req_id=msg.req_id, ok=True, data={"removed": removed})
            else:
                teams = await asyncio.to_thread(self.runner.kept_volumes, msg.team_id)
                reply = Reply(req_id=msg.req_id, ok=True, data={"teams": teams})
        except Exception as e:  # noqa: BLE001
            log.warning("kept files (%s): %s: %s", msg.action, type(e).__name__, e)
            reply = Reply(req_id=msg.req_id, ok=False, error=str(e) or type(e).__name__)
        self.outbox.put(reply)

    async def _save_kept(self, msg: SaveKept) -> None:
        """Save the files of a kept run whose computer has gone without a clean stop (core.hostproto.SaveKept). Puts
        the Reply in the outbox once the copy can begin ("not kept" when this host keeps no home for the run, refused
        while the run is still on this host), then sends `kept_saved` when it is done. A second ask while one copy
        runs is answered ok and starts nothing. Never raises (except cancellation)."""
        run = self.runs.get(msg.run_id)
        if run is not None and not run.sup.reported:
            self.outbox.put(Reply(req_id=msg.req_id, ok=False, error="this computer is still on its host"))
            return
        if msg.run_id in self._kept_saving:
            self.outbox.put(Reply(req_id=msg.req_id, ok=True))
            return
        self._kept_saving.add(msg.run_id)
        try:
            if not await asyncio.to_thread(self.runner.has_kept_home, msg.run_id):
                self.outbox.put(Reply(req_id=msg.req_id, ok=False, error="not kept"))
                return
            self.outbox.put(Reply(req_id=msg.req_id, ok=True))
            caps = [c for c in (settings.max_output_bytes or None, msg.output_limit_bytes) if c is not None]
            try:
                payload = await asyncio.to_thread(
                    save_kept_files, self.runner, self.uploader, msg.run_id,
                    msg.team_id if msg.team_lead else None, min(caps) if caps else math.inf,
                )
                if not payload["files"] and payload["skipped"]:  # nothing got through: not "saved"
                    payload = {"error": "no file could be saved", "skipped": payload["skipped"]}
            except Exception as e:  # noqa: BLE001  (the server then offers what else it has)
                log.warning("run %s: saving its kept files failed: %s: %s", msg.run_id, type(e).__name__, e)
                payload = {"error": f"{type(e).__name__}: {e}"[:300]}
            await self.send(RunEventMsg(run_id=msg.run_id, kind="kept_saved", payload=payload))
        except Exception as e:  # noqa: BLE001
            log.warning("run %s: kept files: %s: %s", msg.run_id, type(e).__name__, e)
            self.outbox.put(Reply(req_id=msg.req_id, ok=False, error=str(e) or type(e).__name__))
        finally:
            self._kept_saving.discard(msg.run_id)

    async def _login_window(self, msg: LoginWindow) -> None:
        """Do one LoginWindow and put its Reply in the outbox. Never raises (except cancellation)."""
        run = self.runs.get(msg.run_id)
        try:
            if run is None:
                raise ExecRefused("unknown run")
            reply = Reply(req_id=msg.req_id, ok=True, data=await run.sup.login_window(msg.action, msg.url))
        except ExecRefused as e:
            reply = Reply(req_id=msg.req_id, ok=False, error=str(e))
        except Exception as e:  # noqa: BLE001
            log.warning("run %s: login window %s: %s: %s", msg.run_id, msg.action, type(e).__name__, e)
            reply = Reply(req_id=msg.req_id, ok=False, error="the login window did not work")
        self.outbox.put(reply)

    # -- VNC tunnel --------------------------------------------------------------------------------

    async def _open_tunnel(self, msg: OpenTunnel) -> str | None:
        try:
            if msg.screen == "login":  # it has no port: only its own user can reach its socket
                run = self.runs[msg.run_id]
                sock = await asyncio.to_thread(self.runner.exec_socket, run.sup.container, [*LOGIN, "stream"], LOGIN_USER)
                reader, writer = await asyncio.open_connection(sock=sock)
            else:
                reader, writer = await asyncio.wait_for(
                    asyncio.open_connection(container_name(msg.run_id), VNC_PORT), timeout=5
                )
        except Exception as e:  # noqa: BLE001
            return f"vnc unreachable: {type(e).__name__}"
        read = functools.partial(unframe, reader) if msg.screen == "login" else functools.partial(reader.read, TUNNEL_CHUNK)
        task = asyncio.create_task(self._pipe(msg, read, writer))
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)
        return None

    async def _pipe(self, msg: OpenTunnel, read, writer: asyncio.StreamWriter) -> None:
        url = f"{self.control_url}/hosts/tunnel/{msg.tunnel_id}"
        try:
            async with connect(url, additional_headers={"X-Host-Token": self.token}, proxy=None, max_size=None) as ws:

                async def up():
                    while data := await read():
                        await ws.send(data)

                async def down():
                    async for m in ws:
                        writer.write(m if isinstance(m, bytes) else m.encode())
                        await writer.drain()

                tasks = [asyncio.create_task(up()), asyncio.create_task(down())]
                _done, pending = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
                for t in pending:
                    t.cancel()
                for t in tasks:
                    with contextlib.suppress(asyncio.CancelledError, Exception):
                        await t
        except Exception as e:  # noqa: BLE001
            log.warning("tunnel %s for run %s: %s: %s", msg.tunnel_id, msg.run_id, type(e).__name__, e)
        finally:
            writer.close()
            with contextlib.suppress(Exception):
                await writer.wait_closed()


def _is_final(msg: BaseModel) -> bool:
    return isinstance(msg, RunStatus) and msg.status in ("done", "failed")


def _req_id(raw) -> str:
    import json

    try:
        value = json.loads(raw).get("req_id")
        return value if isinstance(value, str) else ""
    except Exception:  # noqa: BLE001
        return ""


# Memory a desktop session needs, and what the host itself keeps (API, worker, database, egress proxy, Docker).
# Measured 2026-11-16: about 1.1 GB a desktop, 5 desktops ran an 8 GB host out of memory
# (New Product/Session Technical Requirements.md).
SESSION_MEMORY = int(1.5 * 2**30)
HOST_OVERHEAD = int(1.5 * 2**30)


def memory_slots(host_memory: int) -> int:
    """Desktops that fit in `host_memory` bytes: (memory - overhead) / per-session memory, at least 1."""
    return max(1, (host_memory - HOST_OVERHEAD) // SESSION_MEMORY)


def capped_slots(total: int, gpu: int, host_memory: int | None) -> tuple[int, int]:
    """TOTAL_SLOTS and GPU_SLOTS, lowered to what the host's memory holds. Unknown memory keeps them."""
    if host_memory is None:
        return total, gpu
    cap = memory_slots(host_memory)
    if total > cap:
        log.warning("TOTAL_SLOTS %d is more than %.1f GB of memory holds; using %d", total, host_memory / 2**30, cap)
        total = cap
    return total, min(gpu, total)


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    env = os.environ
    control_url = env["CONTROL_URL"]
    runner = DockerRunner(wsl_gpu=env.get("WSL_GPU") == "1", noexec=run_noexec(env))
    runner.check_runtime()
    total, gpu = capped_slots(int(env.get("TOTAL_SLOTS", "1")), int(env.get("GPU_SLOTS", "0")), runner.host_memory())
    snapshots = SnapshotUploader(control_url, env["HOST_TOKEN"], Path(env.get("SNAPSHOT_DIR", "/spool/snapshots")))
    agent = HostAgent(
        host=env["HOST_NAME"],
        token=env["HOST_TOKEN"],
        control_url=control_url,
        total_slots=total,
        gpu_slots=gpu,
        runner=runner,
        snapshots=snapshots,
        min_free_bytes=min_free_bytes(env),
    )
    asyncio.run(agent.run_forever())


if __name__ == "__main__":
    main()
