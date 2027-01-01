import asyncio
import gzip
import io
import json
import threading
import time

import httpx
import pytest

import core.slots  # noqa: F401  (registers options)
from core.hostproto import (
    AddFiles,
    HoldRun,
    OpenFile,
    PasswordPause,
    ReleaseRun,
    ResumeInfo,
    RetryModel,
    RunEventMsg,
    RunStatus,
    SendMessage,
    SnapshotManifest,
    StartRun,
    StopRun,
    TakeControl,
)
from core.slots.harness.base import AgentEvent
from host_agent import supervisor as sup_mod
from host_agent.main import HostAgent
from host_agent.snapshots import TAR_OK_CODES, CopyResult, snapshot_cmd
from host_agent.supervisor import RunSupervisor

RUN = "r1"
CONFIG_PATH = "/home/agent/.config/opencode/opencode.json"
FREEZE = ["python3", "/opt/desk/freeze.py"]
BASELINE = ["1:5", "2:6"]
REFUSED = AgentEvent("error", {"name": "APIError", "message": "invalid gateway token"})


class FakeRunner:
    def __init__(self, log: list, outputs=(), video=b"VIDEO", input_jsonl=b""):
        self.log = log
        self.outputs = list(outputs)
        self.previews: list[tuple[str, bytes]] = []  # what the preview script wrote under /tmp/preview/out
        self.preview_code = 0  # what the preview script exits with
        self.preview_raises = False
        self.video = video
        self.input_jsonl = input_jsonl
        self.files: dict[str, bytes] = {}
        self.exec_opts: dict[tuple, tuple[str, str]] = {}  # cmd -> (user, workdir) of the exec
        self.tar_opts: list[tuple[str, str]] = []  # (parent, user) of each iter_tar
        self.user_files: list[tuple[str, bytes, float]] = []  # (path, data, mtime) under /home/agent/files
        # what the files-folder listing reports just after the inputs go in: (path, size, mtime)
        self.listing: list[tuple[str | bytes, int, float]] = []
        self.listing_code = 0  # what the files-folder listing exits with
        self.remux_code = 0  # what the recorder stop (halt and join in /rec) exits with
        self.stream: bytes | None = b"STREAMED"  # what the streamed recording holds. None: ffmpeg fails
        self.stream_result = CopyResult.OK  # what exec_to_file returns for the streamed recording
        self.stream_raises = False
        self.pause_code = 0  # what the recorder pause (a password pause) exits with
        self.destroy_delay = 0.0
        self.window_code = 0  # what the window wait (xdotool) exits with
        self.window_raises = False
        self.frozen = ["200:7", "201:8"]  # what the next `freeze.py takeover` reports
        self.freeze_code = 0  # what `freeze.py takeover` exits with
        self.baseline_code = 0  # what `freeze.py baseline` exits with
        self.freeze_hangs = False  # `freeze.py takeover` blocks until freeze_release is set
        self.freeze_release = threading.Event()
        self.final_hangs = False  # `freeze.py final` blocks until freeze_release is set
        # what `wmctrl -lpx`, /proc/<pid>/cmdline and the /home/agent listing report for the snapshot
        self.windows = b""
        self.cmdlines: dict[str, bytes] = {}
        self.home_files: list[str] = []
        self.snapshot_result = CopyResult.OK  # what exec_to_file returns
        self.snapshot_raises = False
        self.stdin: dict[tuple, bytes] = {}  # cmd -> what exec_stdin wrote to its stdin
        self.stdin_code = 0  # what exec_stdin's command exits with

    def create(self, run_id, profile, locked=False):
        self.locked = locked
        self.log.append(("create", run_id, profile.name))
        return "container"

    def put_files(self, c, files):
        self.files.update(files)
        self.log.append(("put_files", sorted(files)))

    def exec_detached(self, c, cmd):
        self.log.append(("exec_detached", cmd))

    def put_stream(self, c, path, chunks):
        self.log.append(("put_stream", path))
        self.files[path] = b""  # emptied first, then appended per chunk, as DockerRunner does
        for chunk in chunks:
            self.files[path] += chunk

    def exec_wait(self, c, cmd, user="", workdir="/home/agent"):
        self.log.append(("exec_wait", cmd))
        self.exec_opts[tuple(cmd)] = (user, workdir)
        if "/tmp/preview/preview.py" in cmd:
            if self.preview_raises:
                raise RuntimeError("docker exec failed")
            return self.preview_code, b'{"done": [], "failed": [], "skipped": []}\n'
        if cmd[:2] == FREEZE:
            return self._freeze(cmd[2])
        if "xdotool" in cmd[2]:
            if self.window_raises:
                raise RuntimeError("docker exec failed")
            return self.window_code, b""
        if "concat" in cmd[-1]:
            return self.remux_code, b""
        if "kill -INT" in cmd[-1]:
            return self.pause_code, b""
        if len(cmd) == 6 and cmd[:2] == ["sh", "-c"] and cmd[3] == "mv":
            self.files[cmd[5]] = self.files.pop(cmd[4])
            return 0, b""
        if cmd[:2] == ["rm", "-f"]:
            for path in cmd[2:]:
                self.files.pop(path, None)
            return 0, b""
        if "wmctrl -lpx" in cmd[-1]:
            return 0, self.windows
        if "find /home/agent -type f" in cmd[-1]:
            return 0, b"".join(p.encode() + b"\0" for p in self.home_files)
        if "find /home/agent/files" in cmd[-1]:
            if self.listing_code:
                return self.listing_code, b"find: a file vanished"
            out = b""
            for path, size, mtime in self.listing:
                name = path if isinstance(path, bytes) else path.encode("utf-8", "surrogateescape")
                out += name + b"\0" + str(size).encode() + b"\0" + repr(mtime).encode() + b"\0"
            return 0, out
        return 0, b""

    def _freeze(self, mode):
        if mode == "baseline":
            return self.baseline_code, json.dumps(BASELINE).encode() + b"\n"
        if mode == "takeover":
            if self.freeze_hangs:
                self.freeze_release.wait(30)  # a thread that never ends would hold up the test's event loop
            # DockerRunner.exec_wait returns stdout plus stderr, so a library warning can come first.
            return self.freeze_code, b"a warning\n" + json.dumps(self.frozen).encode() + b"\n"
        if mode == "final" and self.final_hangs:
            self.freeze_release.wait(30)
        return 0, b"[]\n"

    def read_file(self, c, path):
        self.log.append(("read_file", path))
        if path.startswith("/proc/"):
            if path not in self.cmdlines:
                raise FileNotFoundError(path)
            return self.cmdlines[path]
        if self.input_jsonl is None:
            raise FileNotFoundError(path)  # what DockerRunner.read_file raises when `cat` fails
        return self.input_jsonl

    def iter_outputs(self, c):
        self.log.append(("iter_outputs",))
        for path, data in self.outputs:
            if isinstance(data, Exception):
                raise data
            yield path, len(data), io.BytesIO(data)

    def list_names(self, c, root):
        self.log.append(("list_names", root))
        return [path for path, _ in self.outputs] if root == "/home/agent/output" else []

    def iter_previews(self, c):
        self.log.append(("iter_previews",))
        for path, data in self.previews:
            yield path, len(data), io.BytesIO(data)

    def iter_files(self, c, root):
        self.log.append(("iter_files", root))
        assert root == "/home/agent/files"
        for path, data, mtime in self.user_files:
            yield path, len(data), mtime, io.BytesIO(data)

    def iter_tar(self, c, parent, names, user=""):
        self.log.append(("iter_tar", parent, tuple(names)))
        self.tar_opts.append((parent, user))
        if self.video is not None:
            yield "screen.mp4", len(self.video), io.BytesIO(self.video)

    def exec_to_file(self, c, cmd, dest, deadline_s, ok_codes=frozenset({0}), user=""):
        if "pipe:1" in cmd[-1]:  # the streamed recording (recorder_stream_cmd)
            self.log.append(("stream_video", cmd, dest, deadline_s, user))
            if self.stream_raises:
                raise RuntimeError("docker exec failed")
            if self.stream is None or self.stream_result != CopyResult.OK:  # DockerRunner deletes what it wrote
                return CopyResult.FAILED if self.stream is None else self.stream_result
            dest.write_bytes(self.stream)
            return CopyResult.OK
        assert user == ""  # the snapshot is copied as the agent
        self.log.append(("exec_to_file", cmd, dest, deadline_s, ok_codes))
        if self.snapshot_raises:
            raise RuntimeError("docker exec failed")
        if self.snapshot_result == CopyResult.OK:
            dest.write_bytes(b"TAR")
        return self.snapshot_result

    def exec_stdin(self, c, cmd, chunks):
        self.log.append(("exec_stdin", cmd))
        self.stdin[tuple(cmd)] = b"".join(chunks)
        return self.stdin_code

    def destroy(self, run_id):
        time.sleep(self.destroy_delay)  # runs in a worker thread, like the Docker SDK
        self.log.append(("destroy", run_id))


class FakeHarness:
    name = "fake"
    version = "0.0.1"

    def __init__(self, log: list, fail_start=False):
        self.log = log
        self.fail_start = fail_start
        self.started = False
        self.sent: list[str] = []
        self.interrupts = 0
        self.interrupt_delay = 0.0
        self.retry_clears = 0
        self.queue: asyncio.Queue = asyncio.Queue()
        self.resume_arg = None  # what start() was given as `resume`
        self.sessions_found = True  # whether the saved sessions are there, so start() with `resume` returns True

    def config_files(self, cfg, gateway_url, token):
        return {CONFIG_PATH: json.dumps({"url": gateway_url, "token": token}).encode()}

    def serve_command(self):
        return ["opencode", "serve", "--port", "4096"]

    async def start(self, base_url, resume=None):
        self.log.append(("harness.start", base_url))
        self.resume_arg = resume
        if self.fail_start:
            raise RuntimeError("opencode not ready")
        self.started = True
        return resume is not None and self.sessions_found

    async def send(self, text):
        self.log.append(("harness.send", text))
        self.sent.append(text)

    async def interrupt(self):
        self.log.append(("harness.interrupt",))
        self.interrupts += 1
        await asyncio.sleep(self.interrupt_delay)

    def clear_retry(self):
        self.retry_clears += 1

    def session_ids(self):
        return {"executor": "ses_exec"}

    async def events(self):
        assert self.started, "events() called before start() succeeded"
        while (ev := await self.queue.get()) is not None:
            yield ev


class Uploads:
    def __init__(self, log: list, fail=False):
        self.log = log
        self.fail = fail
        self.fail_paths: set[str] = set()  # paths whose upload raises, as a 400 from the control plane would
        self.delay = 0.0
        self.kind_delay: dict[str, float] = {}  # extra seconds per upload of one kind
        self.files: dict[tuple[str, str], bytes] = {}

    def __call__(self, run_id, kind, path, fileobj, size):
        time.sleep(self.delay + self.kind_delay.get(kind, 0.0))  # runs in a worker thread, like httpx
        if self.fail or path in self.fail_paths:
            raise RuntimeError("upload refused")
        data = fileobj.read()
        assert len(data) == size
        self.files[(kind, path)] = data
        self.log.append(("upload", kind, path))


class Downloads:
    """The control plane's user files, as GET /hosts/runs/{id}/user-files/{path} would serve them."""

    def __init__(self, log: list, files: dict[str, bytes] | None = None):
        self.log = log
        self.files = files or {}

    def __call__(self, run_id, path):
        self.log.append(("download", run_id, path))
        data = self.files[path]
        yield data[:2]
        yield data[2:]


def _start_msg(files=(), output_limit_bytes=10**12, config=None, snapshot_max_bytes=0, resume=None):
    return StartRun(
        req_id="q1",
        run_id=RUN,
        config=config or {},
        task_text="write hello.txt",
        gateway_url="http://host.docker.internal:8000/gateway/v1",
        gateway_token="sgw_x",
        files=list(files),
        output_limit_bytes=output_limit_bytes,
        snapshot_max_bytes=snapshot_max_bytes,
        resume=resume,
    )


def _make(outputs=(), input_jsonl=b"", fail_start=False, upload_fail=False, video=b"VIDEO", inputs=None,
          output_limit_bytes=10**12, config=None, spool_dir=None, snapshot_sink=None, snapshot_max_bytes=0,
          resume=None, snapshot_downloader=None):
    log: list = []
    sent: list = []

    async def send(msg):
        sent.append(msg)
        log.append(("send", msg))

    runner = FakeRunner(log, outputs=outputs, input_jsonl=input_jsonl, video=video)
    harness = FakeHarness(log, fail_start=fail_start)
    uploads = Uploads(log, fail=upload_fail)
    downloads = Downloads(log, inputs)
    msg = _start_msg(files=list(inputs or {}), output_limit_bytes=output_limit_bytes, config=config,
                     snapshot_max_bytes=snapshot_max_bytes, resume=resume)
    sup = RunSupervisor(RUN, msg, runner, lambda cfg: harness, send, uploader=uploads, downloader=downloads,
                        spool_dir=spool_dir, snapshot_sink=snapshot_sink,
                        snapshot_downloader=snapshot_downloader(log) if snapshot_downloader else None)
    return sup, runner, harness, uploads, sent, log


async def _until(cond, timeout=2.0):
    deadline = asyncio.get_running_loop().time() + timeout
    while not cond():
        if asyncio.get_running_loop().time() > deadline:
            raise AssertionError("condition not met in time")
        await asyncio.sleep(0.01)


def _names(log):
    return [e[0] for e in log]


def _statuses(sent):
    return [(m.status, m.reason) for m in sent if isinstance(m, RunStatus)]


def _freezes(log, mode):
    """The arguments of every `freeze.py <mode>` command."""
    return [e[1][3:] for e in log if e[0] == "exec_wait" and e[1][:3] == [*FREEZE, mode]]


def _kinds(sent):
    return [m.kind for m in sent if isinstance(m, RunEventMsg)]


@pytest.fixture(autouse=True)
def fast_busy(monkeypatch):
    monkeypatch.setattr(sup_mod, "FIRST_BUSY_WAIT", 0.5)
    monkeypatch.setattr(sup_mod, "BUSY_MARGIN", 0.05)


async def test_start_sequence_reports_running_and_forwards_events():
    sup, runner, harness, _, sent, log = _make()
    await sup.start()

    names = _names(log)
    assert names[:2] == ["create", "put_files"]
    assert log[0] == ("create", RUN, "cpu")
    assert runner.files[CONFIG_PATH] == json.dumps(
        {"url": "http://host.docker.internal:8000/gateway/v1", "token": "sgw_x"}
    ).encode()
    # the files folder exists even without inputs, and it is listed once the inputs are in
    assert log[2][0] == "exec_wait" and "mkdir -p /home/agent/files" in log[2][1][-1]
    assert sup.files_at_start == {}
    # recorder (plain ffmpeg, MKV, in /rec) before the harness server
    rec = log[3]
    assert rec[0] == "exec_wait"
    assert "part-%03d.mkv" in rec[1][-1] and "nohup ffmpeg" in rec[1][-1]
    assert "/tmp/screenrec" not in rec[1][-1] and "ln -sf" not in rec[1][-1]
    serve = log[4]
    assert serve[0] == "exec_detached" and serve[1][-4:] == ["opencode", "serve", "--port", "4096"]
    assert log[5] == ("harness.start", f"http://run-{RUN}:4096")
    assert log[6] == ("send", RunStatus(run_id=RUN, status="running", reason=None))
    assert log[7] == ("exec_wait", [*FREEZE, "baseline"])  # right before the first task
    assert log[8] == ("harness.send", "write hello.txt")

    harness.queue.put_nowait(AgentEvent("busy", {}))
    harness.queue.put_nowait(AgentEvent("text", {"text": "Done"}))
    await _until(lambda: len(sent) >= 3)
    assert sent[1:] == [
        RunEventMsg(run_id=RUN, kind="busy", payload={}),
        RunEventMsg(run_id=RUN, kind="text", payload={"text": "Done"}),
    ]
    await sup.stop("user")


