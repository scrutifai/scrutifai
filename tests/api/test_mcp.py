"""The Claude Code connector's MCP endpoint (api/routes/mcp.py): a personal `scr_` token only, stateless JSON-RPC, and
every run tool checks that the run is the token user's own, model-free (`external`) and running. The host hub is a
fake that records commands and answers RunExec with canned data."""

import asyncio
import uuid
from datetime import datetime, timezone

import pytest
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import create_async_engine

from api import auth
from api.main import app
from api.routes import mcp as mcp_mod
from api.routes.runs import get_hub
from core import apitokens
from core.hostproto import AddFiles, Reply, RunExec, StartRun, StopRun
from core.settings import settings
from core.storage import get_storage, output_key
from db.models import Host, Run, RunEvent, RunFile, Team, UserFile

SECRET = "test-file-link-secret"


class FakeHub:
    def __init__(self):
        self.commands: list = []
        self.timeouts: list = []
        self.data: dict | None = {"exit_code": 0, "output": "hello\n", "timed_out": False}
        self.error: str | None = None
        self.later: dict[type, str] = {}  # a command type -> the status its run moves to a moment later

    def connected(self, name):
        return True

    async def command(self, host_name, msg, timeout=None):
        self.commands.append(msg)
        self.timeouts.append(timeout)
        if type(msg) in self.later:
            asyncio.get_running_loop().create_task(_set_later(msg.run_id, self.later[type(msg)]))
        if isinstance(msg, RunExec):
            if self.error is not None:
                return Reply(req_id=msg.req_id, ok=False, error=self.error)
            return Reply(req_id=msg.req_id, ok=True, data=self.data)
        return Reply(req_id=msg.req_id, ok=True)

    def sent(self, kind):
        return [m for m in self.commands if isinstance(m, kind)]


async def _set_later(run_id: str, status: str) -> None:
    """What the host's report does: another session moves the run, a moment after the command."""
    await asyncio.sleep(0.2)
    engine = create_async_engine(settings.test_database_url)
    async with engine.begin() as conn:
        await conn.execute(update(Run).where(Run.id == uuid.UUID(run_id)).values(status=status))
    await engine.dispose()


@pytest.fixture
def hub():
    fake = FakeHub()
    app.dependency_overrides[get_hub] = lambda: fake
    yield fake
    app.dependency_overrides.pop(get_hub, None)


@pytest.fixture(autouse=True)
def _settings(monkeypatch, tmp_path):
    monkeypatch.setattr(settings, "dev_auth", True)
    monkeypatch.setattr(settings, "web_url", "https://app.example.com")
    monkeypatch.setattr(settings, "public_url", "http://cp.test:8000")
    monkeypatch.setattr(settings, "storage_dir", str(tmp_path / "storage"))
    monkeypatch.setattr(settings, "file_link_secret", SECRET)
    monkeypatch.setattr(mcp_mod, "START_WAIT_S", 0.0)
    monkeypatch.setattr(mcp_mod, "STOP_WAIT_S", 0.0)
    mcp_mod._calls.clear()


class _Made:
    """An id, kept apart from the ORM row: the routes share the test's session, and their rollbacks expire rows."""

    def __init__(self, id_):
        self.id = id_


async def _token(db, email="a@example.com"):
    user = await auth.user_for_email(db, email)
    _, token = await apitokens.create(db, user, "test")
    return _Made(user.id), {"Authorization": f"Bearer {token}"}


async def _host(db) -> Host:
    h = (await db.execute(select(Host).where(Host.name == "h1"))).scalar_one_or_none()
    if h is None:
        h = Host(name="h1", token_hash="x", total_slots=4, gpu_slots=1, online=True)
        db.add(h)
        await db.commit()
    return h


async def _run(db, user, status="running", harness="external") -> _Made:
    host = await _host(db)
    rid = uuid.uuid4()
    db.add(
        Run(
            id=rid, user_id=user.id, status=status, config={"harness": harness, "hardware": "cpu"},
            task_text="t", host_id=host.id, started_at=datetime.now(timezone.utc),
        )
    )
    await db.commit()
    return _Made(rid)


