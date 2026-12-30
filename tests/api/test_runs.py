"""Runs API: dev auth, starting a computer, control commands, files, the events and live websockets.

A FakeHub stands in for the host hub (dependency `get_hub`) and records every command it gets. HTTP tests
use the shared-session `client` fixture. Websocket tests run the app under uvicorn in the test's own event
loop, as in test_hosts.py.
"""

import asyncio
import json
import socket
import uuid
from datetime import datetime, timezone

import pytest
import pytest_asyncio
import uvicorn
from fastapi import HTTPException
from sqlalchemy import event, select
from sqlalchemy.ext.asyncio import async_sessionmaker
from websockets.asyncio.client import connect
from websockets.exceptions import ConnectionClosed, InvalidStatus

from api import auth
from api.events import broker, record_event
from api.hosts import HostCommandTimeout, HostNotConnected
from api.main import app
from api.routes import runs as runs_mod
from api.routes.runs import get_hub
from core.hostproto import AddFiles, HandBack, PasswordPause, Reply, StartRun, StopRun, TakeControl
from core.settings import settings
from core.storage import get_storage, output_key, video_key
from db.models import Host, Run, RunEvent, RunFile, User, UserFile
from db.session import get_db

A = {"X-Dev-User": "a@example.com"}
B = {"X-Dev-User": "b@example.com"}


class FakeTunnel:
    def __init__(self):
        self.piped = False
        self.closed = False

    async def pipe(self, ws):
        self.piped = True
        await ws.send_bytes(b"RFB 003.008\n")
        raise RuntimeError("relay broke")

    async def close(self):
        self.closed = True


class FakeHub:
    """Records commands. `fail` maps a command type to an exception to raise or a Reply error string."""

    def __init__(self):
        self.commands: list = []
        self.fail: dict[str, object] = {}
        self.tunnels: list[FakeTunnel] = []
        self.on_command = None

    def connected(self, name):
        return True

    async def command(self, host_name, msg):
        self.commands.append((host_name, msg))
        if self.on_command is not None:
            await self.on_command(msg)
        f = self.fail.get(msg.type)
        if isinstance(f, Exception):
            raise f
        if isinstance(f, str):
            return Reply(req_id=msg.req_id, ok=False, error=f)
        return Reply(req_id=msg.req_id, ok=True)

    async def open_tunnel(self, run):
        t = FakeTunnel()
        self.tunnels.append(t)
        return t


@pytest.fixture
def hub():
    fake = FakeHub()
    app.dependency_overrides[get_hub] = lambda: fake
    yield fake
    app.dependency_overrides.pop(get_hub, None)


@pytest.fixture(autouse=True)
def _settings(monkeypatch, tmp_path):
    monkeypatch.setattr(settings, "dev_auth", True)
    monkeypatch.setattr(settings, "public_url", "http://cp.test:8000")
    monkeypatch.setattr(settings, "storage_dir", str(tmp_path / "storage"))


async def add_host(db, name="h1", total=2, gpu=1, online=True) -> Host:
    h = Host(name=name, token_hash="x", total_slots=total, gpu_slots=gpu, online=online)
    db.add(h)
    await db.commit()
    return h


async def fresh(db, model, id_):
    return (await db.execute(select(model).where(model.id == id_).execution_options(populate_existing=True))).scalar_one()


async def events_of(db, run_id) -> list[RunEvent]:
    return (
        await db.execute(
            select(RunEvent).where(RunEvent.run_id == run_id).order_by(RunEvent.id).execution_options(populate_existing=True)
        )
    ).scalars().all()


async def set_status(db, run_id, status):
    run = await fresh(db, Run, uuid.UUID(str(run_id)))
    run.status = status
    await db.commit()


async def _computer(db, email: str = "a@example.com", status: str = "running") -> uuid.UUID:
    """A computer for the user's own agent (harness `external`) on host h1, as tests/api/test_mcp.py::_run makes one."""
    user = await auth.user_for_email(db, email)
    host = (await db.execute(select(Host).where(Host.name == "h1"))).scalar_one_or_none()
    if host is None:
        host = await add_host(db, total=4)
    rid = uuid.uuid4()
    db.add(
        Run(
            id=rid, user_id=user.id, status=status, config={"harness": "external", "hardware": "cpu"},
            task_text="t", host_id=host.id, started_at=datetime.now(timezone.utc),
        )
    )
    await db.commit()
    return rid


# -- auth --------------------------------------------------------------------------------


async def test_dev_auth_header_query_and_off(client, db, monkeypatch):
    assert (await client.get("/me")).status_code == 401
    assert (await client.get("/me", headers={"X-Dev-User": "not-an-email"})).status_code == 401
    assert (await client.get("/me", headers=A)).status_code == 200
    assert (await client.get("/me?dev_user=b@example.com")).status_code == 200
    emails = (await db.execute(select(User.email).order_by(User.email))).scalars().all()
    assert emails == ["a@example.com", "b@example.com"]
    # the header wins over the query
    run = Run(id=uuid.uuid4(), user_id=(await db.execute(select(User.id).where(User.email == "a@example.com"))).scalar_one())
    db.add(run)
    await db.commit()
    assert (await client.get(f"/runs/{run.id}?dev_user=b@example.com", headers=A)).status_code == 200
    assert (await client.get(f"/runs/{run.id}?dev_user=a@example.com", headers=B)).status_code == 404
    monkeypatch.setattr(settings, "dev_auth", False)
    assert (await client.get("/me", headers=A)).status_code == 401


# -- start_run ---------------------------------------------------------------------------------------

EXTERNAL = {"harness": "external", "hardware": "cpu"}