@pytest.mark.parametrize(("code", "reason"), [(2, "image_too_old"), (1, "harness_error")])
async def test_failed_baseline_ends_the_run(code, reason):
    sup, runner, harness, _, sent, log = _make()
    runner.baseline_code = code
    await sup.start()
    assert _statuses(sent) == [("running", None), ("failed", reason)]
    assert harness.sent == []  # the task never reaches the agent
    assert ("destroy", RUN) in log


async def test_take_control_waits_for_first_busy():
    sup, runner, harness, _, sent, log = _make()
    await sup.start()
    task = asyncio.create_task(sup.take_control())
    await asyncio.sleep(0.2)
    assert harness.interrupts == 0  # opencode 1.19.5 breaks if aborted before its first turn starts
    harness.queue.put_nowait(AgentEvent("busy", {}))
    await asyncio.wait_for(task, 2)
    assert harness.interrupts == 1
    i_busy = next(i for i, e in enumerate(log) if e[0] == "send" and getattr(e[1], "kind", None) == "busy")
    i_int = _names(log).index("harness.interrupt")
    assert i_busy < i_int
    assert ("exec_wait", sup_mod.INPUTLOG_START) in log[i_int + 1 :]
    assert _statuses(sent) == [("running", None)]
    await sup.stop("user")


async def test_take_control_wait_is_bounded():
    sup, _, harness, _, sent, _ = _make()
    await sup.start()
    await asyncio.wait_for(sup.take_control(), 2)  # no busy event ever arrives
    assert harness.interrupts == 1
    assert _statuses(sent) == [("running", None)]
    await sup.stop("user")


async def test_handback_sends_summary():
    events = [
        {"t": 1.0, "type": "click", "x": 10, "y": 20, "button": "left", "window": "Mousepad"},
        "not json",
        {"t": 2.0, "type": "text", "text": "hello", "window": "Mousepad"},
    ]
    jsonl = "\n".join(e if isinstance(e, str) else json.dumps(e) for e in events).encode() + b"\n"
    sup, runner, harness, _, sent, log = _make(input_jsonl=jsonl)
    await sup.start()
    harness.queue.put_nowait(AgentEvent("busy", {}))
    await sup.take_control()
    await sup.hand_back("saved it")

    names = _names(log)
    i_stop = log.index(("exec_wait", sup_mod.INPUTLOG_STOP))
    i_read = log.index(("read_file", "/tmp/input.jsonl"))
    assert i_stop < i_read < len(names) - 1
    summary = harness.sent[-1]
    assert log[-1] == ("harness.send", summary)
    assert summary.startswith("The user took control for ")
    assert '- clicked (10, 20) in "Mousepad"' in summary
    assert '- typed "hello" in "Mousepad"' in summary
    assert "The user's note: saved it" in summary
    assert _statuses(sent) == [("running", None)]
    await sup.stop("user")


async def test_handback_summary_error_fails_run(monkeypatch):
    def boom(*a, **k):
        raise ValueError("bad summary")

    monkeypatch.setattr(sup_mod.takeover, "summarize", boom)
    sup, _, harness, _, sent, log = _make()
    await sup.start()
    harness.queue.put_nowait(AgentEvent("busy", {}))
    await sup.take_control()
    await sup.hand_back(None)
    assert _statuses(sent) == [("running", None), ("failed", "harness_error")]
    assert ("destroy", RUN) in log


async def test_output_cap(monkeypatch):
    monkeypatch.setattr(sup_mod.settings, "max_output_bytes", 10)
    outputs = [
        ("a.txt", b"123456"),
        ("../evil.txt", b"x"),
        ("/etc/passwd", b"x"),
        ("sub/../../x", b"x"),
        ("b.bin", b"0123456789"),
        ("c.txt", b"abc"),
    ]
    sup, _, _, uploads, sent, log = _make(outputs=outputs)
    await sup.start()
    await sup.stop("user")

    assert uploads.files == {("output", "a.txt"): b"123456", ("video", "video.mp4"): b"VIDEO"}
    skipped = [m for m in sent if isinstance(m, RunEventMsg) and m.kind == "system"]
    assert len(skipped) == 1
    assert skipped[0].payload["skipped"] == ["../evil.txt", "/etc/passwd", "sub/../../x", "b.bin", "c.txt"]
    names = _names(log)
    i_rec = next(i for i, e in enumerate(log) if e[0] == "exec_wait" and "kill -INT" in e[1][-1])
    stop_cmd = log[i_rec][1][-1]
    (video,) = next(e for e in log if e[0] == "iter_tar")[2]
    assert video.startswith("video-") and video.endswith(".mp4")
    assert f"rm -f /rec/{video} && ffmpeg" in stop_cmd and "-f concat -safe 0 -i <(find /rec " in stop_cmd
    assert "name 'part-*.mkv'" in stop_cmd
    assert "/rec/screenrec.pid" in stop_cmd and "/tmp/" not in stop_cmd
    assert f"-movflags +faststart /rec/{video} ||" in stop_cmd
    assert "parts.txt" not in stop_cmd  # the list of parts is piped: nothing but the video is written in /rec
    assert "stream_video" not in names  # the joined copy had room in /rec
    assert i_rec < names.index("iter_outputs") < names.index("destroy")
    assert names.index("upload") < names.index("destroy")
    assert log[-1] == ("send", RunStatus(run_id=RUN, status="done", reason="user"))


async def test_start_puts_input_files():
    sup, runner, _, _, sent, log = _make(inputs={"a.txt": b"hello", "docs/b.csv": b"1,2\n"})
    await sup.start()
    assert runner.files["/home/agent/files/a.txt"] == b"hello"
    assert runner.files["/home/agent/files/docs/b.csv"] == b"1,2\n"
    names = _names(log)
    assert ("download", RUN, "a.txt") in log and ("download", RUN, "docs/b.csv") in log
    i_stamp = next(i for i, e in enumerate(log) if e[0] == "exec_wait" and "find /home/agent/files" in e[1][-1])
    # every input is in place before the folder is listed, and all of it before the harness starts
    assert max(i for i, n in enumerate(names) if n == "put_stream") < i_stamp < names.index("exec_detached")
    assert i_stamp < names.index("harness.start")
    assert sup.files_at_start == {}
    assert _statuses(sent) == [("running", None)]
    await sup.stop("user")


async def test_start_input_download_failure_fails_run():
    sup, _, _, _, sent, log = _make(inputs={"a.txt": b"hello"})

    def refused(run_id, path):
        raise RuntimeError("404 file not found")
        yield b""  # a generator, like HttpDownloader

    sup.downloader = refused
    await sup.start()
    assert "harness.start" not in _names(log)
    assert _statuses(sent) == [("failed", "harness_error")]


async def test_changed_and_new_files_synced_back_unchanged_not():
    sup, runner, _, uploads, sent, log = _make(inputs={"a.txt": b"old", "same.txt": b"keep"}, outputs=[("out.txt", b"o")])
    put_at = 1000.5
    runner.listing = [("a.txt", 3, put_at - 10), ("same.txt", 4, put_at - 10)]
    await sup.start()
    runner.user_files = [
        ("a.txt", b"changed", put_at + 5),  # an input the agent edited
        ("same.txt", b"keep", put_at - 10),  # an input left as it was
        ("new/c.txt", b"new", put_at + 7),  # a file the agent made
        ("big.bin", b"x" * 50, put_at + 8),  # refused by the control plane (413)
        ("../evil", b"x", put_at + 9),  # not a storable path
    ]
    uploads.fail_paths = {"big.bin"}
    await sup.stop("user")

    assert uploads.files == {
        ("user_file", "a.txt"): b"changed",
        ("user_file", "new/c.txt"): b"new",
        ("output", "out.txt"): b"o",
        ("video", "video.mp4"): b"VIDEO",
    }
    assert _skipped(sent) == [["big.bin", "../evil"]]
    names = _names(log)
    assert names.index("iter_files") < names.index("iter_outputs")  # user files before outputs
    assert log.index(("upload", "user_file", "new/c.txt")) < log.index(("upload", "output", "out.txt"))
    assert _statuses(sent) == [("running", None), ("done", "user")]


async def _write_back(listing, user_files, inputs=None):
    sup, runner, _, uploads, _, _ = _make(inputs=inputs or {})
    runner.listing = listing
    await sup.start()
    runner.user_files = user_files
    await sup.stop("user")
    return {p for (k, p) in uploads.files if k == "user_file"}


async def test_new_file_with_old_date_written_back():
    # `cp -p` and unpacked archives keep an old mtime
    assert await _write_back([], [("copied.txt", b"x", 5.0)]) == {"copied.txt"}


async def test_input_overwritten_by_older_file_written_back():
    inputs = {"a.txt": b"old"}
    # older date, different size
    assert await _write_back([("a.txt", 3, 1000.0)], [("a.txt", b"older!", 500.0)], inputs) == {"a.txt"}
    # same size, different date
    assert await _write_back([("a.txt", 3, 1000.0)], [("a.txt", b"new", 500.0)], inputs) == {"a.txt"}


async def test_untouched_input_not_written_back():
    got = await _write_back(
        [("a.txt", 3, 1000.0), ("b.txt", 3, 2000.25)],
        [("a.txt", b"old", 1000.0), ("b.txt", b"old", 2000.2505)],  # 0.0005 s apart is the same file
        inputs={"a.txt": b"old", "b.txt": b"old"},
    )
    assert got == set()


async def test_mtime_beyond_tolerance_written_back():
    got = await _write_back([("a.txt", 3, 1000.0)], [("a.txt", b"old", 1000.01)], {"a.txt": b"old"})
    assert got == {"a.txt"}


async def test_inputs_never_in_writes_nothing_back():
    sup, runner, _, uploads, _, _ = _make()
    runner.user_files = [("x.txt", b"x", 5.0)]
    assert sup.files_at_start is None  # start() was never called
    assert sup._sync_user_files(uploads, threading.Event()) == []
    assert uploads.files == {}


async def test_untouched_input_with_newline_in_name_not_written_back():
    name = "we\nird.txt"
    assert await _write_back([(name, 3, 1000.0)], [(name, b"old", 1000.0)]) == set()


def test_parse_file_listing():
    out = b"a b.txt\x003\x001700000000.5\x00d/\xff.bin\x0010\x001.25\x00"
    assert sup_mod.parse_file_listing(out) == {
        "a b.txt": (3, 1700000000.5),
        "d/" + chr(0xDCFF) + ".bin": (10, 1.25),
    }
    assert sup_mod.parse_file_listing(b"") == {}


@pytest.mark.parametrize(
    ("max_output", "limit", "uploaded"), [(100, 10, ["a.txt"]), (10, 100, ["a.txt"]), (100, 100, ["a.txt", "b.txt"])]
)
async def test_output_cap_uses_output_limit(monkeypatch, max_output, limit, uploaded):
    monkeypatch.setattr(sup_mod.settings, "max_output_bytes", max_output)
    sup, _, _, uploads, sent, _ = _make(outputs=[("a.txt", b"x" * 6), ("b.txt", b"y" * 6)], output_limit_bytes=limit)
    await sup.start()
    await sup.stop("user")
    assert sorted(p for (k, p) in uploads.files if k == "output") == uploaded
    assert _skipped(sent) == ([] if len(uploaded) == 2 else [["b.txt"]])


@pytest.mark.parametrize(
    ("max_output", "limit", "uploaded"),
    [
        (0, None, ["a.txt", "b.txt"]),  # the open defaults: no cap on the host, no limit from the API
        (0, 10, ["a.txt"]),  # the API's limit still holds (the hosted service sends the owner's storage left)
        (10, None, ["a.txt"]),  # a cap set on the host still holds
        (0, 0, []),  # 0 from the API is "no storage left", not "no limit"
    ],
)
async def test_no_output_cap_saves_every_file(monkeypatch, max_output, limit, uploaded):
    monkeypatch.setattr(sup_mod.settings, "max_output_bytes", max_output)
    sup, _, _, uploads, sent, _ = _make(outputs=[("a.txt", b"x" * 6), ("b.txt", b"y" * 6)], output_limit_bytes=limit)
    await sup.start()
    await sup.stop("user")
    assert sorted(p for (k, p) in uploads.files if k == "output") == uploaded


async def test_harness_error_fails_run_and_destroys():
    sup, _, harness, _, sent, log = _make()
    await sup.start()
    harness.queue.put_nowait(AgentEvent("error", {"reason": "stream_closed"}))
    await _until(lambda: ("destroy", RUN) in log and len(_statuses(sent)) == 2)
    assert RunEventMsg(run_id=RUN, kind="error", payload={"reason": "stream_closed"}) in sent
    assert _statuses(sent) == [("running", None), ("failed", "harness_error")]
    assert _names(log).index("destroy") < len(log) - 1  # destroy, then the status
    # a later stop does nothing more
    await sup.stop("user")
    assert _statuses(sent) == [("running", None), ("failed", "harness_error")]
    assert log.count(("destroy", RUN)) == 1


async def test_start_failure_fails_run_and_destroys():
    sup, _, harness, _, sent, log = _make(fail_start=True)
    await sup.start()  # harness.start raises; events() must never be called
    assert _statuses(sent) == [("failed", "harness_error")]
    assert ("destroy", RUN) in log
    assert not harness.started


async def test_upload_failure_still_destroys():
    """Every upload refused: each file is listed as skipped, the run is destroyed and still ends done."""
    sup, _, _, _, sent, log = _make(outputs=[("a.txt", b"1")], upload_fail=True)
    await sup.start()
    await sup.stop("user")
    assert ("destroy", RUN) in log
    assert _skipped(sent) == [["a.txt"]]
    assert _statuses(sent) == [("running", None), ("done", "user")]


def _skipped(sent):
    return [m.payload["skipped"] for m in sent if isinstance(m, RunEventMsg) and m.kind == "system"]


async def test_one_rejected_upload_skips_only_that_file():
    sup, _, _, uploads, sent, log = _make(outputs=[("a.txt", b"1"), ("bad.txt", b"2"), ("c.txt", b"3")])
    uploads.fail_paths = {"bad.txt"}
    await sup.start()
    await sup.stop("user")
    assert uploads.files == {("output", "a.txt"): b"1", ("output", "c.txt"): b"3", ("video", "video.mp4"): b"VIDEO"}
    assert _skipped(sent) == [["bad.txt"]]
    assert _statuses(sent) == [("running", None), ("done", "user")]
    assert log[-1] == ("send", RunStatus(run_id=RUN, status="done", reason="user"))


@pytest.mark.parametrize("name", ["a\x01b", "a\\b", "d/../x", "a\nb"])
async def test_names_storage_rejects_are_skipped_before_upload(name):
    """The refusals that are about safety: a control sign, a backslash, `..`. Such a file is still left out."""
    sup, _, _, uploads, sent, log = _make(outputs=[(name, b"x"), ("ok.txt", b"1")])
    await sup.start()
    await sup.stop("user")
    assert uploads.files == {("output", "ok.txt"): b"1", ("video", "video.mp4"): b"VIDEO"}
    assert _skipped(sent) == [[name]]
    assert _renamed(sent) == []
    assert _statuses(sent) == [("running", None), ("done", "user")]


def _renamed(sent):
    return [m.payload["renamed"] for m in sent if isinstance(m, RunEventMsg) and m.kind == "files_renamed"]