def rpc(method, params=None, id_=1):
    msg = {"jsonrpc": "2.0", "id": id_, "method": method}
    if params is not None:
        msg["params"] = params
    return msg


async def call(client, headers, name, args=None):
    r = await client.post("/mcp", json=rpc("tools/call", {"name": name, "arguments": args or {}}), headers=headers)
    assert r.status_code == 200, r.text
    return r.json()["result"]


def text_of(result) -> str:
    return "\n".join(c["text"] for c in result["content"] if c["type"] == "text")


# -- auth and protocol ---------------------------------------------------------------------------


async def test_needs_a_personal_token(client, db, hub):
    assert (await client.post("/mcp", json=rpc("ping"))).status_code == 401
    assert (await client.post("/mcp", json=rpc("ping"), headers={"X-Dev-User": "a@example.com"})).status_code == 401
    assert (await client.post("/mcp", json=rpc("ping"), headers={"Authorization": "Bearer scr_wrong"})).status_code == 401
    user, headers = await _token(db)
    assert (await client.post("/mcp", json=rpc("ping"), headers=headers)).status_code == 200
    row = (await apitokens.list_for(db, user.id))[0]
    await apitokens.revoke(db, user.id, row.id)
    assert (await client.post("/mcp", json=rpc("ping"), headers=headers)).status_code == 401


async def test_initialize_ping_and_notifications(client, db, hub):
    _, headers = await _token(db)
    r = await client.post("/mcp", json=rpc("initialize", {"protocolVersion": "2025-06-18", "capabilities": {}}), headers=headers)
    res = r.json()["result"]
    assert res["protocolVersion"] == "2025-06-18"
    assert res["capabilities"] == {"tools": {"listChanged": False}}
    assert res["serverInfo"]["name"] == "scrutifai"
    assert "/home/agent/output" in res["instructions"]
    r = await client.post("/mcp", json=rpc("initialize", {"protocolVersion": "1999-01-01"}), headers=headers)
    assert r.json()["result"]["protocolVersion"] == mcp_mod.LATEST
    assert (await client.post("/mcp", json=rpc("ping"), headers=headers)).json() == {"jsonrpc": "2.0", "id": 1, "result": {}}
    r = await client.post("/mcp", json={"jsonrpc": "2.0", "method": "notifications/initialized"}, headers=headers)
    assert r.status_code == 202 and r.content == b""
    r = await client.post("/mcp", json=rpc("nope"), headers=headers)
    assert r.json()["error"]["code"] == -32601
    r = await client.post("/mcp", content=b"{not json", headers={**headers, "Content-Type": "application/json"})
    assert r.json()["error"]["code"] == -32700
    assert (await client.get("/mcp", headers=headers)).status_code == 405


async def test_rate_limit(client, db, hub, monkeypatch):
    monkeypatch.setattr(mcp_mod, "RATE_PER_MIN", 2)
    _, headers = await _token(db)
    for _ in range(2):
        assert (await client.post("/mcp", json=rpc("ping"), headers=headers)).status_code == 200
    assert (await client.post("/mcp", json=rpc("ping"), headers=headers)).status_code == 429


async def test_tool_list(client, db, hub):
    _, headers = await _token(db)
    tools = {t["name"]: t for t in (await client.post("/mcp", json=rpc("tools/list"), headers=headers)).json()["result"]["tools"]}
    for name in ("upload_link", "start_computer", "run_command", "add_files", "stop_computer", "list_outputs", "list_computers"):
        assert name in tools
    for name in ("screenshot", "click", "type", "key", "batch", "elements", "open_app", "check_file", "wait_for"):
        assert name in tools
        assert "run_id" in tools[name]["inputSchema"]["required"]
    assert "finish" not in tools


# -- starting and the web app --------------------------------------------------------------------