async def _start(db, hub, *, email="a@example.com", config=EXTERNAL, files=(), task="write hello.txt") -> dict:
    user = await auth.user_for_email(db, email)
    return await runs_mod.start_run(db, hub, user.id, runs_mod.CreateRun(task_text=task, config=config, files=list(files)))


async def test_start_run_sends_startrun(db, hub):
    await add_host(db)
    started = await _start(db, hub)
    assert started["status"] == "starting"
    run = await fresh(db, Run, uuid.UUID(started["id"]))
    host = (await db.execute(select(Host).where(Host.name == "h1"))).scalar_one()
    assert (run.status, run.host_id) == ("starting", host.id)
    [(name, msg)] = hub.commands
    assert name == "h1" and isinstance(msg, StartRun)
    assert msg.run_id == str(run.id) and msg.task_text == "write hello.txt"
    assert msg.gateway_url == ""
    assert msg.config == run.config and msg.gateway_token == ""  # a computer for your own agent makes no model call
    [ev] = await events_of(db, run.id)
    assert (ev.kind, ev.payload) == ("status", {"status": "starting", "reason": None})


async def test_start_run_unknown_file_422(db, hub):
    await add_host(db)
    user = await auth.user_for_email(db, "a@example.com")
    db.add(UserFile(user_id=user.id, path="a.txt", object_key=f"users/{user.id}/blobs/a", size_bytes=100))
    db.add(UserFile(user_id=user.id, path="d/b.csv", object_key=f"users/{user.id}/blobs/b", size_bytes=50))
    await db.commit()
    with pytest.raises(HTTPException) as e:
        await _start(db, hub, files=["a.txt", "nope.txt"])
    assert e.value.status_code == 422 and e.value.detail["paths"] == ["nope.txt"]
    assert hub.commands == []
    assert (await db.execute(select(Run))).scalars().all() == []

    started = await _start(db, hub, files=["a.txt", "d/b.csv", "a.txt"])
    assert (await fresh(db, Run, uuid.UUID(started["id"]))).input_files == ["a.txt", "d/b.csv"]
    [(_, msg)] = hub.commands
    assert msg.files == ["a.txt", "d/b.csv"]


async def test_start_run_refuses_a_gpu_while_no_gpu_host_is_online(db, hub, monkeypatch):
    monkeypatch.setattr(settings, "external_gpu", True)
    await add_host(db, "server", total=2, gpu=0)
    with pytest.raises(HTTPException) as e:
        await _start(db, hub, config={"harness": "external", "hardware": "gpu"})
    assert e.value.status_code == 409 and e.value.detail["field"] == "hardware"
    assert (await db.execute(select(Run))).scalars().all() == [] and hub.commands == []  # nothing made, nothing waiting

    await add_host(db, "pc", total=2, gpu=2)
    started = await _start(db, hub, config={"harness": "external", "hardware": "gpu"})
    assert started["status"] == "starting"


@pytest.mark.parametrize("failure", ["refused", HostNotConnected("gone"), HostCommandTimeout("slow")])
async def test_startrun_failure_marks_failed(db, hub, failure):
    await add_host(db)
    hub.fail["start_run"] = failure
    with pytest.raises(HTTPException) as e:
        await _start(db, hub)
    assert e.value.status_code == 503
    [run] = (await db.execute(select(Run).execution_options(populate_existing=True))).scalars().all()
    assert (run.status, run.end_reason) == ("failed", "start_failed")
    assert [e.payload["status"] for e in await events_of(db, run.id)] == ["starting", "failed"]
    if isinstance(failure, HostCommandTimeout):
        # the host may have started it anyway: a best-effort stop follows in the background
        for _ in range(100):
            if len(hub.commands) == 2:
                break
            await asyncio.sleep(0.01)
        assert isinstance(hub.commands[1][1], StopRun) and hub.commands[1][1].reason == "start_failed"


async def test_startrun_lost_reply_keeps_run_the_host_started(db, hub):
    """A timed-out StartRun whose run the host already reported running is not failed."""
    await add_host(db)

    async def host_reports_running(msg):
        if isinstance(msg, StartRun):
            await set_status(db, msg.run_id, "running")

    hub.on_command = host_reports_running
    hub.fail["start_run"] = HostCommandTimeout("slow")
    assert (await _start(db, hub))["status"] == "running"


# -- reads -------------------------------------------------------------------------------------------


async def test_other_users_run_404(client, db, hub):
    rid = str(await _computer(db))
    assert (await client.get(f"/runs/{rid}", headers=B)).status_code == 404
    assert (await client.get("/runs/not-a-uuid", headers=A)).status_code == 404
    for path, body in [("messages", {"text": "hi"}), ("take-control", None), ("hand-back", {}), ("stop", None)]:
        assert (await client.post(f"/runs/{rid}/{path}", json=body, headers=B)).status_code == 404
    assert (await client.get(f"/runs/{rid}/files", headers=B)).status_code == 404
    assert (await client.get(f"/runs/{rid}/files/video/video.mp4", headers=B)).status_code == 404
    assert hub.commands == []
    assert (await fresh(db, Run, uuid.UUID(rid))).status == "running"


# -- control -----------------------------------------------------------------------------------------


async def test_message_is_stored_for_the_owners_agent_and_not_sent_to_the_host(client, db, hub):
    """A computer for the user's own agent has no agent on its host: the user's Claude Code reads the message."""
    rid = str(await _computer(db))
    r = await client.post(f"/runs/{rid}/messages", json={"text": "also add a title"}, headers=A)
    assert r.status_code == 200
    assert hub.commands == []
    ev = (await events_of(db, uuid.UUID(rid)))[-1]
    assert (ev.kind, ev.payload) == ("user_message", {"text": "also add a title"})
    assert (await fresh(db, Run, uuid.UUID(rid))).last_activity_at is not None