@pytest.mark.parametrize("name, saved", [
    ("Screenshot from 2026-12-31 10:22:33.png", "Screenshot from 2026-12-31 10_22_33.png"),
    ("report-10:30.csv", "report-10_30.csv"), ("d/a:b", "d/a_b"), ("CON", "_CON"), ("aux.txt", "_aux.txt"),
    ("d/nul", "d/_nul"), ("COM1.log", "_COM1.log"), ("lpt9", "_lpt9"), ("a.", "a"), ("a ", "a"), ("a<b", "a_b"),
    ("a>b", "a_b"), ('a"b', "a_b"), ("a|b", "a_b"), ("a?b", "a_b"), ("a*b", "a_b"),
])
async def test_a_file_is_never_left_out_for_a_sign_windows_cannot_keep(name, saved):
    """The stop saves it under its cleaned name and tells the server which name that is."""
    sup, _, _, uploads, sent, log = _make(outputs=[(name, b"x"), ("ok.txt", b"1")])
    await sup.start()
    await sup.stop("user")
    assert uploads.files == {("output", saved): b"x", ("output", "ok.txt"): b"1", ("video", "video.mp4"): b"VIDEO"}
    assert _skipped(sent) == []
    assert _renamed(sent) == [{name: saved}]
    assert _statuses(sent) == [("running", None), ("done", "user")]


async def test_two_names_that_become_equal_do_not_write_over_each_other():
    """The file that has the plain name keeps it, wherever it comes in the list: a cleaned name that is taken gets a
    number before its ending."""
    sup, runner, _, uploads, sent, log = _make(outputs=[("a:b.txt", b"colon"), ("a?b.txt", b"mark"), ("a_b.txt", b"plain")])
    await sup.start()
    await sup.stop("user")
    assert uploads.files == {
        ("output", "a_b.txt"): b"plain", ("output", "a_b (2).txt"): b"colon", ("output", "a_b (3).txt"): b"mark",
        ("video", "video.mp4"): b"VIDEO",
    }
    assert _renamed(sent) == [{"a:b.txt": "a_b (2).txt", "a?b.txt": "a_b (3).txt"}]
    assert _skipped(sent) == []


async def test_the_names_are_asked_for_before_any_file_is_read_and_plain_names_send_no_event():
    # Never in the middle of a save: a command sent to a computer while a stream of its files is open and not being
    # read can stay without an answer for good (seen on a real install as a stop that never ended).
    for outputs in ([("a.txt", b"1"), ("d/b.txt", b"2")], [("a.txt", b"1"), ("shot 10:22.png", b"2"), ("c.txt", b"3")]):
        sup, runner, _, uploads, sent, log = _make(outputs=outputs)
        await sup.start()
        await sup.stop("user")
        steps = [e[0] for e in log if e[0] in ("list_names", "iter_outputs")]
        assert steps == ["list_names", "iter_outputs"]
        assert _renamed(sent) == ([] if len(outputs) == 2 else [{"shot 10:22.png": "shot 10_22.png"}])


async def test_a_cleaned_name_that_was_not_uploaded_is_not_named():
    sup, _, _, uploads, sent, log = _make(outputs=[("a:b.txt", b"1"), ("ok.txt", b"2")])
    uploads.fail_paths = {"a_b.txt"}
    await sup.start()
    await sup.stop("user")
    assert _skipped(sent) == [["a:b.txt"]]
    assert _renamed(sent) == []


async def test_video_upload_failure_keeps_outputs_and_ends_done():
    sup, _, _, uploads, sent, _ = _make(outputs=[("a.txt", b"1")])
    uploads.fail_paths = {"video.mp4"}
    await sup.start()
    await sup.stop("user")
    assert uploads.files == {("output", "a.txt"): b"1"}
    assert _statuses(sent) == [("running", None), ("done", "user")]


async def test_failed_run_uploads_outputs_and_video_before_destroy():
    sup, _, harness, uploads, sent, log = _make(outputs=[("a.txt", b"1"), ("bad.txt", b"2")])
    uploads.fail_paths = {"bad.txt"}
    await sup.start()
    harness.queue.put_nowait(AgentEvent("error", {"reason": "stream_closed"}))
    await _until(lambda: len(_statuses(sent)) == 2)
    names = _names(log)
    i_rec = next(i for i, e in enumerate(log) if e[0] == "exec_wait" and "kill -INT" in e[1][-1])
    assert i_rec < names.index("upload") < names.index("destroy")
    assert uploads.files == {("output", "a.txt"): b"1", ("video", "video.mp4"): b"VIDEO"}
    assert _skipped(sent) == [["bad.txt"]]
    assert _statuses(sent) == [("running", None), ("failed", "harness_error")]
    assert log[-1] == ("send", RunStatus(run_id=RUN, status="failed", reason="harness_error"))


async def test_failed_command_uploads_before_destroy(monkeypatch):
    def boom(*a, **k):
        raise ValueError("bad summary")

    monkeypatch.setattr(sup_mod.takeover, "summarize", boom)
    sup, _, harness, uploads, sent, log = _make(outputs=[("a.txt", b"1")])
    await sup.start()
    harness.queue.put_nowait(AgentEvent("busy", {}))
    await sup.take_control()
    await sup.hand_back(None)
    assert uploads.files == {("output", "a.txt"): b"1", ("video", "video.mp4"): b"VIDEO"}
    assert _names(log).index("upload") < _names(log).index("destroy")
    assert _statuses(sent) == [("running", None), ("failed", "harness_error")]


async def test_failed_run_upload_error_still_destroys_and_fails():
    sup, _, harness, _, sent, log = _make(outputs=[("a.txt", b"1"), ("b.txt", OSError("tar stream broke"))])
    await sup.start()
    harness.queue.put_nowait(AgentEvent("error", {"reason": "stream_closed"}))
    await _until(lambda: len(_statuses(sent)) == 2)
    assert ("destroy", RUN) in log
    assert _statuses(sent) == [("running", None), ("failed", "harness_error")]


async def test_failed_run_upload_is_time_limited(monkeypatch):
    monkeypatch.setattr(sup_mod, "FAIL_UPLOAD_SECONDS", 0.3)
    sup, _, harness, uploads, sent, log = _make(outputs=[("a.txt", b"1"), ("b.txt", b"2")])
    uploads.delay = 2.0
    await sup.start()
    t0 = time.monotonic()
    harness.queue.put_nowait(AgentEvent("error", {"reason": "stream_closed"}))
    await _until(lambda: len(_statuses(sent)) == 2, timeout=1.5)
    assert time.monotonic() - t0 < 1.5
    assert ("destroy", RUN) in log
    assert _statuses(sent) == [("running", None), ("failed", "harness_error")]


async def test_start_failure_uploads_what_exists_then_fails():
    sup, _, harness, uploads, sent, log = _make(fail_start=True, outputs=[("a.txt", b"1")])
    await sup.start()
    assert uploads.files[("output", "a.txt")] == b"1"
    assert _names(log).index("upload") < _names(log).index("destroy")
    assert _statuses(sent) == [("failed", "harness_error")]


async def test_handback_without_input_log_is_no_changes():
    sup, _, harness, _, sent, log = _make(input_jsonl=None)
    await sup.start()
    harness.queue.put_nowait(AgentEvent("busy", {}))
    await sup.take_control()
    await sup.hand_back(None)
    assert ("read_file", "/tmp/input.jsonl") in log
    assert "The user took control and made no changes." in harness.sent[-1]
    assert _statuses(sent) == [("running", None)]
    assert ("destroy", RUN) not in log
    await sup.stop("user")
    assert _statuses(sent) == [("running", None), ("done", "user")]


async def test_failed_remux_uploads_no_video():
    """The agent can write /tmp: without a fresh remux or a fresh stream of the parts there is no trustworthy video,
    so none is uploaded."""
    sup, runner, _, uploads, sent, log = _make(outputs=[("a.txt", b"1")])
    runner.remux_code = 1
    runner.stream = None  # the stream fails too
    await sup.start()
    await sup.stop("user")
    assert uploads.files == {("output", "a.txt"): b"1"}
    assert "iter_tar" not in _names(log)
    assert _statuses(sent) == [("running", None), ("done", "user")]


@pytest.mark.parametrize("code", [sup_mod.REC_NO_ROOM, 1])
async def test_recording_without_room_in_rec_is_streamed(tmp_path, code):
    """The joined copy needs as much room in /rec as the parts. Without it (or when the join fails) the recording is
    streamed out of the computer as the recorder, kept in a file here for its size, uploaded, and the file deleted."""
    sup, runner, _, uploads, sent, log = _make(outputs=[("a.txt", b"1")], spool_dir=tmp_path)
    runner.remux_code = code
    await sup.start()
    await sup.stop("user")
    assert uploads.files == {("output", "a.txt"): b"1", ("video", "video.mp4"): b"STREAMED"}
    assert "iter_tar" not in _names(log)  # nothing was joined in /rec
    [(_, cmd, dest, deadline, user)] = [e for e in log if e[0] == "stream_video"]
    assert cmd == sup_mod.recorder_stream_cmd() and user == "1001:1001"
    assert deadline == sup_mod.REC_STREAM_SECONDS
    assert dest == tmp_path / f"{RUN}.video.part" and list(tmp_path.iterdir()) == []
    names = _names(log)
    assert names.index("iter_outputs") < names.index("stream_video") < names.index("destroy")
    assert _statuses(sent) == [("running", None), ("done", "user")]


def test_recorder_stream_writes_nothing_in_rec():
    """/rec may be full: the stream reads the parts and writes only to stdout."""
    [shell, flag, script] = sup_mod.recorder_stream_cmd()
    assert [shell, flag] == ["bash", "-c"]
    assert ">" not in script.replace("<(", "") and "parts.txt" not in script
    assert "name 'part-*.mkv' -size +8k | sort" in script and script.endswith("-f mp4 pipe:1")
    assert "-c copy -movflags +empty_moov+default_base_moof" in script
    assert f"-frag_size {sup_mod.REC_STREAM_FRAGMENT}" in script


def test_recorder_start_leaves_a_reserve_in_rec():
    """A part ends itself (-fs) before /rec is full, and no part starts without room. Neither makes the start fail."""
    script = sup_mod.RECORDER_START[-1]
    assert f"room=$(($1 * $3 - {sup_mod.REC_RESERVE}))" in script
    assert f'[ "$room" -ge {sup_mod.REC_MIN_PART} ] || exit 0; fs="-fs $room"' in script
    assert '-pix_fmt yuv420p $fs "$f"' in script
    assert sup_mod.REC_RESERVE > 5 * 1024 * 1024  # ffmpeg passes -fs by up to one MKV cluster


def test_recorder_stop_says_when_rec_has_no_room():
    script = sup_mod.recorder_stop_cmd("video-x.mp4")[-1]
    assert f"then exit {sup_mod.REC_NO_ROOM}; fi; rm -f /rec/video-x.mp4 && ffmpeg" in script
    assert script.endswith("|| { c=$?; rm -f /rec/video-x.mp4; exit $c; }")  # a failed join leaves no half file


@pytest.mark.parametrize("how", ["timeout", "raises", "upload"])
async def test_failed_stream_uploads_no_video_and_leaves_no_file(tmp_path, how):
    sup, runner, _, uploads, sent, log = _make(outputs=[("a.txt", b"1")], spool_dir=tmp_path)
    runner.remux_code = sup_mod.REC_NO_ROOM
    if how == "timeout":
        runner.stream_result = CopyResult.TIMEOUT
    elif how == "raises":
        runner.stream_raises = True
    else:
        uploads.fail_paths = {"video.mp4"}
    await sup.start()
    await sup.stop("user")
    assert uploads.files == {("output", "a.txt"): b"1"}
    assert "stream_video" in _names(log) and list(tmp_path.iterdir()) == []
    assert _statuses(sent) == [("running", None), ("done", "user")]


async def test_stream_without_a_spool_uses_the_temporary_folder(tmp_path, monkeypatch):
    monkeypatch.setattr(sup_mod.tempfile, "tempdir", str(tmp_path))
    sup, runner, _, uploads, _, log = _make()
    runner.remux_code = sup_mod.REC_NO_ROOM
    await sup.start()
    await sup.stop("user")
    assert uploads.files[("video", "video.mp4")] == b"STREAMED"
    [dest] = [e[2] for e in log if e[0] == "stream_video"]
    assert dest == tmp_path / f"{RUN}.video.part" and list(tmp_path.iterdir()) == []


async def test_no_stream_starts_once_the_uploads_are_abandoned():
    sup, runner, _, uploads, _, log = _make()
    runner.remux_code = sup_mod.REC_NO_ROOM
    await sup.start()
    abandon = threading.Event()
    abandon.set()
    sup._finish_files(abandon)
    assert "stream_video" not in _names(log) and ("video", "video.mp4") not in uploads.files
    await sup.stop("user")


async def test_take_control_ends_when_run_fails(monkeypatch):
    monkeypatch.setattr(sup_mod, "FIRST_BUSY_WAIT", 10)
    sup, _, harness, _, sent, _ = _make()
    await sup.start()
    task = asyncio.create_task(sup.take_control())
    await asyncio.sleep(0.05)
    harness.queue.put_nowait(AgentEvent("error", {"reason": "stream_closed"}))
    await asyncio.wait_for(task, 1)  # not the full FIRST_BUSY_WAIT
    assert harness.interrupts == 0
    await _until(lambda: _statuses(sent) == [("running", None), ("failed", "harness_error")])


async def test_host_agent_keeps_terminal_status_while_finishing():
    """A command for another run arriving during a stop's destroy must not cancel the finishing worker."""
    log: list = []
    runner = FakeRunner(log)
    runner.destroy_delay = 0.3
    harness = FakeHarness(log)
    agent = HostAgent("h", "tok", "ws://cp", 2, 0, runner, harness_factory=lambda cfg: harness, uploader=Uploads(log))
    sent = agent.outbox._items

    def statuses():
        return [(m.status, m.reason) for m in sent if isinstance(m, RunStatus)]

    assert (await agent.handle(_start_msg().model_dump_json())).ok
    await _until(lambda: statuses() == [("running", None)])
    stop = StopRun(req_id="q2", run_id=RUN, reason="user")
    assert (await agent.handle(stop.model_dump_json())).ok
    await _until(lambda: agent.runs[RUN].sup.finished)  # destroy is now sleeping
    other = await agent.handle(SendMessage(req_id="q3", run_id="other", text="hi").model_dump_json())
    assert not other.ok  # unknown run; this also ran _prune
    assert agent.hello().active_runs == [RUN]  # its final status is not sent yet
    await _until(lambda: statuses() == [("running", None), ("done", "user")])
    assert ("destroy", RUN) in log
    # the finished run is pruned once its worker is idle
    await agent.handle(SendMessage(req_id="q4", run_id="other", text="hi").model_dump_json())
    assert RUN not in agent.runs


class FakeWs:
    """The host agent's end of a control-plane socket. `fail` makes every send raise, like a dropped link."""

    def __init__(self):
        self.sent: list[str] = []
        self.fail = False

    async def send(self, data):
        if self.fail:
            raise ConnectionError("link dropped")
        self.sent.append(data)


async def test_hello_lists_run_until_final_status_is_sent():
    """M2: a run whose done is still in the outbox is not reported missing by the next Hello."""
    log: list = []
    runner = FakeRunner(log)
    harness = FakeHarness(log)
    agent = HostAgent("h", "tok", "ws://cp", 2, 0, runner, harness_factory=lambda cfg: harness, uploader=Uploads(log))
    assert (await agent.handle(_start_msg().model_dump_json())).ok
    await _until(lambda: any(isinstance(m, RunStatus) for m in agent.outbox._items))
    assert agent.hello().active_runs == [RUN]

    ws = FakeWs()
    ws.fail = True  # the link is down while the run ends
    sender = asyncio.create_task(agent._send_outbox(ws))
    assert (await agent.handle(StopRun(req_id="q2", run_id=RUN, reason="user").model_dump_json())).ok
    await _until(lambda: sender.done())
    with pytest.raises(ConnectionError):
        sender.result()
    await _until(lambda: agent.runs[RUN].idle_and_finished())
    final = [m for m in agent.outbox._items if isinstance(m, RunStatus) and m.status == "done"]
    assert len(final) == 1
    assert agent.hello().active_runs == [RUN]  # done is queued, not sent
    assert agent.hello().active_runs == [RUN]  # hello's prune keeps it

    ws.fail = False  # reconnected: the outbox goes out
    sender = asyncio.create_task(agent._send_outbox(ws))
    await _until(lambda: any('"done"' in x for x in ws.sent))
    sender.cancel()
    assert agent.hello().active_runs == []
    assert RUN not in agent.runs