async def test_start_computer_makes_a_model_free_run(client, db, hub, monkeypatch):
    monkeypatch.setattr(settings, "teams_enabled", False)  # a plain run (the team of one: test_mcp_team_v2.py)
    user, headers = await _token(db)
    await _host(db)
    db.add(UserFile(user_id=user.id, path="inbox/sales.xlsx", object_key="k", size_bytes=3))
    await db.commit()
    res = await call(client, headers, "start_computer", {"files": ["inbox/sales.xlsx"], "title": "Clean sales"})
    assert not res.get("isError"), res
    run = (await db.execute(select(Run).where(Run.user_id == user.id).execution_options(populate_existing=True))).scalar_one()
    assert run.config["harness"] == "external"
    assert run.title == "Clean sales"
    assert run.input_files == ["inbox/sales.xlsx"]
    start = hub.sent(StartRun)[0]
    assert start.gateway_token == ""  # nothing in the container can call a model
    assert start.snapshot_max_bytes == 0
    text = text_of(res)
    assert str(run.id) in text and f"https://app.example.com/runs/{run.id}" in text
    assert "/home/agent/output" in text


async def test_start_computer_bad_input(client, db, hub):
    _, headers = await _token(db)
    await _host(db)
    assert (await call(client, headers, "start_computer", {"hardware": "tpu"}))["isError"]
    assert (await call(client, headers, "start_computer", {"files": ["../x"]}))["isError"]
    res = await call(client, headers, "start_computer", {"files": ["missing.txt"]})
    assert res["isError"] and "missing.txt" in text_of(res)


# -- ownership checks ----------------------------------------------------------------------------


async def test_run_tools_refuse_other_peoples_runs(client, db, hub):
    _, headers = await _token(db, "a@example.com")
    other = await auth.user_for_email(db, "b@example.com")
    theirs = await _run(db, other)
    for name, args in [
        ("run_command", {"command": "ls"}),
        ("screenshot", {}),
        ("add_files", {"paths": ["a.txt"]}),
        ("stop_computer", {}),
        ("list_outputs", {}),
    ]:
        res = await call(client, headers, name, {"run_id": str(theirs.id), **args})
        assert res["isError"] and "no such computer" in text_of(res), name
    assert hub.commands == []
    res = await call(client, headers, "run_command", {"run_id": "not-a-uuid", "command": "ls"})
    assert res["isError"] and "no such computer" in text_of(res)


async def test_run_tools_refuse_model_runs(client, db, hub):
    user, headers = await _token(db)
    run = await _run(db, user, harness="opencode")
    res = await call(client, headers, "run_command", {"run_id": str(run.id), "command": "ls"})
    assert res["isError"] and "not a Claude Code computer" in text_of(res)
    res = await call(client, headers, "stop_computer", {"run_id": str(run.id)})
    assert res["isError"]
    assert hub.commands == []


@pytest.mark.parametrize("status, words", [("user_control", "has control"), ("starting", "starting"), ("done", "stopped")])
async def test_run_tools_need_a_running_computer(client, db, hub, status, words):
    user, headers = await _token(db)
    run = await _run(db, user, status=status)
    res = await call(client, headers, "click", {"run_id": str(run.id), "x": 1, "y": 2})
    assert res["isError"] and words in text_of(res)
    assert hub.sent(RunExec) == []


def test_owned_run_unit_messages():
    assert mcp_mod.status_problem("running") is None
    assert "has control" in mcp_mod.status_problem("user_control")
    assert "starting" in mcp_mod.status_problem("queued")
    assert "stopped" in mcp_mod.status_problem("rating_pending")


# -- relayed calls -------------------------------------------------------------------------------