async def test_password_pause_from_running_takes_control_privately(client, db, hub):
    rid = str(await _computer(db))
    r = await client.post(f"/runs/{rid}/password-pause", headers=A)
    assert r.status_code == 200 and r.json() == {"id": rid, "status": "user_control"}
    [(_, msg)] = hub.commands
    assert isinstance(msg, TakeControl) and msg.private is True and msg.run_id == rid
    kinds = [(e.kind, e.payload) for e in await events_of(db, uuid.UUID(rid))][-3:]
    assert kinds == [
        ("status", {"status": "user_control", "reason": None}),
        ("takeover", {}),
        ("password_pause", {}),
    ]
    # "Password entered" is an ordinary hand back
    r = await client.post(f"/runs/{rid}/hand-back", json={}, headers=A)
    assert r.status_code == 200 and isinstance(hub.commands[-1][1], HandBack)


async def test_password_entered_tells_the_owners_agent(client, db, hub):
    """The owner's own agent may be waiting for the login in wait_for_message, and the host cannot reach it."""
    rid = str(await _computer(db))

    async def notes():
        return [e.payload for e in await events_of(db, uuid.UUID(rid)) if e.kind == "user_message"]

    await client.post(f"/runs/{rid}/password-pause", headers=A)
    assert await notes() == []
    hub.fail["hand_back"] = "unknown run"
    assert (await client.post(f"/runs/{rid}/hand-back", json={}, headers=A)).status_code == 502
    assert await notes() == []  # the agent does not have the computer back yet
    hub.fail.clear()
    assert (await client.post(f"/runs/{rid}/hand-back", json={}, headers=A)).status_code == 200
    assert await notes() == [{"text": runs_mod.PASSWORD_NOTE, "system": True}]
    # an ordinary takeover's hand back says nothing about a password
    await client.post(f"/runs/{rid}/take-control", headers=A)
    await client.post(f"/runs/{rid}/hand-back", json={}, headers=A)
    assert len(await notes()) == 1


async def test_password_pause_during_takeover_sends_password_pause(client, db, hub):
    rid = str(await _computer(db))
    await client.post(f"/runs/{rid}/take-control", headers=A)
    r = await client.post(f"/runs/{rid}/password-pause", headers=A)
    assert r.status_code == 200 and r.json()["status"] == "user_control"
    _, msg = hub.commands[-1]
    assert isinstance(msg, PasswordPause) and msg.run_id == rid
    assert [e.kind for e in await events_of(db, uuid.UUID(rid))][-1] == "password_pause"


async def test_password_pause_refused_when_not_live(client, db, hub):
    rid = str(await _computer(db))
    assert (await client.post(f"/runs/{rid}/password-pause", headers=B)).status_code == 404
    await set_status(db, rid, "finishing")
    assert (await client.post(f"/runs/{rid}/password-pause", headers=A)).status_code == 409
    assert hub.commands == []


@pytest.mark.parametrize("failure", ["unknown run", HostNotConnected("gone")])
async def test_password_pause_failure_502_leaves_state(client, db, hub, failure):
    rid = str(await _computer(db))
    before = len(await events_of(db, uuid.UUID(rid)))
    hub.fail["take_control"] = failure
    assert (await client.post(f"/runs/{rid}/password-pause", headers=A)).status_code == 502
    assert (await fresh(db, Run, uuid.UUID(rid))).status == "running"
    assert len(await events_of(db, uuid.UUID(rid))) == before
    hub.fail.clear()
    await client.post(f"/runs/{rid}/take-control", headers=A)
    hub.fail["password_pause"] = failure
    assert (await client.post(f"/runs/{rid}/password-pause", headers=A)).status_code == 502
    assert "password_pause" not in [e.kind for e in await events_of(db, uuid.UUID(rid))]


async def test_take_control_twice_is_409(client, db, hub):
    rid = str(await _computer(db))
    r = await client.post(f"/runs/{rid}/take-control", headers=A)
    assert r.status_code == 200 and r.json()["status"] == "user_control"
    assert (await client.post(f"/runs/{rid}/take-control", headers=A)).status_code == 409
    assert [type(m) for _, m in hub.commands] == [TakeControl]
    assert (await fresh(db, Run, uuid.UUID(rid))).status == "user_control"
    kinds = [(e.kind, e.payload) for e in await events_of(db, uuid.UUID(rid))][-2:]
    assert kinds == [("status", {"status": "user_control", "reason": None}), ("takeover", {})]


async def test_handback_requires_user_control(client, db, hub):
    rid = str(await _computer(db))
    assert (await client.post(f"/runs/{rid}/hand-back", json={}, headers=A)).status_code == 409
    assert hub.commands == []
    await client.post(f"/runs/{rid}/take-control", headers=A)
    r = await client.post(f"/runs/{rid}/hand-back", json={"note": "fixed the sketch"}, headers=A)
    assert r.status_code == 200 and r.json()["status"] == "running"
    _, msg = hub.commands[-1]
    assert isinstance(msg, HandBack) and msg.note == "fixed the sketch"
    kinds = [(e.kind, e.payload) for e in await events_of(db, uuid.UUID(rid))][-2:]
    assert kinds == [("status", {"status": "running", "reason": None}), ("handback", {"note": "fixed the sketch"})]
    # no body at all is a hand back with no note
    await client.post(f"/runs/{rid}/take-control", headers=A)
    r = await client.post(f"/runs/{rid}/hand-back", headers=A)
    assert r.status_code == 200 and hub.commands[-1][1].note is None


async def test_message_while_user_control_409(client, db, hub):
    rid = str(await _computer(db))
    await client.post(f"/runs/{rid}/take-control", headers=A)
    hub.commands.clear()
    r = await client.post(f"/runs/{rid}/messages", json={"text": "hi"}, headers=A)
    assert r.status_code == 409
    assert hub.commands == []
    assert [e.kind for e in await events_of(db, uuid.UUID(rid))].count("user_message") == 0