async def test_hello_lists_failing_run_while_it_uploads(monkeypatch):
    """A run failing from its event stream (not the command worker) stays listed until its status is sent."""
    log: list = []
    runner = FakeRunner(log, outputs=[("a.txt", b"1")])
    harness = FakeHarness(log)
    uploads = Uploads(log)
    uploads.delay = 0.3
    agent = HostAgent("h", "tok", "ws://cp", 2, 0, runner, harness_factory=lambda cfg: harness, uploader=uploads)
    assert (await agent.handle(_start_msg().model_dump_json())).ok
    await _until(lambda: any(isinstance(m, RunStatus) for m in agent.outbox._items))
    harness.queue.put_nowait(AgentEvent("error", {"reason": "stream_closed"}))
    await _until(lambda: agent.runs[RUN].sup.finished)
    assert agent.hello().active_runs == [RUN]  # uploading, worker idle, status not queued yet
    await _until(lambda: any(isinstance(m, RunStatus) and m.status == "failed" for m in agent.outbox._items))
    assert agent.hello().active_runs == [RUN]


async def test_preferred_app_opened_and_named_in_task():
    sup, _, harness, _, sent, log = _make(config={"preferred_app": "librecad"})
    await sup.start()

    i_rec = next(i for i, e in enumerate(log) if e[0] == "exec_wait" and "screenrec" in e[1][-1])
    i_app = next(i for i, e in enumerate(log) if e[0] == "exec_detached" and e[1][-1] == "librecad")
    i_start = _names(log).index("harness.start")
    i_wait = next(i for i, e in enumerate(log) if e[0] == "exec_wait" and "xdotool" in e[1][2])
    i_run = log.index(("send", RunStatus(run_id=RUN, status="running", reason=None)))
    assert i_rec < i_app < i_start < i_wait < i_run  # the load time is not billed
    assert log[i_app][1] == ["bash", "-c", 'exec "$@" >/tmp/app.log 2>&1', "app", "librecad"]
    assert log[i_wait][1][-1] == "LibreCAD|^Welcome$"  # the pattern is an argument, not script text
    assert harness.sent == ["The user wants LibreCAD used for this task. It is already open on the desktop.\n\nwrite hello.txt"]
    assert not any(isinstance(m, RunEventMsg) and "launch_failed" in m.payload for m in sent)
    await sup.stop("user")


@pytest.mark.parametrize("how", ["code", "raises"])
async def test_launch_failure_continues_without_open_claim(how):
    sup, runner, harness, _, sent, log = _make(config={"preferred_app": "librecad"})
    runner.window_code = 1
    runner.window_raises = how == "raises"
    await sup.start()

    assert _statuses(sent) == [("running", None)]
    assert RunEventMsg(run_id=RUN, kind="system", payload={"launch_failed": "librecad"}) in sent
    i_run = log.index(("send", RunStatus(run_id=RUN, status="running", reason=None)))
    i_ev = log.index(("send", RunEventMsg(run_id=RUN, kind="system", payload={"launch_failed": "librecad"})))
    assert i_run < i_ev < _names(log).index("harness.send")
    assert harness.sent == ["The user wants LibreCAD used for this task.\n\nwrite hello.txt"]
    await sup.stop("user")


async def test_no_preferred_app_runs_no_app():
    sup, _, harness, _, _, log = _make()
    await sup.start()
    assert [e for e in log if e[0] == "exec_detached" and e[1][-1] != "--port" and "app" in e[1]] == []
    assert not any(e[0] == "exec_wait" and "xdotool" in e[1][2] for e in log)
    assert harness.sent == ["write hello.txt"]
    await sup.stop("user")


async def test_command_line_tool_is_named_not_opened():
    sup, _, harness, _, sent, log = _make(config={"preferred_app": "pandoc"})
    await sup.start()
    assert [e for e in log if e[0] == "exec_detached" and e[1][-1] != "--port" and "app" in e[1]] == []
    assert not any(e[0] == "exec_wait" and "xdotool" in e[1][2] for e in log)
    assert not any(isinstance(m, RunEventMsg) and "launch_failed" in m.payload for m in sent)
    assert harness.sent == [
        "The user wants Pandoc used for this task. It has no window of its own: use it from the terminal or from Python."
        "\n\nwrite hello.txt"
    ]
    await sup.stop("user")


async def test_supervisor_sets_file_writer():
    sup, runner, harness, _, _, log = _make()
    await sup.start()
    threads = []
    put_files = runner.put_files

    def spy(c, files):
        threads.append(threading.current_thread())
        put_files(c, files)

    runner.put_files = spy
    await harness.file_writer({"/home/agent/.executor/transcript.md": b"# log"})
    assert runner.files["/home/agent/.executor/transcript.md"] == b"# log"
    assert threads and threads[0] is not threading.main_thread()  # the blocking call stays off the event loop
    await sup.stop("user")


# -- takeover ----------------------------------------------------------------------------------------


async def _taken(**kwargs):
    """A run whose user has control, as HostAgent gets it there."""
    made = _make(**kwargs)
    sup, _, harness, *_ = made
    await sup.start()
    harness.queue.put_nowait(AgentEvent("busy", {}))
    sup.note_takeover()
    await sup.take_control()
    return made


async def _after_events(harness, sent):
    """Wait until every event queued so far has been handled, by queueing one more and seeing it arrive."""
    marker = AgentEvent("text", {"text": f"marker {len(sent)}"})
    harness.queue.put_nowait(marker)
    await _until(lambda: RunEventMsg(run_id=RUN, kind="text", payload=marker.data) in sent)


async def test_take_control_order():
    sup, _, _, _, _, log = await _taken()
    i_int = _names(log).index("harness.interrupt")
    i_freeze = next(i for i, e in enumerate(log) if e[0] == "exec_wait" and e[1][:3] == [*FREEZE, "takeover"])
    i_log = log.index(("exec_wait", sup_mod.INPUTLOG_START))
    i_ready = log.index(("send", RunEventMsg(run_id=RUN, kind="control_ready", payload={})))
    assert i_int < i_freeze < i_log < i_ready
    [(tokens, seconds)] = _freezes(log, "takeover")
    assert tokens == ",".join(BASELINE)
    assert 1 <= float(seconds) <= sup_mod.PAUSE_SECONDS - 2  # the script ends before the supervisor gives up
    await sup.stop("user")


async def test_hand_back_order():
    sup, runner, harness, _, sent, log = await _taken()
    await sup.hand_back("saved it")
    i_stop = log.index(("exec_wait", sup_mod.INPUTLOG_STOP))
    i_read = log.index(("read_file", "/tmp/input.jsonl"))
    i_rm = log.index(("exec_wait", ["rm", "-f", "/tmp/input.jsonl"]))
    i_thaw = log.index(("exec_wait", [*FREEZE, "thaw", ",".join(runner.frozen)]))
    i_summary = log.index(("harness.send", harness.sent[-1]))
    # the log is read and deleted while the agent is still frozen: it runs as the same user
    assert i_stop < i_read < i_rm < i_thaw < i_summary
    assert harness.sent[-1].startswith("The user took control")
    assert harness.retry_clears == 1
    # the agent is back: an error is a failure again
    harness.queue.put_nowait(REFUSED)
    await _until(lambda: _statuses(sent) == [("running", None), ("failed", "harness_error")])


# -- password pause ----------------------------------------------------------------------------------

INPUTLOG_START = ("exec_wait", sup_mod.INPUTLOG_START)
INPUTLOG_STOP = ("exec_wait", sup_mod.INPUTLOG_STOP)


def test_input_log_commands_do_nothing_in_an_image_without_the_recorder():
    # The open edition's base image has no /opt/desk/inputlog.py: a takeover there must not fail the run.
    for cmd, word in ((sup_mod.INPUTLOG_START, "start"), (sup_mod.INPUTLOG_STOP, "stop")):
        assert cmd[:2] == ["sh", "-c"]
        assert cmd[2] == f"[ ! -e /opt/desk/inputlog.py ] || exec python3 /opt/desk/inputlog.py {word}"


def _recorder_pauses(log):
    return [i for i, e in enumerate(log) if e[0] == "exec_wait" and e[1] == sup_mod.RECORDER_PAUSE]


def _recorder_starts(log):
    return [i for i, e in enumerate(log) if e[0] == "exec_wait" and e[1] == sup_mod.RECORDER_START]


def _event_index(log, kind):
    return log.index(("send", RunEventMsg(run_id=RUN, kind=kind, payload={})))


async def _taken_privately(**kwargs):
    made = _make(**kwargs)
    sup, _, harness, *_ = made
    await sup.start()
    harness.queue.put_nowait(AgentEvent("busy", {}))
    sup.note_takeover()
    await sup.take_control(private=True)
    return made


async def test_private_take_control_stops_recorder_and_logs_nothing():
    sup, runner, _, _, sent, log = await _taken_privately()
    i_freeze = next(i for i, e in enumerate(log) if e[0] == "exec_wait" and e[1][:3] == [*FREEZE, "takeover"])
    [i_pause] = _recorder_pauses(log)
    i_paused = _event_index(log, "recording_paused")
    i_ready = _event_index(log, "control_ready")
    assert i_freeze < i_pause < i_paused < i_ready  # the user types only after the recorder stopped
    assert runner.exec_opts[tuple(sup_mod.RECORDER_PAUSE)] == ("1001:1001", "/rec")
    assert INPUTLOG_START not in log
    [(_, seconds)] = _freezes(log, "takeover")
    assert float(seconds) <= sup_mod.PAUSE_SECONDS - 2 - sup_mod.RECORDER_PAUSE_SECONDS
    assert _statuses(sent) == [("running", None)]
    await sup.stop("user")


async def test_private_hand_back_restarts_recorder_before_thaw():
    sup, runner, harness, _, sent, log = await _taken_privately()
    await sup.hand_back(None)
    [_, i_restart] = _recorder_starts(log)  # the first is the start of the run
    i_thaw = log.index(("exec_wait", [*FREEZE, "thaw", ",".join(runner.frozen)]))
    assert i_restart < i_thaw < log.index(("harness.send", harness.sent[-1]))
    assert runner.exec_opts[tuple(sup_mod.RECORDER_START)] == ("1001:1001", "/rec")
    assert INPUTLOG_STOP not in log and ("read_file", "/tmp/input.jsonl") not in log
    summary = harness.sent[-1]
    assert "entered a password" in summary and "not recorded" in summary
    assert "made no changes" not in summary
    # the next takeover is an ordinary one again
    await sup.take_control()
    assert INPUTLOG_START in log and len(_recorder_pauses(log)) == 1
    await sup.hand_back(None)
    assert "entered a password" not in harness.sent[-1]
    await sup.stop("user")
    assert _statuses(sent) == [("running", None), ("done", "user")]


async def test_password_pause_during_takeover_keeps_earlier_events():
    events = [{"t": 1.0, "type": "click", "x": 10, "y": 20, "button": "left", "window": "Sign in"}]
    jsonl = b"".join(json.dumps(e).encode() + b"\n" for e in events)
    sup, runner, harness, _, sent, log = await _taken(input_jsonl=jsonl)
    await sup.password_pause()
    i_stop = log.index(INPUTLOG_STOP)
    i_rm = log.index(("exec_wait", ["rm", "-f", "/tmp/input.jsonl"]))
    [i_pause] = _recorder_pauses(log)
    assert i_stop < i_rm < i_pause < _event_index(log, "recording_paused")
    # a second press only repeats the event
    await sup.password_pause()
    assert len(_recorder_pauses(log)) == 1
    assert _kinds(sent).count("recording_paused") == 2

    await sup.hand_back(None)
    assert log.count(INPUTLOG_STOP) == 1  # nothing ran after the pause
    summary = harness.sent[-1]
    assert summary.index('- clicked (10, 20) in "Sign in"') < summary.index("entered a password")
    await sup.stop("user")
    assert _statuses(sent) == [("running", None), ("done", "user")]


async def test_password_pause_without_takeover_does_nothing():
    sup, _, _, _, sent, log = _make()
    await sup.start()
    await sup.password_pause()
    assert INPUTLOG_STOP not in log and _recorder_pauses(log) == []
    assert "recording_paused" not in _kinds(sent)
    await sup.stop("user")


@pytest.mark.parametrize("during", [False, True], ids=["at_take_control", "during_takeover"])
async def test_recorder_that_will_not_stop_fails_the_run(during):
    """The user must never be told to type while the recorder still runs."""
    made = _make(outputs=[("a.txt", b"1")])
    sup, runner, harness, uploads, sent, log = made
    runner.pause_code = 1
    await sup.start()
    harness.queue.put_nowait(AgentEvent("busy", {}))
    sup.note_takeover()
    if during:
        await sup.take_control()
        await sup.password_pause()
    else:
        await sup.take_control(private=True)
    assert _statuses(sent) == [("running", None), ("failed", "pause_failed")]
    assert "recording_paused" not in _kinds(sent)
    assert uploads.files[("output", "a.txt")] == b"1"


async def test_stop_during_password_pause_uploads_the_parts():
    sup, runner, _, uploads, sent, log = await _taken_privately()
    await sup.stop("user")
    stop_cmd = next(e[1][-1] for e in log if e[0] == "exec_wait" and "concat" in e[1][-1])
    assert "name 'part-*.mkv'" in stop_cmd  # every part there is, whichever was the last one
    assert uploads.files[("video", "video.mp4")] == b"VIDEO"
    assert _statuses(sent) == [("running", None), ("done", "user")]


async def test_host_agent_routes_password_commands():
    log: list = []
    runner = FakeRunner(log)
    harness = FakeHarness(log)
    agent = HostAgent("h", "tok", "ws://cp", 2, 0, runner, harness_factory=lambda cfg: harness, uploader=Uploads(log))
    sent = agent.outbox._items
    assert (await agent.handle(_start_msg().model_dump_json())).ok
    await _until(lambda: harness.sent)
    harness.queue.put_nowait(AgentEvent("busy", {}))
    take = TakeControl(req_id="q2", run_id=RUN, private=True)
    assert (await agent.handle(take.model_dump_json())).ok
    await _until(lambda: "control_ready" in _kinds(sent))
    assert _recorder_pauses(log) and INPUTLOG_START not in log
    pause = PasswordPause(req_id="q3", run_id=RUN)
    assert (await agent.handle(pause.model_dump_json())).ok
    await _until(lambda: _kinds(sent).count("recording_paused") == 2)
    assert (await agent.handle(StopRun(req_id="q4", run_id=RUN, reason="user").model_dump_json())).ok
    await _until(lambda: len(_statuses(sent)) == 2)


async def test_refused_error_during_takeover_keeps_run():
    sup, _, harness, _, sent, log = await _taken()
    harness.queue.put_nowait(REFUSED)
    await _after_events(harness, sent)
    assert "error" not in _kinds(sent)  # the user sees no error line
    assert _statuses(sent) == [("running", None)]
    assert ("destroy", RUN) not in log
    await sup.stop("user")