async def test_run_command_relays_and_records(client, db, hub):
    user, headers = await _token(db)
    run = await _run(db, user)
    res = await call(client, headers, "run_command", {"run_id": str(run.id), "command": "echo hello", "timeout_s": 20})
    assert not res.get("isError"), res
    text = text_of(res)
    assert "exit code 0" in text and "hello" in text and "untrusted" in text
    sent = hub.sent(RunExec)[0]
    assert (sent.kind, sent.command, sent.timeout_s, sent.run_id) == ("shell", "echo hello", 20, str(run.id))
    assert hub.timeouts[-1] > 20
    events = (await db.execute(select(RunEvent).where(RunEvent.run_id == run.id, RunEvent.kind == "tool"))).scalars().all()
    assert events and events[-1].payload["name"] == "claude_code_run_command"
    fresh = await db.get(Run, run.id, populate_existing=True)
    assert fresh.last_activity_at is not None


async def test_run_command_timeout_is_capped(client, db, hub):
    user, headers = await _token(db)
    run = await _run(db, user)
    await call(client, headers, "run_command", {"run_id": str(run.id), "command": "x", "timeout_s": 999})
    assert hub.sent(RunExec)[0].timeout_s == mcp_mod.SHELL_MAX_S


async def test_desktop_tool_relays_with_screenshot(client, db, hub):
    user, headers = await _token(db)
    run = await _run(db, user)
    image = {"type": "image", "data": "QQ==", "mimeType": "image/jpeg"}
    hub.data = {"result": {"content": [image]}}
    res = await call(client, headers, "click", {"run_id": str(run.id), "x": 10, "y": 20})
    assert res["content"] == [image]
    sent = hub.sent(RunExec)[0]
    assert (sent.kind, sent.tool, sent.arguments) == ("desktop", "click", {"x": 10, "y": 20})


async def test_host_refusal_is_a_tool_error(client, db, hub):
    user, headers = await _token(db)
    run = await _run(db, user)
    hub.error = "the user has control of the desktop"
    res = await call(client, headers, "run_command", {"run_id": str(run.id), "command": "ls"})
    assert res["isError"] and "user has control" in text_of(res)


async def test_add_files(client, db, hub):
    user, headers = await _token(db)
    run = await _run(db, user)
    db.add(UserFile(user_id=user.id, path="a.txt", object_key="k", size_bytes=1))
    await db.commit()
    res = await call(client, headers, "add_files", {"run_id": str(run.id), "paths": ["a.txt"]})
    assert not res.get("isError"), res
    assert hub.sent(AddFiles)[0].files == ["a.txt"]
    said = text_of(res)
    assert said.startswith("Copying into /home/agent/files: a.txt.") and "when they are in" in said and "not there yet" in said
    assert "Added to" not in said  # the copy is not done yet when the tool answers
    res = await call(client, headers, "add_files", {"run_id": str(run.id), "paths": ["nope.txt"]})
    assert res["isError"] and "nope.txt" in text_of(res)


# -- files in and out ----------------------------------------------------------------------------


async def test_upload_link_works_with_curl_style_put(client, db, hub):
    user, headers = await _token(db)
    res = await call(client, headers, "upload_link", {"path": "inbox/sales.xlsx"})
    text = text_of(res)
    url = next(w.strip('"') for w in text.split() if w.strip('"').startswith("https://app.example.com/files/inbox/sales.xlsx?"))
    assert "m=put" in url and "curl -fsS -T" in text
    r = await client.put(url.removeprefix("https://app.example.com"), content=b"DATA")
    assert r.status_code == 200, r.text
    assert (await call(client, headers, "upload_link", {"path": "../x"}))["isError"]


async def test_the_link_of_a_stopped_computer_is_a_page_the_web_app_has(client, db, hub, monkeypatch):
    """A stopped computer's link is its team page, with or without an add-on: no web app has a run page."""
    user, headers = await _token(db)
    run = await _run(db, user, status="rating_pending")
    team = Team(user_id=user.id)
    db.add(team)
    await db.flush()
    await db.execute(update(Run).where(Run.id == run.id).values(team_id=team.id))
    await db.commit()
    monkeypatch.setattr(settings, "addon", None)
    text = text_of(await call(client, headers, "list_outputs", {"run_id": str(run.id)}))
    assert f"watch: https://app.example.com/teams/{team.id}" in text and "/runs/" not in text
    monkeypatch.setattr(settings, "addon", "hosted")
    text = text_of(await call(client, headers, "list_outputs", {"run_id": str(run.id)}))
    assert f"watch: https://app.example.com/teams/{team.id}" in text and "/runs/" not in text