@pytest.mark.parametrize("failure", ["unknown run", HostNotConnected("gone")])
async def test_command_failure_502_leaves_state(client, db, hub, failure):
    rid = str(await _computer(db))
    before = len(await events_of(db, uuid.UUID(rid)))
    hub.fail["take_control"] = failure
    assert (await client.post(f"/runs/{rid}/take-control", headers=A)).status_code == 502
    assert (await fresh(db, Run, uuid.UUID(rid))).status == "running"
    assert len(await events_of(db, uuid.UUID(rid))) == before
    hub.fail.clear()
    await client.post(f"/runs/{rid}/take-control", headers=A)
    hub.fail["hand_back"] = failure
    assert (await client.post(f"/runs/{rid}/hand-back", json={}, headers=A)).status_code == 502
    assert (await fresh(db, Run, uuid.UUID(rid))).status == "user_control"


async def test_take_control_writes_status_and_takeover_in_one_commit(client, db, hub):
    """With two commits the host's control_ready could land between them, and the view would stay locked."""
    rid = str(await _computer(db))
    commits = []
    event.listen(db.sync_session, "after_commit", lambda session: commits.append(session))

    async def start_counting(msg):
        commits.clear()  # the commits of signing in and loading the run do not count

    hub.on_command = start_counting
    async with broker.subscribe(rid) as sub:
        assert (await client.post(f"/runs/{rid}/take-control", headers=A)).status_code == 200
        published = [await asyncio.wait_for(anext(sub), 1) for _ in range(2)]
    assert len(commits) == 1
    assert [(e["kind"], e["payload"]) for e in published] == [
        ("status", {"status": "user_control", "reason": None}),
        ("takeover", {}),
    ]
    stored = await events_of(db, uuid.UUID(rid))
    assert [e.id for e in stored[-2:]] == [e["id"] for e in published]


async def test_hand_back_commits_running_before_sending(client, db, hub):
    """The agent's first model call after the HandBack is refused unless `running` is already committed."""
    rid = str(await _computer(db))
    await client.post(f"/runs/{rid}/take-control", headers=A)
    maker = async_sessionmaker(db.bind, expire_on_commit=False)
    seen = []

    async def committed_status(msg):
        async with maker() as other:  # its own connection: sees only what is committed
            seen.append((await fresh(other, Run, uuid.UUID(rid))).status)

    hub.on_command = committed_status
    r = await client.post(f"/runs/{rid}/hand-back", json={}, headers=A)
    assert r.status_code == 200 and r.json()["status"] == "running"
    assert seen == ["running"]


async def test_hand_back_send_failure_restores_user_control(client, db, hub):
    rid = str(await _computer(db))
    await client.post(f"/runs/{rid}/take-control", headers=A)
    hub.fail["hand_back"] = HostNotConnected("gone")
    assert (await client.post(f"/runs/{rid}/hand-back", json={"note": "x"}, headers=A)).status_code == 502
    assert (await fresh(db, Run, uuid.UUID(rid))).status == "user_control"
    stored = [(e.kind, e.payload) for e in await events_of(db, uuid.UUID(rid))]
    assert stored[-2:] == [
        ("status", {"status": "running", "reason": None}),
        ("status", {"status": "user_control", "reason": None}),
    ]
    assert "handback" not in [kind for kind, _ in stored]  # so the view stays unlocked

    # a run that moved on while the command was failing is left where it is
    maker = async_sessionmaker(db.bind, expire_on_commit=False)

    async def stopped_meanwhile(msg):
        async with maker() as other:
            (await fresh(other, Run, uuid.UUID(rid))).status = "finishing"
            await other.commit()

    hub.on_command = stopped_meanwhile
    assert (await client.post(f"/runs/{rid}/hand-back", json={}, headers=A)).status_code == 502
    assert (await fresh(db, Run, uuid.UUID(rid))).status == "finishing"


async def test_stop_transitions_to_finishing_then_sends(client, db, hub):
    rid = str(await _computer(db))
    seen = []

    async def status_at_send(msg):
        seen.append((await fresh(db, Run, uuid.UUID(rid))).status)

    hub.on_command = status_at_send
    r = await client.post(f"/runs/{rid}/stop", headers=A)
    assert r.status_code == 200 and r.json()["status"] == "finishing"
    [(_, msg)] = hub.commands
    assert isinstance(msg, StopRun) and msg.reason == "user"
    assert seen == ["finishing"]
    ev = (await events_of(db, uuid.UUID(rid)))[-1]
    assert ev.payload == {"status": "finishing", "reason": "user"}
    assert (await client.post(f"/runs/{rid}/stop", headers=A)).status_code == 409


async def test_stop_from_user_control_and_failed_command_stays_finishing(client, db, hub):
    rid = str(await _computer(db))
    await client.post(f"/runs/{rid}/take-control", headers=A)
    hub.fail["stop_run"] = HostNotConnected("gone")
    r = await client.post(f"/runs/{rid}/stop", headers=A)
    assert r.status_code == 200 and r.json()["status"] == "finishing"
    assert (await fresh(db, Run, uuid.UUID(rid))).status == "finishing"


@pytest.mark.parametrize("status", ["credit_hold", "saving"])
async def test_stop_during_hold(client, db, hub, status):
    rid = str(await _computer(db))
    run = await fresh(db, Run, uuid.UUID(rid))
    run.status = status
    run.compute_paused_at = datetime.now(timezone.utc)
    await db.commit()
    r = await client.post(f"/runs/{rid}/stop", headers=A)
    assert r.status_code == 200 and r.json()["status"] == "finishing"
    run = await fresh(db, Run, uuid.UUID(rid))
    assert run.compute_end_at == run.compute_paused_at  # the hold is never billed
    [(_, msg)] = hub.commands
    assert isinstance(msg, StopRun) and msg.reason == "user"
    assert (await events_of(db, uuid.UUID(rid)))[-1].payload == {"status": "finishing", "reason": "user"}