async def test_upstream_retry_during_takeover_clears_latch():
    sup, _, harness, _, sent, _ = await _taken()
    harness.queue.put_nowait(AgentEvent("error", {"reason": "upstream_retry", "attempt": 3, "message": "502"}))
    await _after_events(harness, sent)
    assert harness.retry_clears == 1
    assert "error" not in _kinds(sent)
    assert _statuses(sent) == [("running", None)]
    await sup.stop("user")


@pytest.mark.parametrize("reason", ["stream_closed", "pump_failed", "step_failed"])
async def test_stream_closed_during_takeover_fails_run(reason):
    _, _, harness, _, sent, log = await _taken()
    harness.queue.put_nowait(AgentEvent("error", {"reason": reason}))
    await _until(lambda: _statuses(sent) == [("running", None), ("failed", "harness_error")])
    assert RunEventMsg(run_id=RUN, kind="error", payload={"reason": reason}) in sent
    assert ("destroy", RUN) in log


@pytest.mark.parametrize(
    ("pause", "hangs", "code", "froze"),
    [(1.5, True, 0, True), (60.0, False, 1, True), (0.5, False, 0, False)],
    ids=["script_hangs", "script_deadline", "under_one_second_left"],
)
async def test_freeze_timeout_fails_with_pause_failed(monkeypatch, pause, hangs, code, froze):
    monkeypatch.setattr(sup_mod, "PAUSE_SECONDS", pause)
    monkeypatch.setattr(sup_mod, "PAUSE_MARGIN", 0.1)
    sup, runner, harness, uploads, sent, log = _make(outputs=[("a.txt", b"1")])
    runner.freeze_hangs = hangs
    runner.freeze_code = code
    await sup.start()
    harness.queue.put_nowait(AgentEvent("busy", {}))
    sup.note_takeover()
    try:
        await asyncio.wait_for(sup.take_control(), 5)
    finally:
        runner.freeze_release.set()
    assert bool(_freezes(log, "takeover")) == froze
    assert _statuses(sent) == [("running", None), ("failed", "pause_failed")]
    assert uploads.files == {("output", "a.txt"): b"1", ("video", "video.mp4"): b"VIDEO"}
    assert _names(log).index("upload") < _names(log).index("destroy")
    assert "control_ready" not in _kinds(sent)


async def test_take_control_without_a_baseline_freezes_nothing():
    sup, _, harness, _, sent, log = _make()
    await sup.start()
    harness.queue.put_nowait(AgentEvent("busy", {}))
    sup._baseline = None
    sup.note_takeover()
    await sup.take_control()
    assert _freezes(log, "takeover") == []
    assert _statuses(sent) == [("running", None), ("failed", "pause_failed")]
    assert "control_ready" not in _kinds(sent)


async def test_second_takeover_uses_same_baseline_and_new_frozen_list():
    sup, runner, harness, _, sent, log = await _taken()
    await sup.hand_back(None)
    runner.frozen = ["300:9"]
    # A take-control queued right behind a hand-back: its note_takeover ran before the hand-back cleared the flag.
    await sup.take_control()
    harness.queue.put_nowait(REFUSED)
    await _after_events(harness, sent)
    assert _statuses(sent) == [("running", None)]
    await sup.hand_back(None)
    assert len(_freezes(log, "baseline")) == 1
    assert [tokens for tokens, _ in _freezes(log, "takeover")] == [",".join(BASELINE)] * 2
    assert _freezes(log, "thaw") == [["200:7,201:8"], ["300:9"]]
    await sup.stop("user")


@pytest.mark.parametrize("freeze_code", [0, 1], ids=["pause_ends", "pause_fails"])
async def test_end_run_during_pause_is_a_normal_stop(freeze_code):
    log: list = []
    runner = FakeRunner(log, outputs=[("a.txt", b"1")])
    runner.freeze_hangs = True
    runner.freeze_code = freeze_code
    harness = FakeHarness(log)
    uploads = Uploads(log)
    agent = HostAgent("h", "tok", "ws://cp", 2, 0, runner, harness_factory=lambda cfg: harness, uploader=uploads)
    sent = agent.outbox._items
    try:
        assert (await agent.handle(_start_msg().model_dump_json())).ok
        await _until(lambda: harness.sent)
        harness.queue.put_nowait(AgentEvent("busy", {}))
        assert (await agent.handle(TakeControl(req_id="q2", run_id=RUN).model_dump_json())).ok
        await _until(lambda: _freezes(log, "takeover"))  # the pause is under way
        assert (await agent.handle(StopRun(req_id="q3", run_id=RUN, reason="user").model_dump_json())).ok
        harness.queue.put_nowait(REFUSED)  # the agent's model call, refused since the run left `running`
        await _after_events(harness, sent)
        assert _statuses(sent) == [("running", None)]  # the stop waits for the pause
    finally:
        runner.freeze_release.set()
    await _until(lambda: len(_statuses(sent)) == 2)
    assert _statuses(sent) == [("running", None), ("done", "user")]
    assert "error" not in _kinds(sent)
    assert uploads.files[("output", "a.txt")] == b"1"
    assert ("destroy", RUN) in log


# -- stop before saving ------------------------------------------------------------------------------


def _final_freezes(log):
    return [i for i, e in enumerate(log) if e[0] == "exec_wait" and e[1][:3] == [*FREEZE, "final"]]


async def test_stop_order():
    sup, _, _, _, sent, log = _make(outputs=[("a.txt", b"1")])
    await sup.start()
    await sup.stop("user")
    i_int = _names(log).index("harness.interrupt")
    [i_final] = _final_freezes(log)
    i_rec = next(i for i, e in enumerate(log) if e[0] == "exec_wait" and "kill -INT" in e[1][-1])
    assert i_int < i_final < i_rec < _names(log).index("upload")
    [(tokens, seconds)] = _freezes(log, "final")
    assert tokens == ",".join(BASELINE)
    assert float(seconds) == sup_mod.FINAL_FREEZE_SECONDS - 2
    assert _statuses(sent) == [("running", None), ("done", "user")]


async def test_stop_carries_on_when_interrupt_hangs(monkeypatch):
    monkeypatch.setattr(sup_mod, "INTERRUPT_SECONDS", 0.1)
    sup, _, harness, uploads, sent, log = _make(outputs=[("a.txt", b"1")])
    await sup.start()
    harness.interrupt_delay = 30
    await asyncio.wait_for(sup.stop("user"), 5)
    assert _final_freezes(log)
    assert uploads.files[("output", "a.txt")] == b"1"
    assert _statuses(sent) == [("running", None), ("done", "user")]


async def test_stop_carries_on_when_final_freeze_hangs(monkeypatch):
    monkeypatch.setattr(sup_mod, "FINAL_FREEZE_SECONDS", 0.3)
    sup, runner, _, uploads, sent, log = _make(outputs=[("a.txt", b"1")])
    runner.final_hangs = True
    await sup.start()
    try:
        await asyncio.wait_for(sup.stop("user"), 5)
    finally:
        runner.freeze_release.set()
    assert uploads.files[("output", "a.txt")] == b"1"
    assert _statuses(sent) == [("running", None), ("done", "user")]


async def test_failed_run_freezes_before_upload():
    sup, _, harness, _, sent, log = _make(outputs=[("a.txt", b"1")])
    await sup.start()
    harness.queue.put_nowait(AgentEvent("error", {"reason": "stream_closed"}))
    await _until(lambda: len(_statuses(sent)) == 2)
    [i_final] = _final_freezes(log)
    assert i_final < _names(log).index("upload") < _names(log).index("destroy")
    assert _statuses(sent) == [("running", None), ("failed", "harness_error")]


async def test_stop_during_takeover_saves_files():
    sup, _, _, uploads, sent, log = await _taken(outputs=[("a.txt", b"1")])
    await sup.stop("user")
    assert _final_freezes(log)
    assert uploads.files == {("output", "a.txt"): b"1", ("video", "video.mp4"): b"VIDEO"}
    assert _statuses(sent) == [("running", None), ("done", "user")]


async def test_refused_error_after_stop_began_keeps_stop():
    sup, _, harness, uploads, sent, log = _make(outputs=[("a.txt", b"1")])
    await sup.start()
    harness.interrupt_delay = 0.3
    stopping = asyncio.create_task(sup.stop("user"))
    await _until(lambda: harness.interrupts == 1)
    harness.queue.put_nowait(REFUSED)  # arrives while the interrupt is under way
    await stopping
    assert "error" not in _kinds(sent)
    assert uploads.files[("output", "a.txt")] == b"1"
    assert _statuses(sent) == [("running", None), ("done", "user")]


# -- model pause -------------------------------------------------------------------------------------

UPSTREAM = AgentEvent("error", {"reason": "upstream_retry", "attempt": 3, "message": "502"})
EXECUTOR_DOWN = AgentEvent("error", {**UPSTREAM.data, "failed": "executor"})
ORCHESTRATOR_DOWN = AgentEvent("error", {**UPSTREAM.data, "failed": "orchestrator"})
ORCHESTRATOR_TEXT = {"text": "CONTINUE: go on", "agent": "orchestrator"}
RECOVERED = RunEventMsg(run_id=RUN, kind="model_recovered", payload={})
TAKEN_OVER = RunEventMsg(run_id=RUN, kind="model_recovered", payload={"reason": "takeover"})


def _model_times(monkeypatch, pause=30.0, retry=30.0):
    monkeypatch.setattr(sup_mod, "MODEL_PAUSE_SECONDS", pause)
    monkeypatch.setattr(sup_mod, "MODEL_RETRY_SECONDS", retry)


async def _paused(failure=UPSTREAM, **kwargs):
    """A run whose model failed three times in a row, past the start of its pause."""
    made = _make(**kwargs)
    sup, _, harness, _, sent, _ = made
    await sup.start()
    harness.queue.put_nowait(AgentEvent("busy", {}))
    harness.queue.put_nowait(failure)
    await _until(lambda: "model_paused" in _kinds(sent))
    return made


def _retries(harness):
    return harness.sent.count(sup_mod.MODEL_RETRY_TEXT)


async def test_upstream_retry_pauses_and_keeps_desktop(monkeypatch):
    _model_times(monkeypatch)
    sup, _, harness, _, sent, log = await _paused()
    assert harness.interrupts == 1
    assert harness.retry_clears == 1  # or the next attempt 3 would never be reported
    assert RunEventMsg(run_id=RUN, kind="model_paused", payload={}) in sent
    assert "error" not in _kinds(sent)
    assert _statuses(sent) == [("running", None)]
    assert ("destroy", RUN) not in log
    await sup.stop("user")


async def test_retry_goes_through_harness_send(monkeypatch):
    _model_times(monkeypatch, retry=0.05)
    sup, _, harness, _, _, _ = await _paused()
    clears = harness.retry_clears
    await _until(lambda: _retries(harness))
    assert harness.sent[:2] == ["write hello.txt", sup_mod.MODEL_RETRY_TEXT]
    assert harness.retry_clears > clears
    await sup.stop("user")


async def test_failed_retry_interrupts_again(monkeypatch):
    _model_times(monkeypatch)
    sup, _, harness, _, sent, _ = await _paused()
    sup.retry_model()
    await _until(lambda: _retries(harness))
    clears = harness.retry_clears
    harness.queue.put_nowait(UPSTREAM)
    await _until(lambda: harness.interrupts == 2)  # opencode's own retries have no upper bound
    await _until(lambda: harness.retry_clears > clears)
    assert _kinds(sent).count("model_paused") == 1
    assert "error" not in _kinds(sent) and "model_recovered" not in _kinds(sent)
    assert _statuses(sent) == [("running", None)]
    await sup.stop("user")


@pytest.mark.parametrize("event", [("text", {"text": "back"}), ("tool", {"name": "bash", "status": "running"})])
async def test_text_after_retry_recovers(monkeypatch, event):
    _model_times(monkeypatch, pause=0.4, retry=0.1)
    sup, _, harness, _, sent, _ = await _paused()
    await _until(lambda: _retries(harness))
    clears = harness.retry_clears
    harness.queue.put_nowait(AgentEvent(*event))
    await _until(lambda: RECOVERED in sent)
    assert harness.retry_clears > clears
    assert RunEventMsg(run_id=RUN, kind=event[0], payload=event[1]) in sent
    retries = _retries(harness)
    await asyncio.sleep(0.5)  # past the deadline: the timer is gone
    assert _retries(harness) == retries
    assert _kinds(sent).count("model_recovered") == 1
    assert _statuses(sent) == [("running", None)]
    await sup.stop("user")


async def test_partial_text_at_abort_is_not_recovery(monkeypatch):
    _model_times(monkeypatch)
    sup, _, harness, _, sent, _ = await _paused()
    harness.queue.put_nowait(AgentEvent("text", {"text": "half a sent"}))  # the first abort
    await _until(lambda: RunEventMsg(run_id=RUN, kind="text", payload={"text": "half a sent"}) in sent)
    sup.retry_model()
    await _until(lambda: _retries(harness))
    harness.queue.put_nowait(UPSTREAM)
    harness.queue.put_nowait(AgentEvent("text", {"text": "half again"}))  # the abort of the failed retry
    await _until(lambda: RunEventMsg(run_id=RUN, kind="text", payload={"text": "half again"}) in sent)
    await _until(lambda: harness.interrupts == 2)
    assert "model_recovered" not in _kinds(sent)
    await sup.stop("user")


async def test_orchestrator_reply_is_not_recovery_when_the_executor_failed(monkeypatch):
    _model_times(monkeypatch, pause=0.6, retry=0.1)
    sup, _, harness, _, sent, _ = await _paused(failure=EXECUTOR_DOWN)
    await _until(lambda: _retries(harness))
    harness.queue.put_nowait(AgentEvent("text", ORCHESTRATOR_TEXT))
    await _until(lambda: RunEventMsg(run_id=RUN, kind="text", payload=ORCHESTRATOR_TEXT) in sent)
    assert "model_recovered" not in _kinds(sent)
    harness.queue.put_nowait(EXECUTOR_DOWN)  # the orchestrator's instruction failed on the executor's model
    await _until(lambda: harness.interrupts == 2)
    await _until(lambda: len(_statuses(sent)) == 2, timeout=3)
    assert _statuses(sent) == [("running", None), ("failed", "model_unavailable")]
    assert _kinds(sent).count("model_paused") == 1  # the first deadline held
    assert "model_recovered" not in _kinds(sent)


async def test_orchestrator_reply_is_recovery_when_the_orchestrator_failed(monkeypatch):
    _model_times(monkeypatch)
    sup, _, harness, _, sent, _ = await _paused(failure=ORCHESTRATOR_DOWN)
    sup.retry_model()
    await _until(lambda: _retries(harness))
    harness.queue.put_nowait(AgentEvent("text", {"text": "from the executor"}))
    await _until(lambda: RunEventMsg(run_id=RUN, kind="text", payload={"text": "from the executor"}) in sent)
    assert "model_recovered" not in _kinds(sent)
    harness.queue.put_nowait(AgentEvent("text", ORCHESTRATOR_TEXT))
    await _until(lambda: RECOVERED in sent)
    await sup.stop("user")


async def test_finished_turn_during_a_retry_recovers(monkeypatch):
    _model_times(monkeypatch, pause=0.5)
    sup, _, harness, _, sent, _ = await _paused(failure=EXECUTOR_DOWN)
    sup.retry_model()
    await _until(lambda: _retries(harness))
    harness.queue.put_nowait(AgentEvent("busy", {}))
    harness.queue.put_nowait(AgentEvent("text", {**ORCHESTRATOR_TEXT, "text": "DONE: all saved"}))
    harness.queue.put_nowait(AgentEvent("idle", {}))  # nothing is waiting on the executor's model
    await _until(lambda: RECOVERED in sent)
    await _until(lambda: "idle" in _kinds(sent))
    await asyncio.sleep(0.6)  # past the deadline: the timer is gone
    assert _statuses(sent) == [("running", None)]
    await sup.stop("user")