async def test_stop_and_outputs(client, db, hub):
    user, headers = await _token(db)
    run = await _run(db, user)
    res = await call(client, headers, "stop_computer", {"run_id": str(run.id)})
    assert not res.get("isError"), res
    assert hub.sent(StopRun)[0].run_id == str(run.id)
    assert "list_outputs" in text_of(res)  # still saving: the wait is 0 in tests
    fresh = await db.get(Run, run.id, populate_existing=True)
    assert fresh.status == "finishing"

    fresh.status = "rating_pending"
    db.add(RunFile(run_id=run.id, kind="output", path="sales-clean.xlsx", size_bytes=10))
    db.add(RunFile(run_id=run.id, kind="video", path="video.mp4", size_bytes=10))
    await db.commit()
    res = await call(client, headers, "list_outputs", {"run_id": str(run.id)})
    text = text_of(res)
    assert "sales-clean.xlsx" in text and "video.mp4" not in text
    url = next(w.strip('"') for w in text.split() if w.strip('"').startswith(f"https://app.example.com/runs/{run.id}/files/output/"))
    assert 'curl -fL -o "sales-clean.xlsx"' in text
    async def body():
        yield b"XLSX"

    await get_storage().put(output_key(str(run.id), "sales-clean.xlsx"), body())
    r = await client.get(url.removeprefix("https://app.example.com"))  # no login: the signed link is enough
    assert r.status_code == 200 and r.content == b"XLSX"


async def test_list_computers_only_own_live_external(client, db, hub):
    user, headers = await _token(db)
    other = await auth.user_for_email(db, "b@example.com")
    mine = await _run(db, user)
    await _run(db, user, status="done")
    await _run(db, user, harness="opencode")
    await _run(db, other)
    text = text_of(await call(client, headers, "list_computers"))
    assert str(mine.id) in text
    assert text.count("run_id") == 1


async def test_start_waits_for_running_and_stop_waits_for_outputs(client, db, hub, monkeypatch):
    monkeypatch.setattr(mcp_mod, "START_WAIT_S", 10.0)
    monkeypatch.setattr(mcp_mod, "STOP_WAIT_S", 10.0)
    monkeypatch.setattr(mcp_mod, "POLL_S", 0.05)
    _, headers = await _token(db)
    await _host(db)
    hub.later = {StartRun: "running", StopRun: "rating_pending"}
    res = await call(client, headers, "start_computer", {})
    assert not res.get("isError"), res
    assert '"status": "running"' in text_of(res)
    rid = hub.sent(StartRun)[0].run_id
    res = await call(client, headers, "stop_computer", {"run_id": rid})
    assert not res.get("isError"), res
    text = text_of(res)
    assert "status: rating_pending" in text and "No outputs." in text


def test_every_listed_tool_has_labels():
    """Agent tools and their directories ask for a title and the read-only and destructive hints on every tool."""
    from api.routes import mcp

    listed = [*mcp.TOOLS, *mcp.TEAM_TOOLS, mcp.PROPOSE_TOOL, mcp.DELIVER_TOOL, mcp.START_TEAM_TOOL, mcp.START_AGAIN_TOOL]
    assert mcp.DESKTOP_TOOLS and {t["name"] for t in listed} == set(mcp.LABELS)
    for t in mcp._labelled(listed):
        hints = t["annotations"]
        assert t["title"] == hints["title"] and not (hints["readOnlyHint"] and hints["destructiveHint"])
    by_name = {t["name"]: t["annotations"] for t in mcp._labelled(listed)}
    assert by_name["screenshot"]["readOnlyHint"] and by_name["run_command"]["destructiveHint"]
    assert "annotations" not in mcp.TOOLS[0]  # the lists themselves are not changed