async def test_run_dict_has_the_hold_time_and_none_of_the_job_fields(client, db, hub):
    rid = str(await _computer(db))
    run = await fresh(db, Run, uuid.UUID(rid))
    until = datetime(2026, 11, 19, 12, 10, tzinfo=timezone.utc)
    run.credit_hold_until = until
    await db.commit()
    got = (await client.get(f"/runs/{rid}", headers=A)).json()
    assert got["credit_hold_until"] == until.isoformat()
    retired = {"estimated_minutes", "rating", "rating_comment", "rating_survey", "friction", "continues_run_id", "continue_text", "challenge_id"}
    assert not retired & set(got)


# -- files -------------------------------------------------------------------------------------------


async def _bytes(*chunks):
    for c in chunks:
        yield c


async def test_files_list_and_download(client, db, hub):
    rid = str(await _computer(db))
    storage = get_storage()
    await storage.put(output_key(rid, "out/hello.txt"), _bytes(b"hel", b"lo"))
    await storage.put(video_key(rid), _bytes(b"\x00\x00\x00\x18ftyp"))
    run_uuid = uuid.UUID(rid)
    db.add_all(
        [
            RunFile(run_id=run_uuid, kind="output", path="out/hello.txt", size_bytes=5),
            RunFile(run_id=run_uuid, kind="video", path="video.mp4", size_bytes=8),
            RunFile(run_id=run_uuid, kind="output", path="gone.txt", size_bytes=1),  # row without a stored object
        ]
    )
    await db.commit()

    files = (await client.get(f"/runs/{rid}/files", headers=A)).json()
    assert sorted((f["kind"], f["path"], f["size_bytes"]) for f in files) == [
        ("output", "gone.txt", 1),
        ("output", "out/hello.txt", 5),
        ("video", "video.mp4", 8),
    ]

    # download links and the video player carry the user in the query
    r = await client.get(f"/runs/{rid}/files/output/out/hello.txt?dev_user=a@example.com")
    assert r.status_code == 200 and r.content == b"hello"
    assert r.headers["content-type"].startswith("text/plain")
    assert r.headers["content-disposition"].startswith("attachment") and "hello.txt" in r.headers["content-disposition"]
    r = await client.get(f"/runs/{rid}/files/video/video.mp4", headers=A)
    assert r.status_code == 200 and r.content == b"\x00\x00\x00\x18ftyp"
    assert r.headers["content-type"] == "video/mp4"
    assert r.headers["content-disposition"].startswith("inline")

    assert (await client.get(f"/runs/{rid}/files/output/gone.txt", headers=A)).status_code == 404
    assert (await client.get(f"/runs/{rid}/files/output/missing.txt", headers=A)).status_code == 404
    assert (await client.get(f"/runs/{rid}/files/output/out/%2E%2E/out/hello.txt", headers=A)).status_code == 404
    assert (await client.get(f"/runs/{rid}/files/secret/out/hello.txt", headers=A)).status_code == 404
    assert (await client.get(f"/runs/{rid}/files/output/out/hello.txt", headers=B)).status_code == 404


# -- websockets --------------------------------------------------------------------------------------


@pytest_asyncio.fixture
async def server(db, hub):
    """The app under uvicorn on a free port, with a fresh DB session per unit of work."""
    maker = async_sessionmaker(db.bind, expire_on_commit=False)

    async def _get_db():
        async with maker() as s:
            yield s

    app.dependency_overrides[get_db] = _get_db
    sock = socket.socket()
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
    srv = uvicorn.Server(uvicorn.Config(app, ws="wsproto", lifespan="off", log_level="warning", timeout_graceful_shutdown=2))
    task = asyncio.create_task(srv.serve(sockets=[sock]))
    while not srv.started:
        await asyncio.sleep(0.01)
    try:
        yield f"127.0.0.1:{port}", maker
    finally:
        srv.should_exit = True
        await task
        app.dependency_overrides.pop(get_db, None)


async def user_run(maker, email="a@example.com", status="running") -> Run:
    async with maker() as s:
        user = (await s.execute(select(User).where(User.email == email))).scalar_one_or_none()
        if user is None:
            user = User(id=uuid.uuid4(), email=email)
            s.add(user)
            await s.flush()
        host = Host(name=f"h-{uuid.uuid4().hex[:6]}", token_hash="x", total_slots=2, gpu_slots=0, online=True)
        s.add(host)
        await s.flush()
        run = Run(id=uuid.uuid4(), user_id=user.id, status=status, host_id=host.id)
        s.add(run)
        await s.commit()
        return run


async def computer_run(db, email="a@example.com", status="running") -> Run:
    """A `_computer` as a Run row detached from `db`, for the tests that use the server's own sessions."""
    run = await fresh(db, Run, await _computer(db, email, status))
    db.expunge(run)
    return run


async def add_event(maker, run, kind, payload):
    async with maker() as s:
        return await record_event(s, run, kind, payload)


async def recv_json(ws, timeout=5.0) -> dict:
    return json.loads(await asyncio.wait_for(ws.recv(), timeout))