async def test_abort_idle_after_a_failed_retry_is_not_recovery(monkeypatch):
    _model_times(monkeypatch)
    sup, _, harness, _, sent, _ = await _paused(failure=EXECUTOR_DOWN)
    sup.retry_model()
    await _until(lambda: _retries(harness))
    harness.queue.put_nowait(AgentEvent("busy", {}))
    harness.queue.put_nowait(EXECUTOR_DOWN)
    harness.queue.put_nowait(AgentEvent("idle", {}))  # the abort of the failed retry
    await _until(lambda: "idle" in _kinds(sent))
    await _until(lambda: harness.interrupts == 2)
    assert "model_recovered" not in _kinds(sent)
    await sup.stop("user")


@pytest.mark.parametrize("how", ["retry", "user_message"])
async def test_stale_idle_without_busy_is_not_recovery(monkeypatch, how):
    _model_times(monkeypatch)
    sup, _, harness, _, sent, _ = await _paused()  # its `busy` came before the attempt, so it does not count
    if how == "retry":
        sup.retry_model()
        await _until(lambda: _retries(harness))
    else:
        await sup.send_message("try again")
    harness.queue.put_nowait(AgentEvent("idle", {}))
    await _until(lambda: "idle" in _kinds(sent))
    assert "model_recovered" not in _kinds(sent)
    await sup.stop("user")


async def test_user_message_during_a_pause_counts_as_an_attempt(monkeypatch):
    _model_times(monkeypatch)
    sup, _, harness, _, sent, _ = await _paused()
    await sup.send_message("try again")
    assert harness.sent[-1] == "try again"
    harness.queue.put_nowait(AgentEvent("text", {"text": "back"}))
    await _until(lambda: RECOVERED in sent)
    await sup.stop("user")


async def test_no_recovery_ends_with_model_unavailable_and_uploads(monkeypatch):
    _model_times(monkeypatch, pause=1.0, retry=0.2)
    sup, _, harness, uploads, sent, log = await _paused(outputs=[("a.txt", b"1")])
    await _until(lambda: len(_statuses(sent)) == 2, timeout=3)
    assert _statuses(sent) == [("running", None), ("failed", "model_unavailable")]
    assert _retries(harness) == 4  # at 1/5, 2/5, 3/5 and 4/5 of the pause: the full pause is the end
    assert uploads.files == {("output", "a.txt"): b"1", ("video", "video.mp4"): b"VIDEO"}
    [i_final] = _final_freezes(log)
    assert i_final < _names(log).index("upload") < _names(log).index("destroy")
    assert log[-1] == ("send", RunStatus(run_id=RUN, status="failed", reason="model_unavailable"))
    assert sup.reported


async def test_manual_retry_wakes_the_loop(monkeypatch):
    _model_times(monkeypatch)
    log: list = []
    runner = FakeRunner(log)
    harness = FakeHarness(log)
    agent = HostAgent("h", "tok", "ws://cp", 2, 0, runner, harness_factory=lambda cfg: harness, uploader=Uploads(log))
    sent = agent.outbox._items
    assert (await agent.handle(_start_msg().model_dump_json())).ok
    await _until(lambda: harness.sent)
    retry = RetryModel(req_id="q2", run_id=RUN).model_dump_json()

    assert (await agent.handle(retry)).ok  # outside a pause this does nothing
    await asyncio.sleep(0.05)
    assert _retries(harness) == 0

    harness.queue.put_nowait(UPSTREAM)
    await _until(lambda: "model_paused" in _kinds(sent))
    assert (await agent.handle(retry)).ok
    await _until(lambda: _retries(harness) == 1)
    assert (await agent.handle(StopRun(req_id="q3", run_id=RUN, reason="user").model_dump_json())).ok
    await _until(lambda: len(_statuses(sent)) == 2)


@pytest.mark.parametrize("wait", [0, 0.3], ids=["at_once", "past_the_deadline"])
async def test_take_control_during_pause_cancels_timer_and_restarts_charging(monkeypatch, wait):
    _model_times(monkeypatch, pause=0.2, retry=0.05)
    sup, _, harness, _, sent, log = await _paused()
    sup.note_takeover()  # the deadline may pass while the command waits in the queue
    retries = _retries(harness)
    await asyncio.sleep(wait)
    await sup.take_control()
    assert _retries(harness) == retries
    i_recovered = log.index(("send", TAKEN_OVER))
    i_ready = log.index(("send", RunEventMsg(run_id=RUN, kind="control_ready", payload={})))
    assert i_recovered < _names(log).index("harness.interrupt", i_recovered) < i_ready
    await asyncio.sleep(0.3)
    assert _retries(harness) == retries
    assert _statuses(sent) == [("running", None)]
    await sup.hand_back(None)  # the summary is the model retry
    assert harness.sent[-1].startswith("The user took control")
    assert _retries(harness) == retries
    assert _kinds(sent).count("model_recovered") == 1
    await sup.stop("user")


async def test_failure_after_hand_back_starts_a_fresh_pause(monkeypatch):
    _model_times(monkeypatch)
    sup, _, harness, _, sent, _ = await _paused()
    sup.note_takeover()
    await sup.take_control()
    await sup.hand_back(None)
    harness.queue.put_nowait(UPSTREAM)
    await _until(lambda: _kinds(sent).count("model_paused") == 2)
    assert "error" not in _kinds(sent)
    sup.retry_model()
    await _until(lambda: _retries(harness) == 1)
    harness.queue.put_nowait(AgentEvent("text", {"text": "back"}))
    await _until(lambda: RECOVERED in sent)
    await sup.stop("user")


async def test_stop_during_pause_is_a_normal_stop(monkeypatch):
    _model_times(monkeypatch, pause=0.2, retry=0.05)
    sup, _, harness, uploads, sent, log = await _paused(outputs=[("a.txt", b"1")])
    sup.note_stop()  # the stop may wait in the queue past a retry and past the deadline
    retries = _retries(harness)
    await asyncio.sleep(0.3)
    assert _retries(harness) == retries
    assert _statuses(sent) == [("running", None)]
    await sup.stop("user")
    await asyncio.sleep(0.05)
    assert _statuses(sent) == [("running", None), ("done", "user")]
    assert uploads.files == {("output", "a.txt"): b"1", ("video", "video.mp4"): b"VIDEO"}
    assert log.count(("destroy", RUN)) == 1


async def test_gateway_402_before_the_hold_is_dropped(monkeypatch):
    """The gateway answers the in-flight call with 402 "out of credit" a moment before HoldRun arrives."""
    _model_times(monkeypatch)
    sup, _, harness, _, sent, log = _make()
    await sup.start()
    harness.queue.put_nowait(AgentEvent("error", {"name": "APIError", "message": "out of credit"}))
    await _after_events(harness, sent)
    assert "error" not in _kinds(sent)
    assert "model_paused" not in _kinds(sent)
    assert _statuses(sent) == [("running", None)]
    assert ("destroy", RUN) not in log
    await sup.stop("user")


@pytest.mark.parametrize(
    "data",
    [
        {"name": "APIError", "message": "this job has reached its size limit"},
        {"reason": "upstream_retry", "attempt": 1, "message": "this job has reached its size limit", "failed": "executor"},
    ],
)
async def test_gateway_size_limit_403_is_dropped(monkeypatch, data):
    """The gateway answers the call past the job's size limit with 403 a moment before HoldRun and the save prompt:
    no error is shown, no model pause starts and the run does not fail."""
    _model_times(monkeypatch)
    sup, _, harness, _, sent, log = _make()
    await sup.start()
    harness.queue.put_nowait(AgentEvent("error", data))
    await _after_events(harness, sent)
    assert "error" not in _kinds(sent)
    assert "model_paused" not in _kinds(sent)
    assert _statuses(sent) == [("running", None)]
    assert ("destroy", RUN) not in log
    await sup.stop("user")


async def test_stream_closed_during_pause_fails_run(monkeypatch):
    _model_times(monkeypatch, pause=0.3, retry=0.05)
    sup, _, harness, uploads, sent, log = await _paused(outputs=[("a.txt", b"1")])
    harness.queue.put_nowait(AgentEvent("error", {"reason": "stream_closed"}))
    await _until(lambda: len(_statuses(sent)) == 2)
    assert _statuses(sent) == [("running", None), ("failed", "harness_error")]
    assert RunEventMsg(run_id=RUN, kind="error", payload={"reason": "stream_closed"}) in sent
    assert uploads.files[("output", "a.txt")] == b"1"
    retries = _retries(harness)
    await asyncio.sleep(0.4)  # the timer went with the run
    assert _retries(harness) == retries
    assert _statuses(sent) == [("running", None), ("failed", "harness_error")]
    assert log.count(("destroy", RUN)) == 1


async def test_recorder_runs_as_recorder_user():
    sup, runner, _, _, _, log = _make()
    await sup.start()
    await sup.stop("user")

    start = next(e[1] for e in log if e[0] == "exec_wait" and "nohup ffmpeg" in e[1][-1])
    stop = next(e[1] for e in log if e[0] == "exec_wait" and "kill -INT" in e[1][-1])
    assert start[:2] == ["bash", "-c"] and stop[:2] == ["bash", "-c"]
    assert runner.exec_opts[tuple(start)] == ("1001:1001", "/rec")
    assert runner.exec_opts[tuple(stop)] == ("1001:1001", "/rec")
    assert runner.tar_opts == [("/rec", "1001:1001")]
    # every other exec stays the agent's
    others = [v for k, v in runner.exec_opts.items() if k not in (tuple(start), tuple(stop))]
    assert others and all(u == "" for u, _ in others)


@pytest.mark.parametrize("config, expected", [({"locked": True}, True), ({}, False)])
async def test_locked_passed_from_config_to_runner(config, expected):
    sup, runner, *_ = _make(config=config)
    await sup.start()
    assert runner.locked is expected
    await sup.stop("user")


# -- cut-off replies ---------------------------------------------------------------------------------

CUT_OFF = AgentEvent("cut_off", {})
CUT_OFF_SEEN = RunEventMsg(run_id=RUN, kind="system", payload={"text": sup_mod.CUT_OFF_NOTE, "cut_off": True})


async def test_cut_off_reply_asks_the_agent_to_continue():
    sup, _, harness, _, sent, _ = _make()
    await sup.start()
    harness.queue.put_nowait(AgentEvent("busy", {}))
    harness.queue.put_nowait(CUT_OFF)
    harness.queue.put_nowait(AgentEvent("idle", {}))
    await _until(lambda: sup_mod.CUT_OFF_TEXT in harness.sent)
    assert harness.sent == ["write hello.txt", sup_mod.CUT_OFF_TEXT]
    assert CUT_OFF_SEEN in sent and "cut_off" not in _kinds(sent)
    assert _statuses(sent) == [("running", None)]
    await sup.stop("user")


async def test_cut_off_continues_are_limited():
    sup, _, harness, _, sent, _ = _make()
    await sup.start()
    for _ in range(sup_mod.CUT_OFF_CONTINUES + 2):
        harness.queue.put_nowait(CUT_OFF)
    await _after_events(harness, sent)
    await _until(lambda: harness.sent.count(sup_mod.CUT_OFF_TEXT) == sup_mod.CUT_OFF_CONTINUES)
    await asyncio.sleep(0.05)
    assert harness.sent.count(sup_mod.CUT_OFF_TEXT) == sup_mod.CUT_OFF_CONTINUES
    assert sent.count(CUT_OFF_SEEN) == sup_mod.CUT_OFF_CONTINUES
    await sup.stop("user")


async def test_cut_off_during_takeover_sends_nothing():
    sup, _, harness, _, sent, _ = await _taken()
    harness.queue.put_nowait(CUT_OFF)
    await _after_events(harness, sent)
    assert sup_mod.CUT_OFF_TEXT not in harness.sent and CUT_OFF_SEEN not in sent
    await sup.stop("user")


async def test_cut_off_during_model_pause_sends_nothing(monkeypatch):
    _model_times(monkeypatch)
    sup, _, harness, _, sent, _ = await _paused()
    harness.queue.put_nowait(CUT_OFF)
    await _after_events(harness, sent)
    assert sup_mod.CUT_OFF_TEXT not in harness.sent
    await sup.stop("user")


# -- files added to a live run -----------------------------------------------------------------------

NOTE_PIC = "The user added these files: pic.jpg. They are in /home/agent/files."


async def _started_with(files: dict[str, bytes], listing):
    sup, runner, harness, _, sent, log = _make()
    await sup.start()
    sup.downloader = Downloads(log, files)
    runner.listing = listing
    return sup, runner, harness, sent, log


async def test_add_files_puts_files_and_tells_agent():
    sup, runner, harness, _, _ = await _started_with(
        {"pic1.jpg": b"A", "pic2.jpg": b"B"}, [("pic1.jpg", 1, 10.0), ("pic2.jpg", 1, 11.0)]
    )
    await sup.add_files(["pic1.jpg", "pic2.jpg"])
    assert runner.files["/home/agent/files/pic1.jpg"] == b"A"
    assert runner.files["/home/agent/files/pic2.jpg"] == b"B"
    assert sup.files_at_start["pic1.jpg"] == (1, 10.0) and sup.files_at_start["pic2.jpg"] == (1, 11.0)
    assert harness.sent[-1] == "The user added these files: pic1.jpg, pic2.jpg. They are in /home/agent/files."
    await sup.stop("user")


async def test_add_files_records_only_the_added_paths():
    sup, runner, _, _, _ = await _started_with({"pic.jpg": b"A"}, [("pic.jpg", 1, 10.0), ("agent_made.txt", 5, 12.0)])
    await sup.add_files(["pic.jpg"])
    assert "agent_made.txt" not in sup.files_at_start  # the agent's own file is still saved back at the end
    await sup.stop("user")


async def test_add_files_overwrites_and_relists():
    sup, runner, _, _, _ = await _started_with({"pic.jpg": b"A"}, [("pic.jpg", 1, 10.0)])
    await sup.add_files(["pic.jpg"])
    sup.downloader.files["pic.jpg"] = b"NEW"
    runner.listing = [("pic.jpg", 3, 20.0)]
    await sup.add_files(["pic.jpg"])
    assert runner.files["/home/agent/files/pic.jpg"] == b"NEW"
    assert sup.files_at_start["pic.jpg"] == (3, 20.0)
    await sup.stop("user")


async def test_add_files_unstorable_path_is_refused():
    sup, runner, harness, sent, log = await _started_with({"../x": b"A"}, [])
    sent_before = list(harness.sent)
    await sup.add_files(["../x"])
    assert not any(e[0] == "download" for e in log)
    assert harness.sent == sent_before
    assert _statuses(sent) == [("running", None)]
    await sup.stop("user")


async def test_add_files_missing_file_is_skipped_and_run_goes_on():
    sup, runner, harness, sent, _ = await _started_with({"pic.jpg": b"A"}, [("pic.jpg", 1, 10.0)])
    await sup.add_files(["gone.jpg", "pic.jpg"])  # gone.jpg was deleted after the upload
    assert harness.sent[-1] == NOTE_PIC
    assert _statuses(sent) == [("running", None)]
    await sup.stop("user")


async def test_add_files_during_takeover_waits_for_hand_back():
    sup, runner, harness, _, _, log = await _taken()
    sup.downloader = Downloads(log, {"pic.jpg": b"A"})
    runner.listing = [("pic.jpg", 1, 10.0)]
    sent_before = list(harness.sent)
    await sup.add_files(["pic.jpg"])
    assert runner.files["/home/agent/files/pic.jpg"] == b"A"
    assert harness.sent == sent_before  # nothing to a frozen agent
    await sup.hand_back("done")
    assert harness.sent[-1].startswith("The user took control")
    assert harness.sent[-1].endswith("\n\n" + NOTE_PIC)
    await sup.take_control()
    await sup.hand_back(None)
    assert NOTE_PIC not in harness.sent[-1]  # told once
    await sup.stop("user")


async def test_add_files_note_while_model_paused_is_an_attempt(monkeypatch):
    _model_times(monkeypatch)
    sup, runner, harness, _, sent, log = await _paused()
    sup.downloader = Downloads(log, {"pic.jpg": b"A"})
    runner.listing = [("pic.jpg", 1, 10.0)]
    await sup.add_files(["pic.jpg"])
    assert harness.sent[-1] == NOTE_PIC
    assert sup._model_attempting is True
    harness.queue.put_nowait(AgentEvent("text", {"text": "back"}))
    await _until(lambda: RECOVERED in sent)
    await sup.stop("user")


async def test_agent_dispatches_add_files():
    log: list = []
    runner = FakeRunner(log)
    harness = FakeHarness(log)
    downloads = Downloads(log, {"pic.jpg": b"A"})
    agent = HostAgent(
        "h", "tok", "ws://cp", 2, 0, runner, harness_factory=lambda cfg: harness, uploader=Uploads(log), downloader=downloads
    )
    assert (await agent.handle(_start_msg().model_dump_json())).ok
    await _until(lambda: harness.started)
    assert (await agent.handle(AddFiles(req_id="q2", run_id=RUN, files=["pic.jpg"]).model_dump_json())).ok
    await _until(lambda: NOTE_PIC in harness.sent)
    bad = await agent.handle(AddFiles(req_id="q3", run_id=RUN, files=["../x"]).model_dump_json())
    assert not bad.ok and bad.error == "bad file path"
    other = await agent.handle(AddFiles(req_id="q4", run_id="other", files=["pic.jpg"]).model_dump_json())
    assert not other.ok and other.error == "unknown run"
    await agent.handle(StopRun(req_id="q5", run_id=RUN, reason="user").model_dump_json())


def _breaks_after_first_chunk(first: bytes, before_raise=None):
    """A download that sends `first`, runs `before_raise`, then fails, like a dropped connection."""

    def download(run_id, path):
        yield first
        if before_raise:
            before_raise()
        raise RuntimeError("connection reset")

    return download


async def test_add_files_failed_redownload_keeps_old_copy():
    sup, runner, harness, sent, _ = await _started_with({"pic.jpg": b"OLD"}, [("pic.jpg", 3, 10.0)])
    await sup.add_files(["pic.jpg"])
    sup.downloader = _breaks_after_first_chunk(b"NE")
    await sup.add_files(["pic.jpg"])
    assert runner.files["/home/agent/files/pic.jpg"] == b"OLD"  # never a truncated copy that is saved back
    assert [p for p in runner.files if "adding" in p] == []  # the partial download was removed
    assert sup.files_at_start["pic.jpg"] == (3, 10.0)
    assert _statuses(sent) == [("running", None)]
    await sup.stop("user")


async def test_add_files_stop_abandons_download():
    sup, runner, harness, sent, _ = await _started_with({}, [])
    sent_before = list(harness.sent)

    def download(run_id, path):
        yield b"A"
        sup.note_stop()  # the user pressed Stop while this file was coming down
        yield b"B"

    sup.downloader = download
    await sup.add_files(["pic.jpg"])
    assert "/home/agent/files/pic.jpg" not in runner.files
    assert [p for p in runner.files if "adding" in p] == []
    assert harness.sent == sent_before  # no note after a stop
    await sup.stop("user")


async def test_add_files_listing_failure_does_not_fail_run():
    sup, runner, harness, sent, _ = await _started_with({"pic.jpg": b"A"}, [])
    runner.listing_code = 1
    await sup.add_files(["pic.jpg"])
    assert runner.files["/home/agent/files/pic.jpg"] == b"A"
    assert harness.sent[-1] == NOTE_PIC
    assert _statuses(sent) == [("running", None)]
    await sup.stop("user")


# -- credit hold -------------------------------------------------------------------------------------


async def test_hold_interrupts_and_drops_errors():
    sup, _, harness, _, sent, log = _make()
    await sup.start()
    await sup.hold()
    assert harness.interrupts == 1
    harness.queue.put_nowait(AgentEvent("error", {"name": "APIError", "message": "boom"}))
    await _after_events(harness, sent)
    assert "error" not in _kinds(sent)
    assert _statuses(sent) == [("running", None)]
    assert ("destroy", RUN) not in log
    await sup.stop("user")


async def test_hold_ends_a_model_pause(monkeypatch):
    _model_times(monkeypatch, pause=5, retry=0.05)
    sup, _, harness, _, sent, _ = await _paused()
    await sup.hold()
    assert sup._model_paused is False and sup._model_task is None
    retries = _retries(harness)
    await asyncio.sleep(0.3)
    assert _retries(harness) == retries
    await sup.stop("user")


async def test_hold_during_takeover_ends_it_quietly():
    sup, runner, harness, _, sent, log = await _taken()
    sent_before = list(harness.sent)
    sup._pending_added.append("/home/agent/input/x.txt")
    await sup.hold()
    assert sup._takeover is False
    assert harness.sent == sent_before  # no hand-back summary
    assert sup._pending_added == []
    assert _freezes(log, "thaw") == [[",".join(runner.frozen)]]
    assert harness.interrupts >= 2  # the takeover's, then the hold's
    await sup.stop("user")


async def test_release_sends_text_and_clears_hold():
    sup, _, harness, _, sent, log = _make()
    await sup.start()
    await sup.hold()
    await sup.release("Credit was added. Continue the task from where you left off.")
    assert harness.sent[-1] == "Credit was added. Continue the task from where you left off."
    harness.queue.put_nowait(AgentEvent("error", {"name": "APIError", "message": "boom"}))
    await _until(lambda: _statuses(sent) == [("running", None), ("failed", "harness_error")])
    assert ("destroy", RUN) in log


async def test_agent_dispatches_hold_and_release():
    log: list = []
    runner = FakeRunner(log)
    harness = FakeHarness(log)
    agent = HostAgent("h", "tok", "ws://cp", 2, 0, runner, harness_factory=lambda cfg: harness, uploader=Uploads(log))
    sent = agent.outbox._items
    assert (await agent.handle(_start_msg().model_dump_json())).ok
    await _until(lambda: harness.sent)
    assert (await agent.handle(HoldRun(req_id="q2", run_id=RUN).model_dump_json())).ok
    assert agent.runs[RUN].sup._held  # set before the reply
    await _until(lambda: harness.interrupts == 1)
    text = "Credit was added. Continue the task from where you left off."
    assert (await agent.handle(ReleaseRun(req_id="q3", run_id=RUN, text=text).model_dump_json())).ok
    await _until(lambda: harness.sent[-1] == text)
    assert not agent.runs[RUN].sup._held
    for msg in (HoldRun(req_id="q4", run_id="nope"), ReleaseRun(req_id="q5", run_id="nope", text="x")):
        reply = await agent.handle(msg.model_dump_json())
        assert not reply.ok
    await agent.handle(StopRun(req_id="q6", run_id=RUN, reason="user").model_dump_json())
    await _until(lambda: len(_statuses(sent)) == 2)


# -- snapshot ----------------------------------------------------------------------------------------

WRITER_WINDOW = b"0x02200024  0 4242 libreoffice.libreoffice-writer host report.odt - LibreOffice Writer\n"


def _snap(tmp_path, max_bytes=1000, **kwargs):
    """A run that saves a snapshot, with Writer showing output/report.odt. The sink's calls are in `sunk`."""
    sunk: list = []

    def sink(run_id, tar_path, manifest, max_bytes):
        sunk.append((run_id, tar_path, manifest, max_bytes, tar_path.read_bytes()))

    made = _make(spool_dir=tmp_path / "spool", snapshot_sink=sink, snapshot_max_bytes=max_bytes, **kwargs)
    runner = made[1]
    runner.windows = WRITER_WINDOW
    runner.cmdlines = {"/proc/4242/cmdline": b"/usr/lib/libreoffice/program/soffice.bin\0--writer\0"}
    runner.home_files = ["output/report.odt", "files/in.txt"]
    return (*made, sunk)


def _snapshot_events(sent):
    return [m.payload for m in sent if isinstance(m, RunEventMsg) and m.kind == "snapshot"]


async def test_stop_spools_snapshot_before_destroy(tmp_path):
    sup, runner, _, _, sent, log, sunk = _snap(tmp_path, outputs=[("a.txt", b"1")])
    await sup.start()
    await sup.stop("user")

    names = _names(log)
    [i_final] = _final_freezes(log)
    i_windows = next(i for i, e in enumerate(log) if e[0] == "exec_wait" and "wmctrl -lpx" in e[1][-1])
    i_tar = names.index("exec_to_file")
    # the windows are listed after the final freeze (a stopped app keeps its window) and after the outputs
    assert i_final < names.index("upload") < i_windows < i_tar < names.index("destroy")
    _, cmd, dest, deadline, ok_codes = log[i_tar]
    assert cmd == snapshot_cmd()
    assert ok_codes == TAR_OK_CODES == {0, 1}
    assert dest == tmp_path / "spool" / f"{RUN}.tar"
    assert deadline == sup_mod.SNAPSHOT_COPY_SECONDS
    assert _snapshot_events(sent) == [{"status": "spooled"}]
    i_event = next(i for i, m in enumerate(sent) if isinstance(m, RunEventMsg) and m.kind == "snapshot")
    assert i_event < sent.index(RunStatus(run_id=RUN, status="done", reason="user"))
    assert _statuses(sent) == [("running", None), ("done", "user")]
    [(run_id, tar_path, manifest, max_bytes, data)] = sunk
    assert (run_id, tar_path, max_bytes, data) == (RUN, dest, 1000, b"TAR")
    assert manifest == SnapshotManifest(
        run_id=RUN,
        sessions={"executor": "ses_exec"},
        open_files=[OpenFile(app="libreoffice-writer", path="output/report.odt", title="report.odt - LibreOffice Writer")],
        harness_version="0.0.1",
    )


async def test_spool_keeps_the_manifest_next_to_the_tar_before_destroy(tmp_path):
    """F2: a host-agent restart after the destroy can still pack the tar, because its manifest is on disk."""
    sup, runner, _, _, sent, log, sunk = _snap(tmp_path)
    spooled = tmp_path / "spool" / f"{RUN}.manifest"
    at_destroy = []
    destroy = runner.destroy
    runner.destroy = lambda run_id: (at_destroy.append(spooled.is_file()), destroy(run_id))
    await sup.start()
    await sup.stop("user")
    assert at_destroy == [True]
    [(_, _, manifest, _, _)] = sunk
    assert json.loads(spooled.read_text()) == {"manifest": manifest.model_dump(), "max_bytes": 1000}


async def test_failed_copy_leaves_no_manifest(tmp_path):
    sup, runner, _, _, sent, log, sunk = _snap(tmp_path)
    runner.snapshot_result = CopyResult.FAILED
    await sup.start()
    await sup.stop("user")
    assert not (tmp_path / "spool" / f"{RUN}.manifest").exists()


async def test_sink_is_called_after_destroy(tmp_path):
    sup, runner, _, _, sent, log, sunk = _snap(tmp_path)
    destroyed_first = []
    sup.snapshot_sink = lambda *a: destroyed_first.append(("destroy", RUN) in log)
    await sup.start()
    await sup.stop("user")
    assert destroyed_first == [True]


async def test_sink_error_does_not_stop_the_final_status(tmp_path):
    sup, runner, _, _, sent, log, sunk = _snap(tmp_path)

    def boom(*a):
        raise OSError("disk full")

    sup.snapshot_sink = boom
    await sup.start()
    await sup.stop("user")
    assert _statuses(sent) == [("running", None), ("done", "user")]


@pytest.mark.parametrize("result", [CopyResult.TIMEOUT, CopyResult.FAILED])
async def test_snapshot_copy_timeout_skips_and_stops(tmp_path, result):
    sup, runner, _, _, sent, log, sunk = _snap(tmp_path)
    runner.snapshot_result = result
    await sup.start()
    await sup.stop("user")
    assert _snapshot_events(sent) == [{"status": "skipped", "reason": result.value}]
    assert result.value in ("timeout", "copy_failed")
    assert sunk == []
    assert ("destroy", RUN) in log
    assert _statuses(sent) == [("running", None), ("done", "user")]


async def test_snapshot_copy_error_skips_and_stops(tmp_path):
    sup, runner, _, _, sent, log, sunk = _snap(tmp_path)
    runner.snapshot_raises = True
    await sup.start()
    await sup.stop("user")
    assert _snapshot_events(sent) == [{"status": "skipped", "reason": "copy_failed"}]
    assert sunk == []
    assert _statuses(sent) == [("running", None), ("done", "user")]


async def test_open_files_failure_gives_empty_list(tmp_path):
    sup, runner, _, _, sent, log, sunk = _snap(tmp_path)
    runner.windows = b"not wmctrl output"
    runner.cmdlines = {}
    await sup.start()
    await sup.stop("user")
    [(_, _, manifest, _, _)] = sunk
    assert manifest.open_files == []
    assert _snapshot_events(sent) == [{"status": "spooled"}]


async def test_open_files_listing_is_time_limited(tmp_path, monkeypatch):
    monkeypatch.setattr(sup_mod, "OPEN_FILES_SECONDS", 0.2)
    sup, runner, _, _, sent, log, sunk = _snap(tmp_path)
    release = threading.Event()
    real = runner.exec_wait

    def slow(c, cmd, **kw):
        if "wmctrl -lpx" in cmd[-1]:
            release.wait(5)
        return real(c, cmd, **kw)

    runner.exec_wait = slow
    await sup.start()
    try:
        await asyncio.wait_for(sup.stop("user"), 3)
    finally:
        release.set()
    [(_, _, manifest, _, _)] = sunk
    assert manifest.open_files == []


@pytest.mark.parametrize(
    ("max_bytes", "config", "spool"), [(0, None, True), (1000, {"locked": True}, True), (1000, None, False)]
)
async def test_locked_run_saves_nothing(tmp_path, max_bytes, config, spool):
    sup, runner, _, _, sent, log, sunk = _snap(tmp_path, max_bytes=max_bytes, config=config)
    if not spool:
        sup.spool_dir = None
    await sup.start()
    await sup.stop("user")
    assert "exec_to_file" not in _names(log)
    assert not any(e[0] == "exec_wait" and "wmctrl" in e[1][-1] for e in log)
    assert _snapshot_events(sent) == []
    assert sunk == []
    assert _statuses(sent) == [("running", None), ("done", "user")]


async def test_no_snapshot_when_the_harness_never_started(tmp_path):
    sup, runner, _, _, sent, log, sunk = _snap(tmp_path, fail_start=True)
    await sup.start()
    assert "exec_to_file" not in _names(log)
    assert _snapshot_events(sent) == []
    assert _statuses(sent) == [("failed", "harness_error")]


async def test_failed_run_spools_snapshot_before_destroy(tmp_path):
    sup, runner, harness, _, sent, log, sunk = _snap(tmp_path, outputs=[("a.txt", b"1")])
    await sup.start()
    harness.queue.put_nowait(AgentEvent("error", {"reason": "stream_closed"}))
    await _until(lambda: len(_statuses(sent)) == 2)
    names = _names(log)
    assert names.index("upload") < names.index("exec_to_file") < names.index("destroy")
    assert _snapshot_events(sent) == [{"status": "spooled"}]
    assert len(sunk) == 1
    assert _statuses(sent) == [("running", None), ("failed", "harness_error")]