async def test_events_ws_replays_then_streams(server, db, monkeypatch):
    addr, maker = server
    run = await computer_run(db)
    stored = [await add_event(maker, run, "text", {"text": f"t{i}"}) for i in range(3)]

    # An event recorded before the replay query is both stored and published: it must arrive once.
    # An event recorded right after the query is only published: it must not be lost.
    original = runs_mod._stored_events
    raced = {}

    async def racing(db, run_id):
        raced["dup"] = await add_event(maker, run, "text", {"text": "raced"})
        rows = await original(db, run_id)
        raced["gap"] = await add_event(maker, run, "text", {"text": "after query"})
        return rows

    monkeypatch.setattr(runs_mod, "_stored_events", racing)
    async with connect(f"ws://{addr}/runs/{run.id}/events?dev_user=a@example.com", proxy=None) as ws:
        got = [await recv_json(ws) for _ in range(5)]
        assert [e["id"] for e in got] == [e["id"] for e in stored] + [raced["dup"]["id"], raced["gap"]["id"]]
        assert got[0] == stored[0] and set(got[0]) == {"id", "run_id", "ts", "kind", "payload"}
        live = await add_event(maker, run, "status", {"status": "finishing", "reason": "user"})
        assert await recv_json(ws) == live
        with pytest.raises(TimeoutError):
            await recv_json(ws, timeout=0.3)  # neither raced event is sent a second time


async def test_events_ws_auth(server, db):
    addr, maker = server
    run = await computer_run(db)
    # Not another user's run: the handshake is refused.
    with pytest.raises(InvalidStatus):
        async with connect(f"ws://{addr}/runs/{run.id}/events?dev_user=b@example.com", proxy=None):
            pass
    # Not signed in: closed with 4401 so the web app can tell it from a missing run.
    async with connect(f"ws://{addr}/runs/{run.id}/events", proxy=None) as ws:
        with pytest.raises(ConnectionClosed) as e:
            await ws.recv()
    assert e.value.rcvd.code == 4401


async def test_live_ws_relays_and_closes_tunnel(server, db, hub):
    addr, maker = server
    run = await computer_run(db, status="user_control")
    async with connect(f"ws://{addr}/runs/{run.id}/live?dev_user=a@example.com", proxy=None) as ws:
        assert await asyncio.wait_for(ws.recv(), 5) == b"RFB 003.008\n"
    for _ in range(100):
        if hub.tunnels and hub.tunnels[0].closed:
            break
        await asyncio.sleep(0.01)
    [t] = hub.tunnels
    assert t.piped and t.closed

    ended = await computer_run(db, status="finishing")
    for url in [f"/runs/{ended.id}/live?dev_user=a@example.com", f"/runs/{run.id}/live?dev_user=b@example.com"]:
        with pytest.raises(InvalidStatus):
            async with connect(f"ws://{addr}{url}", proxy=None):
                pass
    assert len(hub.tunnels) == 1


async def test_live_ws_of_a_computer_for_your_own_agent_is_watched(server, db, hub, monkeypatch):
    """The owner's input on the shared desktop is noted for their Claude Code (api/desktop_activity.py)."""
    addr, maker = server
    watched = []

    class Recording(runs_mod.WatchedBrowser):
        def __init__(self, ws, run_id):
            super().__init__(ws, run_id)
            watched.append(run_id)

    monkeypatch.setattr(runs_mod, "WatchedBrowser", Recording)
    run = await computer_run(db)
    async with connect(f"ws://{addr}/runs/{run.id}/live?dev_user=a@example.com", proxy=None) as ws:
        assert await asyncio.wait_for(ws.recv(), 5) == b"RFB 003.008\n"
    assert watched == [str(run.id)]


async def test_live_ws_open_during_credit_hold_and_saving(server, db, hub):
    """F1: the user keeps watching the desktop while the run waits for credit or saves its work."""
    addr, maker = server
    for status in ("credit_hold", "saving"):
        run = await computer_run(db, status=status)
        async with connect(f"ws://{addr}/runs/{run.id}/live?dev_user=a@example.com", proxy=None) as ws:
            assert await asyncio.wait_for(ws.recv(), 5) == b"RFB 003.008\n"
    assert len(hub.tunnels) == 2


async def test_take_control_refused_during_credit_hold_and_saving(client, db, hub):
    """F1: the view stays on during the hold, but control does not pass to the user."""
    rid = str(await _computer(db))
    for status in ("credit_hold", "saving"):
        await set_status(db, rid, status)
        assert (await client.post(f"/runs/{rid}/take-control", headers=A)).status_code == 409
    assert hub.commands == []


async def test_stop_from_starting_fails_then_sends(client, db, hub):
    """M7: End in `starting` fails the run as user, records it, then sends a best-effort StopRun."""
    rid = str(await _computer(db, status="starting"))
    seen = []

    async def status_at_send(msg):
        seen.append((await fresh(db, Run, uuid.UUID(rid))).status)

    hub.on_command = status_at_send
    r = await client.post(f"/runs/{rid}/stop", headers=A)
    assert r.status_code == 200 and r.json()["status"] == "failed"
    [(_, msg)] = hub.commands
    assert isinstance(msg, StopRun) and msg.reason == "user" and msg.run_id == rid
    assert seen == ["failed"]
    run = await fresh(db, Run, uuid.UUID(rid))
    assert run.end_reason == "user"
    ev = (await events_of(db, uuid.UUID(rid)))[-1]
    assert ev.payload == {"status": "failed", "reason": "user"}


async def test_stop_from_starting_host_unreachable_still_fails(client, db, hub):
    rid = str(await _computer(db, status="starting"))
    hub.fail["stop_run"] = HostNotConnected("gone")
    r = await client.post(f"/runs/{rid}/stop", headers=A)
    assert r.status_code == 200 and r.json()["status"] == "failed"
    assert (await fresh(db, Run, uuid.UUID(rid))).status == "failed"


# -- cost and duration -------------------------------------------------------------------------------


def _no_money_keys(value) -> list[str]:
    """Every key in a nested response that names a price or an amount of money."""
    found = []
    if isinstance(value, dict):
        for k, v in value.items():
            if "usd" in k or "cost" in k or "price" in k:
                found.append(k)
            found += _no_money_keys(v)
    elif isinstance(value, list):
        for v in value:
            found += _no_money_keys(v)
    return found


async def test_run_responses_carry_no_prices(client, db, hub):
    rid = str(await _computer(db))
    assert _no_money_keys((await client.get(f"/runs/{rid}", headers=A)).json()) == []
    assert "unbilled_since" not in (await client.get(f"/runs/{rid}", headers=A)).json()


async def test_duration_null_while_live(client, db, hub):
    from datetime import datetime, timedelta, timezone

    rid = str(await _computer(db))
    run = await fresh(db, Run, uuid.UUID(rid))
    t0 = datetime(2026, 1, 1, tzinfo=timezone.utc)
    run.started_at = t0
    run.ended_at = None
    await db.commit()
    assert (await client.get(f"/runs/{rid}", headers=A)).json()["duration_s"] is None
    run.ended_at = t0 + timedelta(seconds=90.5)
    await db.commit()
    assert (await client.get(f"/runs/{rid}", headers=A)).json()["duration_s"] == 90.5


async def test_live_meter_fields(client, db, hub):
    """A live run shows its times and no price: nothing to count up."""
    from datetime import datetime, timezone

    rid = str(await _computer(db))
    run = await fresh(db, Run, uuid.UUID(rid))
    t0 = datetime(2026, 1, 1, tzinfo=timezone.utc)
    run.started_at = t0
    await db.commit()
    body = (await client.get(f"/runs/{rid}", headers=A)).json()
    assert body["started_at"] == t0.isoformat()
    assert body["duration_s"] is None
    assert not {"cost_usd", "compute_usd_per_hour", "unbilled_since"} & set(body)


# -- files added to a live run -----------------------------------------------------------------------


async def _own_file(db, email: str, path: str) -> None:
    uid = (await db.execute(select(User.id).where(User.email == email))).scalar_one()
    db.add(UserFile(user_id=uid, path=path, object_key=f"users/{uid}/blobs/{path}", size_bytes=1))
    await db.commit()


async def test_add_files_appends_inputs_sends_and_records(client, db, hub):
    rid = str(await _computer(db))
    await _own_file(db, "a@example.com", "pic.jpg")
    r = await client.post(f"/runs/{rid}/files", json={"paths": ["pic.jpg"]}, headers=A)
    assert r.status_code == 200, r.text
    assert r.json()["added"] == ["pic.jpg"]
    [(_, msg)] = hub.commands
    assert isinstance(msg, AddFiles) and msg.files == ["pic.jpg"] and msg.run_id == rid
    run = await fresh(db, Run, uuid.UUID(rid))
    assert "pic.jpg" in run.input_files
    assert run.last_activity_at is not None
    ev = (await events_of(db, uuid.UUID(rid)))[-1]
    assert (ev.kind, ev.payload) == ("files_added", {"paths": ["pic.jpg"]})


async def test_add_files_works_in_user_control(client, db, hub):
    rid = str(await _computer(db))
    await _own_file(db, "a@example.com", "pic.jpg")
    await set_status(db, rid, "user_control")
    r = await client.post(f"/runs/{rid}/files", json={"paths": ["pic.jpg"]}, headers=A)
    assert r.status_code == 200, r.text
    assert [type(m) for _, m in hub.commands] == [AddFiles]


async def test_add_files_resends_known_path(client, db, hub):
    rid = str(await _computer(db))
    await _own_file(db, "a@example.com", "pic.jpg")
    for _ in range(2):
        assert (await client.post(f"/runs/{rid}/files", json={"paths": ["pic.jpg"]}, headers=A)).status_code == 200
    assert [m.files for _, m in hub.commands] == [["pic.jpg"], ["pic.jpg"]]  # new content reaches the run
    assert (await fresh(db, Run, uuid.UUID(rid))).input_files.count("pic.jpg") == 1


async def test_add_files_refused_when_not_live(client, db, hub):
    rid = str(await _computer(db))
    await _own_file(db, "a@example.com", "pic.jpg")
    await set_status(db, rid, "done")
    r = await client.post(f"/runs/{rid}/files", json={"paths": ["pic.jpg"]}, headers=A)
    assert r.status_code == 409
    assert hub.commands == []


async def test_add_files_owner_only(client, db, hub):
    rid = str(await _computer(db))
    await client.get("/me", headers=B)  # creates the other user
    await _own_file(db, "b@example.com", "pic.jpg")
    assert (await client.post(f"/runs/{rid}/files", json={"paths": ["pic.jpg"]}, headers=B)).status_code == 404
    assert hub.commands == []


async def test_add_files_unknown_path_400(client, db, hub):
    rid = str(await _computer(db))
    await _own_file(db, "a@example.com", "pic.jpg")
    r = await client.post(f"/runs/{rid}/files", json={"paths": ["pic.jpg", "nope.jpg"]}, headers=A)
    assert r.status_code == 400 and "nope.jpg" in r.text
    assert hub.commands == []


async def test_add_files_needs_one_to_twenty_paths(client, db, hub):
    rid = str(await _computer(db))
    assert (await client.post(f"/runs/{rid}/files", json={"paths": []}, headers=A)).status_code == 422
    many = [f"f{i}.jpg" for i in range(21)]
    assert (await client.post(f"/runs/{rid}/files", json={"paths": many}, headers=A)).status_code == 422


async def test_add_files_host_error_502_rolls_back(client, db, hub):
    rid = str(await _computer(db))
    await _own_file(db, "a@example.com", "pic.jpg")
    before = list((await fresh(db, Run, uuid.UUID(rid))).input_files or [])
    hub.fail["add_files"] = HostNotConnected("gone")
    r = await client.post(f"/runs/{rid}/files", json={"paths": ["pic.jpg"]}, headers=A)
    assert r.status_code == 502
    assert list((await fresh(db, Run, uuid.UUID(rid))).input_files or []) == before
    assert "files_added" not in [e.kind for e in await events_of(db, uuid.UUID(rid))]