async def test_failed_run_snapshot_fits_in_the_upload_bound(tmp_path, monkeypatch):
    monkeypatch.setattr(sup_mod, "FAIL_UPLOAD_SECONDS", 0.8)
    monkeypatch.setattr(sup_mod, "SNAPSHOT_MIN_SECONDS", 0.05)
    sup, runner, harness, uploads, sent, log, sunk = _snap(tmp_path, outputs=[("a.txt", b"1")])
    uploads.delay = 0.3
    await sup.start()
    harness.queue.put_nowait(AgentEvent("error", {"reason": "stream_closed"}))
    await _until(lambda: len(_statuses(sent)) == 2)
    _, _, _, deadline, _ = next(e for e in log if e[0] == "exec_to_file")
    assert deadline <= 0.8 - 0.3
    assert len(sunk) == 1


async def test_failed_run_with_no_time_left_skips_snapshot(tmp_path, monkeypatch):
    monkeypatch.setattr(sup_mod, "FAIL_UPLOAD_SECONDS", 0.3)
    sup, runner, harness, uploads, sent, log, sunk = _snap(tmp_path, outputs=[("a.txt", b"1"), ("b.txt", b"2")])
    uploads.delay = 2.0
    await sup.start()
    harness.queue.put_nowait(AgentEvent("error", {"reason": "stream_closed"}))
    await _until(lambda: len(_statuses(sent)) == 2, timeout=1.5)
    assert "exec_to_file" not in _names(log)
    assert _snapshot_events(sent) == [{"status": "skipped", "reason": "timeout"}]
    assert sunk == []


# -- resume ------------------------------------------------------------------------------------------

UNTAR = ["tar", "-x", "-C", "/home/agent"]
CHANGES_GONE = "Changes that were not saved before the session ended are gone."
FALLBACK_INTRO = (
    "This session continues an earlier one, but the agent's memory of it could not be restored. "
    "Here is the end of the earlier chat:\n\nUser: make a report\n\n"
)
FILES_LINE = "The earlier session's files are in /home/agent.\n\n"
WRITER_FILE = OpenFile(app="libreoffice-writer", path="output/r.odt", title="r.odt - LibreOffice Writer")
REOPENED_WRITER = "Carry on\n\nThese files were open before and have been reopened: output/r.odt. " + CHANGES_GONE


class SnapshotDownloads:
    """The control plane's GET /hosts/runs/{id}/snapshot/archive: the gzip of `tar`, in small pieces."""

    def __init__(self, log: list, tar: bytes = b"TAR" * 1000, fail=False):
        self.log = log
        self.gz = gzip.compress(tar)
        self.fail = fail

    def __call__(self, run_id):
        self.log.append(("snapshot_download", run_id))
        if self.fail:
            raise RuntimeError("404 no snapshot")
        for i in range(0, len(self.gz), 7):
            yield self.gz[i : i + 7]


def _resume(open_files=(WRITER_FILE,), text="Carry on"):
    return ResumeInfo(sessions={"executor": "ses_1"}, open_files=list(open_files), text=text,
                      fallback_summary="User: make a report")


def _resumed(resume=None, fail_download=False, config=None):
    return _make(resume=resume or _resume(), config=config,
                 snapshot_downloader=lambda log: SnapshotDownloads(log, fail=fail_download))


def _launched(log):
    """The app commands started detached, without the harness server."""
    return [e[1][4:] for e in log if e[0] == "exec_detached" and e[1][3] == "app"]


def _fallback_events(sent):
    return [m for m in sent if isinstance(m, RunEventMsg) and m.payload == {"resume_fallback": True}]


async def test_resume_unpacks_before_config_and_reuses_sessions():
    sup, runner, harness, _, sent, log = _resumed()
    await sup.start()

    names = _names(log)
    i_download = names.index("snapshot_download")
    i_untar = log.index(("exec_stdin", UNTAR))
    i_config = names.index("put_files")
    i_listing = next(i for i, e in enumerate(log) if e[0] == "exec_wait" and "find /home/agent/files" in e[1][-1])
    assert names.index("create") < i_download < i_untar < i_config < i_listing
    assert runner.stdin[tuple(UNTAR)] == b"TAR" * 1000  # gunzipped on the way in
    assert harness.resume_arg == {"executor": "ses_1"}
    assert harness.sent[0] == REOPENED_WRITER
    assert _fallback_events(sent) == []
    # the file is reopened before the harness starts, and the baseline is taken after it
    i_app = next(i for i, e in enumerate(log) if e[0] == "exec_detached" and e[1][3] == "app")
    assert i_app < names.index("harness.start") < log.index(("exec_wait", [*FREEZE, "baseline"]))
    assert _statuses(sent) == [("running", None)]
    await sup.stop("user")


async def test_resume_download_fails_uses_fallback():
    sup, runner, harness, _, sent, log = _resumed(fail_download=True)
    await sup.start()

    assert "exec_stdin" not in _names(log)
    assert harness.resume_arg is None
    assert harness.sent[0] == FALLBACK_INTRO + "Carry on"
    assert FILES_LINE not in harness.sent[0]
    assert _launched(log) == []  # the files are not there to reopen
    assert [m.kind for m in _fallback_events(sent)] == ["system"]
    assert _statuses(sent) == [("running", None)]
    await sup.stop("user")


async def test_resume_unpack_fails_uses_fallback():
    sup, runner, harness, _, sent, log = _resumed()
    runner.stdin_code = 2
    await sup.start()

    assert harness.resume_arg is None
    assert harness.sent[0] == FALLBACK_INTRO + "Carry on"
    assert len(_fallback_events(sent)) == 1
    assert _statuses(sent) == [("running", None)]
    await sup.stop("user")


async def test_resume_unknown_session_uses_fallback_with_files():
    sup, runner, harness, _, sent, log = _resumed()
    harness.sessions_found = False
    await sup.start()

    assert harness.resume_arg == {"executor": "ses_1"}
    assert harness.sent[0] == FALLBACK_INTRO + FILES_LINE + "Carry on"
    assert len(_fallback_events(sent)) == 1
    await sup.stop("user")


@pytest.mark.parametrize(
    ("preferred", "launched"),
    [
        (None, [["libreoffice", "--writer", "/home/agent/output/r.odt"]]),
        ("libreoffice-writer", [["libreoffice", "--writer", "/home/agent/output/r.odt"]]),  # not opened again empty
        ("librecad", [["libreoffice", "--writer", "/home/agent/output/r.odt"], ["librecad"]]),
    ],
)
async def test_resume_reopens_only_known_apps(preferred, launched):
    files = [OpenFile(app="nope", path="a.txt"), WRITER_FILE, OpenFile(app="pandoc", path="output/b.md")]
    config = {"preferred_app": preferred} if preferred else None
    sup, runner, harness, _, sent, log = _resumed(resume=_resume(open_files=files), config=config)
    await sup.start()

    assert _launched(log) == launched
    assert [e[1][:4] for e in log if e[0] == "exec_detached" and e[1][3] == "app"] == [
        ["bash", "-c", 'exec "$@" >/tmp/app.log 2>&1', "app"]
    ] * len(launched)
    assert harness.sent[0] == REOPENED_WRITER
    await sup.stop("user")


async def test_resume_with_no_open_files_says_only_that_changes_are_gone():
    sup, runner, harness, _, sent, log = _resumed(resume=_resume(open_files=[]))
    await sup.start()
    assert harness.sent[0] == "Carry on\n\n" + CHANGES_GONE
    await sup.stop("user")


def test_reopened_note_and_fallback_prompt():
    assert sup_mod.reopened_note(["a.odt", "b.ods"]) == (
        "These files were open before and have been reopened: a.odt, b.ods. " + CHANGES_GONE
    )
    assert sup_mod.reopened_note([]) == CHANGES_GONE
    assert sup_mod.fallback_prompt("S", True, "T") == (
        "This session continues an earlier one, but the agent's memory of it could not be restored. "
        "Here is the end of the earlier chat:\n\nS\n\nThe earlier session's files are in /home/agent.\n\nT"
    )
    assert sup_mod.fallback_prompt("S", False, "T").endswith("chat:\n\nS\n\nT")


async def test_host_agent_passes_a_snapshot_downloader():
    agent = HostAgent("h", "tok", "ws://cp", 1, 0, FakeRunner([]))
    assert isinstance(agent.snapshot_downloader, sup_mod.HttpSnapshotDownloader)
    assert (await agent.handle(_start_msg().model_dump_json())).ok
    assert agent.runs[RUN].sup.snapshot_downloader is agent.snapshot_downloader
    agent.runs[RUN].worker.cancel()  # before the queued start runs


def test_http_snapshot_downloader_streams_the_archive(respx_mock):
    route = respx_mock.get("http://cp/hosts/runs/r1/snapshot/archive").mock(
        return_value=httpx.Response(200, content=b"GZ" * 10)
    )
    chunks = list(sup_mod.HttpSnapshotDownloader("ws://cp", "tok")(RUN))
    assert b"".join(chunks) == b"GZ" * 10
    assert route.calls.last.request.headers["X-Host-Token"] == "tok"


def test_http_snapshot_downloader_raises_on_404(respx_mock):
    respx_mock.get("http://cp/hosts/runs/r1/snapshot/archive").mock(return_value=httpx.Response(404))
    with pytest.raises(httpx.HTTPStatusError):
        list(sup_mod.HttpSnapshotDownloader("ws://cp", "tok")(RUN))


# -- previews ----------------------------------------------------------------------------------------


def _preview_exec(log):
    return [e[1] for e in log if e[0] == "exec_wait" and "/tmp/preview/preview.py" in e[1]]


async def test_previews_are_made_before_the_video_and_uploaded_after_it():
    from host_agent.preview import SCRIPTS

    sup, runner, _, uploads, sent, log = _make(outputs=[("a.odt", b"doc"), ("b.txt", b"text")])
    runner.previews = [("a.odt/preview.pdf", b"PDF"), ("a.odt/thumb.png", b"PNG")]
    await sup.start()
    await sup.stop("user")

    order = [(e[1], e[2]) for e in log if e[0] == "upload"]
    assert order == [
        ("output", "a.odt"),
        ("output", "b.txt"),
        ("video", "video.mp4"),  # the recording never waits on previews
        ("preview", "a.odt/preview.pdf"),
        ("preview", "a.odt/thumb.png"),
    ]
    convert = next(i for i, e in enumerate(log) if e[0] == "exec_wait" and "/tmp/preview/preview.py" in e[1])
    assert convert < next(i for i, e in enumerate(log) if e[0] == "iter_tar")  # made while the desktop is up
    assert ("put_files", sorted(SCRIPTS)) in log
    (cmd,) = _preview_exec(log)
    assert "--budget" in cmd and cmd[-2:] == ["a.odt", "b.txt"]
    assert runner.exec_opts[tuple(cmd)][0] == ""  # the agent user
    assert _statuses(sent) == [("running", None), ("done", "user")]


async def test_previews_only_for_uploaded_outputs(monkeypatch):
    monkeypatch.setattr(sup_mod.settings, "max_output_bytes", 5)
    sup, runner, _, uploads, _, log = _make(outputs=[("a.odt", b"123"), ("big.odt", b"0123456789")])
    runner.previews = [("a.odt/thumb.png", b"A"), ("big.odt/thumb.png", b"B")]
    await sup.start()
    await sup.stop("user")
    (cmd,) = _preview_exec(log)
    assert "big.odt" not in cmd and cmd[-1] == "a.odt"
    assert ("preview", "big.odt/thumb.png") not in uploads.files
    assert uploads.files[("preview", "a.odt/thumb.png")] == b"A"


async def test_preview_cap(monkeypatch):
    monkeypatch.setattr(sup_mod, "PREVIEW_RUN_BYTES", 10)
    sup, runner, _, uploads, sent, _ = _make(outputs=[("a.odt", b"1"), ("b.odt", b"2")])
    runner.previews = [("a.odt/thumb.png", b"123456"), ("b.odt/thumb.png", b"123456")]
    await sup.start()
    await sup.stop("user")
    assert ("preview", "a.odt/thumb.png") in uploads.files
    assert ("preview", "b.odt/thumb.png") not in uploads.files
    assert _skipped(sent) == []  # previews are not the user's files


async def test_no_previews_when_finishing_is_late(monkeypatch):
    monkeypatch.setattr(sup_mod, "PREVIEW_START_BEFORE", -1.0)  # any time spent is too late
    sup, runner, _, uploads, sent, log = _make(outputs=[("a.odt", b"1")])
    runner.previews = [("a.odt/thumb.png", b"A")]
    await sup.start()
    await sup.stop("user")
    assert _preview_exec(log) == []
    assert not any(k == "preview" for k, _ in uploads.files)
    assert ("video", "video.mp4") in uploads.files


@pytest.mark.parametrize("how", ["exit", "raise"])
async def test_preview_failure_is_harmless(how):
    sup, runner, _, uploads, sent, _ = _make(outputs=[("a.odt", b"1")])
    runner.preview_code = 1 if how == "exit" else 0
    runner.preview_raises = how == "raise"
    await sup.start()
    await sup.stop("user")
    assert uploads.files[("output", "a.odt")] == b"1"
    assert ("video", "video.mp4") in uploads.files
    assert _statuses(sent) == [("running", None), ("done", "user")]


async def test_failed_run_makes_no_previews():
    sup, runner, harness, uploads, sent, log = _make(outputs=[("a.odt", b"1")])
    runner.previews = [("a.odt/thumb.png", b"A")]
    await sup.start()
    harness.queue.put_nowait(AgentEvent("error", {"reason": "stream_closed"}))
    await _until(lambda: len(_statuses(sent)) == 2)
    assert _preview_exec(log) == []
    assert not any(k == "preview" for k, _ in uploads.files)


async def test_preview_path_must_be_under_an_uploaded_output():
    sup, runner, _, uploads, _, _ = _make(outputs=[("a.odt", b"1"), ("plans/لوحة 1.odt", b"2")])
    runner.previews = [
        ("../x.png", b"X"),
        ("c.odt/thumb.png", b"C"),
        ("a.odt/../../y.png", b"Y"),
        ("a.odt/sheets/01 Data.csv", b"S"),
        ("plans/لوحة 1.odt/thumb.png", b"P"),
    ]
    await sup.start()
    await sup.stop("user")
    assert {p for k, p in uploads.files if k == "preview"} == {"a.odt/sheets/01 Data.csv", "plans/لوحة 1.odt/thumb.png"}


async def test_conversion_budget_leaves_time_to_upload(monkeypatch):
    monkeypatch.setattr(sup_mod, "PREVIEW_FINISH_BY", 200.0)
    monkeypatch.setattr(sup_mod, "PREVIEW_UPLOAD_RESERVE", 60.0)
    sup, runner, _, _, _, log = _make(outputs=[("a.odt", b"1")])
    await sup.start()
    await sup.stop("user")
    (cmd,) = _preview_exec(log)
    assert int(cmd[cmd.index("--budget") + 1]) <= 140


async def test_preview_uploads_stop_at_the_finish_deadline(monkeypatch):
    monkeypatch.setattr(sup_mod, "PREVIEW_FINISH_BY", 3.0)
    monkeypatch.setattr(sup_mod, "PREVIEW_UPLOAD_RESERVE", 0.0)
    sup, runner, _, uploads, sent, _ = _make(outputs=[("a.odt", b"1")])
    uploads.kind_delay = {"preview": 1.6}
    runner.previews = [("a.odt/preview.pdf", b"P"), ("a.odt/thumb.png", b"T"), ("a.odt/sheets/01 A.csv", b"S")]
    await sup.start()
    await sup.stop("user")
    assert [p for k, p in uploads.files if k == "preview"] == ["a.odt/preview.pdf", "a.odt/thumb.png"]
    assert ("video", "video.mp4") in uploads.files
    assert _statuses(sent) == [("running", None), ("done", "user")]