async def test_add_files_commits_inputs_before_sending(client, db, hub):
    """The host fetches each file through a route that reads input_files, as soon as the command arrives."""
    rid = str(await _computer(db))
    await _own_file(db, "a@example.com", "pic.jpg")
    maker = async_sessionmaker(db.bind, expire_on_commit=False)
    seen = []

    async def committed_inputs(msg):
        async with maker() as other:  # its own connection: sees only what is committed
            seen.append(list((await fresh(other, Run, uuid.UUID(rid))).input_files or []))

    hub.on_command = committed_inputs
    assert (await client.post(f"/runs/{rid}/files", json={"paths": ["pic.jpg"]}, headers=A)).status_code == 200
    assert seen and "pic.jpg" in seen[0]


async def test_add_files_clears_agent_finished(client, db, hub):
    rid = str(await _computer(db))
    await _own_file(db, "a@example.com", "pic.jpg")
    run = await fresh(db, Run, uuid.UUID(rid))
    run.agent_finished_at = datetime.now(timezone.utc)
    await db.commit()
    assert (await client.post(f"/runs/{rid}/files", json={"paths": ["pic.jpg"]}, headers=A)).status_code == 200
    assert (await fresh(db, Run, uuid.UUID(rid))).agent_finished_at is None  # the agent has new work


async def test_run_files_viewable(client, db, hub):
    rid = str(await _computer(db))
    run_uuid = uuid.UUID(rid)
    db.add_all(
        [
            RunFile(run_id=run_uuid, kind="output", path="price list.pdf", size_bytes=5),
            RunFile(run_id=run_uuid, kind="output", path="sheet.xlsx", size_bytes=5),
            RunFile(run_id=run_uuid, kind="output", path="notes.TXT", size_bytes=5),
        ]
    )
    await db.commit()
    files = (await client.get(f"/runs/{rid}/files", headers=A)).json()
    assert {f["path"]: f["viewable"] for f in files} == {"price list.pdf": True, "sheet.xlsx": False, "notes.TXT": True}


async def test_previews_are_listed_on_their_output_and_served_inline(client, db, hub, monkeypatch):
    from core.storage import preview_key

    monkeypatch.setattr(settings, "file_link_secret", "test-file-link-secret")

    rid = str(await _computer(db))
    storage = get_storage()
    run_uuid = uuid.UUID(rid)
    await storage.put(output_key(rid, "r.odt"), _bytes(b"doc"))
    await storage.put(preview_key(rid, "r.odt/thumb.png"), _bytes(b"PNG"))
    await storage.put(preview_key(rid, "r.odt/preview.pdf"), _bytes(b"%PDF"))
    await storage.put(preview_key(rid, "r.odt/evil.html"), _bytes(b"<script>"))
    db.add_all(
        [
            RunFile(run_id=run_uuid, kind="output", path="r.odt", size_bytes=3),
            RunFile(run_id=run_uuid, kind="preview", path="r.odt/thumb.png", size_bytes=3),
            RunFile(run_id=run_uuid, kind="preview", path="r.odt/preview.pdf", size_bytes=4),
            RunFile(run_id=run_uuid, kind="preview", path="r.odt/evil.html", size_bytes=8),
        ]
    )
    await db.commit()

    files = (await client.get(f"/runs/{rid}/files", headers=A)).json()
    assert [(f["kind"], f["path"]) for f in files] == [("output", "r.odt")]
    assert files[0]["preview"] == {"type": "pdf", "files": ["preview.pdf", "thumb.png"]}

    link = await client.post(f"/runs/{rid}/files/links", json={"kind": "preview", "path": "r.odt/thumb.png"}, headers=A)
    assert link.status_code == 200, link.text
    r = await client.get(link.json()["url"])
    assert r.status_code == 200 and r.content == b"PNG"
    assert r.headers["content-type"] == "image/png" and r.headers["content-disposition"].startswith("inline")
    r = await client.get(f"/runs/{rid}/files/preview/r.odt/preview.pdf", headers=A)
    assert r.headers["content-type"] == "application/pdf"
    assert (await client.get(f"/runs/{rid}/files/preview/r.odt/evil.html", headers=A)).status_code == 404
    assert (await client.get(f"/runs/{rid}/files/preview/r.odt/thumb.png", headers=B)).status_code == 404


def test_audio_plays_in_the_page():
    from api.routes.runs import viewable_type

    assert viewable_type("song.mp3") == "audio/mpeg"
    assert viewable_type("a.wav") == "audio/wav"
    assert viewable_type("a.ogg") == "audio/ogg"
    assert viewable_type("a.flac") == "audio/flac"
    assert viewable_type("a.m4a") == "audio/mp4"


async def test_launch_sends_only_the_run_config_keys(db, hub):
    """A row stored before the model catalog was retired starts: the host agent refuses unknown keys."""
    await add_host(db)
    user = await auth.user_for_email(db, "a@example.com")
    old = {"harness": "external", "hardware": "cpu", "model": "claude-sonnet-5.5", "reasoning": "high", "skills": []}
    run = Run(id=uuid.uuid4(), user_id=user.id, status="queued", config=old, task_text="t")
    db.add(run)
    await db.commit()
    host = (await db.execute(select(Host).where(Host.name == "h1"))).scalar_one()
    assert await runs_mod._launch(db, hub, run, host, 0) is not None
    [(_, msg)] = hub.commands
    assert msg.config == {"harness": "external", "hardware": "cpu"}
    assert (await fresh(db, Run, run.id)).config == old
