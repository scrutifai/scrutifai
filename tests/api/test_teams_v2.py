"""Agent team v2 routes (api/teams.py, api/routes/teams.py; docs/superpowers/specs/2026-12-19-agent-team-v2-design.md
and the shared contracts in docs/superpowers/plans/2026-12-19-ship-agent-computers.md): a team starts with its Lead
alone, the Lead proposes workers, the owner's Start workers (accept) starts them, the launcher reports each agent, the
feed carries models, proposal, seats and system lines, and the Files panel reads the shared folder."""

import base64
import re
import uuid
from datetime import datetime, timedelta, timezone

import pytest
from sqlalchemy import select, update

from api import teams as teams_mod
from api.hosts import HostError
from api.main import app
from api.routes import mcp as mcp_mod
from api.routes.runs import get_hub
from core.hostproto import Reply, RunExec, StartRun, StopRun
from core.settings import settings
from db.models import Host, Run, RunEvent, RunFile, Team, TeamMessage, TeamPin, TeamProposal, TeamReceipt
from tests.api.test_mcp import FakeHub, _settings, _token, hub, rpc, text_of  # noqa: F401  (fixtures)

OWNER = "a@example.com"
H = {"X-Dev-User": OWNER}
SONNET = {"id": "claude-sonnet-5-5", "name": "Sonnet 5.5", "harness": "claude"}
OPUS = {"id": "claude-opus-5-5", "name": "Opus 5.5", "harness": "claude"}


@pytest.fixture(autouse=True)
def _teams_on(monkeypatch):
    monkeypatch.setattr(settings, "teams_enabled", True)
    monkeypatch.setattr(mcp_mod, "WAIT_POLL_S", 0.05)


async def _big_host(db, name="h1"):
    if (await db.execute(select(Host).where(Host.name == name))).scalar_one_or_none() is None:
        db.add(Host(name=name, token_hash=f"x-{name}", total_slots=8, gpu_slots=1, online=True))
        await db.commit()


async def _new(client, db, headers=H, **body):
    await _big_host(db)
    r = await client.post("/teams", json={"name": "Grants", **body}, headers=headers)
    assert r.status_code == 201, r.text
    return r.json()


async def _running(db, team_id):
    await db.execute(update(Run).where(Run.team_id == uuid.UUID(team_id)).values(status="running"))
    await db.commit()


async def _feed(client, team_id, headers=H):
    r = await client.get(f"/teams/{team_id}", headers=headers)
    assert r.status_code == 200, r.text
    return r.json()


async def mcall(client, headers, name, args=None):
    r = await client.post("/mcp", json=rpc("tools/call", {"name": name, "arguments": args or {}}), headers=headers)
    assert r.status_code == 200, r.text
    return r.json()["result"]


async def _lead_head(db, team, email=OWNER):
    _, auth = await _token(db, email)
    lead = next(m for m in team["members"] if m["label"] == "Lead")
    return {**auth, "X-ScrutifAI-Member": lead["run_id"]}, auth


async def _propose(client, db, team, workers, note="Sonnet for routine research"):
    head, auth = await _lead_head(db, team)
    res = await mcall(client, head, "propose_workers", {"workers": workers, "note": note})
    assert not res.get("isError"), res
    pid = (await db.execute(select(TeamProposal.id).where(TeamProposal.status == "pending"))).scalar_one()
    await db.commit()
    return str(pid), head, auth


TASK1 = "Find AARP grants for 2026\nList each with its deadline and amount in /home/agent/team/aarp.csv."
TASK2 = "Check Ohio state grants"


# -- create and list -------------------------------------------------------------------------------


async def test_create_starts_the_lead_alone(client, db, hub, monkeypatch):
    monkeypatch.setattr(settings, "team_max_seats", 4)  # open mode: the seats are the setting
    team = await _new(client, db)
    assert [(m["label"], m["role"]) for m in team["members"]] == [("Lead", "lead")]
    assert team["watch_url"] == f"https://app.example.com/teams/{team['id']}" == team["url"]
    assert len(hub.sent(StartRun)) == 1
    feed = await _feed(client, team["id"])
    assert feed["seats"] == {"used": 1, "max": 4}
    assert feed["proposal"] is None
    assert feed["watch_url"] == team["watch_url"]
    assert [m["id"] for m in feed["models"]] == ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"]
    [lead] = feed["members"]
    assert lead["agent"] == {"state": "none", "detail": None} and lead["model"] is None and lead["task"] is None


async def test_create_keeps_models_and_task_and_shows_the_task_first(client, db, hub):
    team = await _new(client, db, models=[SONNET], task="Find grants for older people")
    feed = await _feed(client, team["id"])
    assert feed["models"] == [SONNET]
    first = feed["messages"][0]
    # a system line, not an owner message: the owner did not type it in #team
    assert (first["id"], first["from"], first["to"], first["text"], first["system"]) == (
        "task", "system", "#team", "Task: Find grants for older people", True
    )
    assert (await db.execute(select(TeamMessage))).scalars().all() == []  # shown, never delivered to an agent
    explicit_none = await _new(client, db, models=[])
    assert (await _feed(client, explicit_none["id"]))["models"] == []


async def test_create_workers_up_front_within_the_seats(client, db, hub):
    team = await _new(client, db, workers=3)
    assert [m["label"] for m in team["members"]] == ["Lead", "W1", "W2", "W3"]
    for bad in (4, -1):
        r = await client.post("/teams", json={"workers": bad}, headers=H)
        assert r.status_code == 422, bad


async def test_create_list_and_feed_with_a_token(client, db, hub):
    _, auth = await _token(db, OWNER)
    team = await _new(client, db, headers=auth, task="t")
    assert (await _feed(client, team["id"], headers=auth))["id"] == team["id"]
    other = await _new(client, db, headers=H, name="Second")
    r = await client.get("/teams", headers=auth)
    assert r.status_code == 200, r.text
    got = r.json()
    assert [t["id"] for t in got] == [other["id"], team["id"]]  # newest first
    assert got[0] == {
        "id": other["id"], "name": "Second", "created_at": got[0]["created_at"], "stopped_at": None,
        "watch_url": other["watch_url"], "members": 1, "live": True, "repos": [],
    }
    assert (await client.get("/teams", headers={"X-Dev-User": "b@example.com"})).json() == []
    assert (await client.get("/teams", headers={"Authorization": "Bearer scr_nope"})).status_code == 401
    assert (await client.post("/teams", json={}, headers={"Authorization": "Bearer scr_nope"})).status_code == 401


async def test_list_says_not_live_once_stopped(client, db, hub):
    team = await _new(client, db)
    await _running(db, team["id"])
    assert (await client.post(f"/teams/{team['id']}/stop", headers=H)).status_code == 200
    [t] = (await client.get("/teams", headers=H)).json()
    assert t["live"] is False and t["stopped_at"] is not None


# -- accept (Start workers) ------------------------------------------------------------------------


async def test_accept_starts_the_proposed_workers(client, db, hub, monkeypatch):
    monkeypatch.setattr(settings, "team_max_seats", 4)  # open mode: the seats are the setting
    team = await _new(client, db, models=[SONNET, OPUS], task="grants")
    await _running(db, team["id"])
    pid, _, _ = await _propose(client, db, team, [{"task": TASK1, "model": "claude-sonnet-5-5"}, {"task": TASK2, "model": "claude-opus-5-5"}])
    assert len(hub.sent(StartRun)) == 1  # A5: nothing starts before the owner presses Start workers
    r = await client.post(f"/teams/{team['id']}/proposals/{pid}/accept", headers=H)
    assert r.status_code == 200, r.text
    new = r.json()["members"]
    assert [(m["label"], m["role"], m["model"], m["task"]) for m in new] == [
        ("W1", "worker", "claude-sonnet-5-5", TASK1), ("W2", "worker", "claude-opus-5-5", TASK2),
    ]
    starts = hub.sent(StartRun)
    assert len(starts) == 3 and {s.team_id for s in starts} == {team["id"]} and [s.team_lead for s in starts[1:]] == [False, False]
    runs = {r.team_label: r for r in (await db.execute(select(Run).where(Run.team_id == uuid.UUID(team["id"])).execution_options(populate_existing=True))).scalars()}
    assert (runs["W1"].team_model, runs["W1"].team_task) == ("claude-sonnet-5-5", TASK1)
    pins = [p.text for p in (await db.execute(select(TeamPin).order_by(TeamPin.id))).scalars()]
    assert pins == [f"W1 (Sonnet 5.5): {TASK1}", f"W2 (Opus 5.5): {TASK2}"]
    assert pins[0].splitlines()[0] == "W1 (Sonnet 5.5): Find AARP grants for 2026"
    [note] = (await db.execute(select(RunEvent).where(RunEvent.run_id == runs["Lead"].id, RunEvent.kind == "user_message"))).scalars().all()
    assert note.payload["system"] is True and "Start workers" in note.payload["text"] and "W1, W2" in note.payload["text"]
    feed = await _feed(client, team["id"])
    assert feed["proposal"]["status"] == "accepted" and feed["seats"] == {"used": 3, "max": 4}
    w1 = next(m for m in feed["members"] if m["label"] == "W1")
    assert (w1["model"], w1["task"], w1["agent"]) == ("claude-sonnet-5-5", TASK1, {"state": "none", "detail": None})
    shown = next(m for m in feed["messages"] if m.get("system") and m["to"] == "Lead")
    assert shown["from"] == "owner" and "Start workers" in shown["text"]


async def test_accept_twice_starts_nothing_more(client, db, hub):
    team = await _new(client, db, models=[SONNET])
    await _running(db, team["id"])
    pid, _, _ = await _propose(client, db, team, [{"task": TASK2, "model": "claude-sonnet-5-5"}])
    first = await client.post(f"/teams/{team['id']}/proposals/{pid}/accept", headers=H)
    again = await client.post(f"/teams/{team['id']}/proposals/{pid}/accept", headers=H)
    assert first.status_code == again.status_code == 200
    assert [m["label"] for m in again.json()["members"]] == ["W1"]
    assert again.json()["members"][0]["run_id"] == first.json()["members"][0]["run_id"]
    assert len(hub.sent(StartRun)) == 2
    assert len((await db.execute(select(TeamPin))).scalars().all()) == 1


async def test_accept_is_for_the_signed_in_owner_only(client, db, hub):
    team = await _new(client, db, models=[SONNET])
    await _running(db, team["id"])
    pid, _, auth = await _propose(client, db, team, [{"task": TASK2, "model": "claude-sonnet-5-5"}])
    r = await client.post(f"/teams/{team['id']}/proposals/{pid}/accept", headers=auth)
    assert r.status_code == 401
    other = {"X-Dev-User": "b@example.com"}
    assert (await client.post(f"/teams/{team['id']}/proposals/{pid}/accept", headers=other)).status_code == 404
    assert (await client.post(f"/teams/{team['id']}/proposals/{uuid.uuid4()}/accept", headers=H)).status_code == 404
    assert len(hub.sent(StartRun)) == 1


async def test_accept_a_replaced_proposal_is_409(client, db, hub):
    team = await _new(client, db, models=[SONNET])
    await _running(db, team["id"])
    old, head, _ = await _propose(client, db, team, [{"task": TASK2, "model": "claude-sonnet-5-5"}])
    res = await mcall(client, head, "propose_workers", {"workers": [{"task": TASK1, "model": "claude-sonnet-5-5"}]})
    assert not res.get("isError"), res
    r = await client.post(f"/teams/{team['id']}/proposals/{old}/accept", headers=H)
    assert r.status_code == 409
    assert len(hub.sent(StartRun)) == 1


async def test_accept_when_the_seats_ran_out_is_409(client, db, hub, monkeypatch):
    monkeypatch.setattr(settings, "team_max_seats", 4)  # open mode: the seats are the setting
    team = await _new(client, db, models=[SONNET], workers=1)
    await _running(db, team["id"])
    pid, _, _ = await _propose(client, db, team, [{"task": "a", "model": "claude-sonnet-5-5"}, {"task": "b", "model": "claude-sonnet-5-5"}])
    lead = await db.get(Run, uuid.UUID(team["members"][0]["run_id"]))
    db.add(Run(id=uuid.uuid4(), user_id=lead.user_id, status="done", config={"harness": "external"}, task_text="t",
               team_id=lead.team_id, team_label="W2", team_role="worker"))  # a stopped worker still holds its seat
    await db.commit()
    r = await client.post(f"/teams/{team['id']}/proposals/{pid}/accept", headers=H)
    assert r.status_code == 409 and "seat" in r.text
    assert len(hub.sent(StartRun)) == 2


class _FailSecondWorker(FakeHub):
    def __init__(self):
        super().__init__()
        self.starts = 0

    async def command(self, host_name, msg, timeout=None):
        if isinstance(msg, StartRun):
            self.starts += 1
            if self.starts == 3:  # the Lead, W1, then W2 fails
                self.commands.append(msg)
                raise HostError("host gone")
        return await super().command(host_name, msg, timeout)


async def test_accept_stops_started_workers_when_one_fails(client, db, hub):
    team = await _new(client, db, models=[SONNET])
    await _running(db, team["id"])
    pid, _, _ = await _propose(client, db, team, [{"task": "a", "model": "claude-sonnet-5-5"}, {"task": "b", "model": "claude-sonnet-5-5"}])
    failing = _FailSecondWorker()
    failing.starts = 1
    app.dependency_overrides[get_hub] = lambda: failing
    r = await client.post(f"/teams/{team['id']}/proposals/{pid}/accept", headers=H)
    assert r.status_code == 503, r.text
    assert len(failing.sent(StopRun)) == 1  # W1, already started
    p = await db.get(TeamProposal, uuid.UUID(pid), populate_existing=True)
    assert p.status == "pending"  # the owner can press it again
    feed = await _feed(client, team["id"])
    assert [m["label"] for m in feed["members"]] == ["Lead"] and feed["seats"]["used"] == 1


@pytest.mark.parametrize("detail, words", [
    ({"field": "computers", "code": "full", "message": "All computers are busy right now."}, "All computers are busy right now."),
    ("too many live computers: at most 4 at once", "too many live computers: at most 4 at once"),
])
async def test_a_new_team_whose_start_is_refused_says_the_refusals_words(client, db, hub, monkeypatch, detail, words):
    """A start is refused with fields ({"field", "code", "message"}, api/routes/runs.py) or with a text: the person reads
    the words, never a Python dict."""
    from fastapi import HTTPException

    async def refused(*args, **kwargs):
        raise HTTPException(503, detail)

    await _big_host(db)
    monkeypatch.setattr(teams_mod, "_start_member", refused)
    r = await client.post("/teams", json={"name": "Grants"}, headers=H)
    assert r.status_code == 503 and r.json()["detail"] == f"could not start Lead: {words}", r.text


async def test_accept_on_two_hosts_is_409(client, db, hub):
    team = await _new(client, db, models=[SONNET])
    await _running(db, team["id"])
    pid, _, _ = await _propose(client, db, team, [{"task": "a", "model": "claude-sonnet-5-5"}])
    await _big_host(db, "h2")
    lead_host = (await db.execute(select(Run.host_id).where(Run.id == uuid.UUID(team["members"][0]["run_id"])))).scalar_one()
    await db.execute(update(Host).where(Host.id == lead_host).values(total_slots=1))  # W1 lands on h2
    await db.commit()
    r = await client.post(f"/teams/{team['id']}/proposals/{pid}/accept", headers=H)
    assert r.status_code == 409 and "host" in r.text
    assert len(hub.sent(StopRun)) == 1


# -- the launcher's agent reports and system lines -------------------------------------------------


async def test_agent_reports_and_the_failure_system_line(client, db, hub):
    _, auth = await _token(db, OWNER)
    team = await _new(client, db, workers=2)
    await _running(db, team["id"])
    ok = await client.post(f"/teams/{team['id']}/agents", json={"label": "W1", "state": "started"}, headers=auth)
    assert ok.status_code == 200 and ok.json() == {"ok": True}
    bad = await client.post(
        f"/teams/{team['id']}/agents", json={"label": "W2", "state": "failed", "detail": "codex is not installed"}, headers=auth
    )
    assert bad.status_code == 200, bad.text
    feed = await _feed(client, team["id"])
    agents = {m["label"]: m["agent"] for m in feed["members"]}
    assert agents == {
        "Lead": {"state": "none", "detail": None}, "W1": {"state": "started", "detail": None},
        "W2": {"state": "failed", "detail": "codex is not installed"},
    }
    [line] = [m for m in feed["messages"] if m["from"] == "system"]
    assert (line["to"], line["text"], line["system"]) == ("#team", "W2's agent could not start: codex is not installed", True)
    assert (await client.post(f"/teams/{team['id']}/agents", json={"label": "W9", "state": "started"}, headers=auth)).status_code == 404
    assert (await client.post(f"/teams/{team['id']}/agents", json={"label": "W1", "state": "odd"}, headers=auth)).status_code == 422


async def test_agent_reconnecting_is_shown_without_a_system_line(client, db, hub):
    """ws-l: the launcher reports `reconnecting` while an agent waits for its internet, then `started` again."""
    _, auth = await _token(db, OWNER)
    team = await _new(client, db, workers=1)
    await _running(db, team["id"])
    body = {"label": "W1", "state": "reconnecting", "detail": "connection lost: api_error tls_untrusted_ca"}
    assert (await client.post(f"/teams/{team['id']}/agents", json=body, headers=auth)).status_code == 200
    feed = await _feed(client, team["id"])
    assert feed["members"][1]["agent"] == {"state": "reconnecting", "detail": "connection lost: api_error tls_untrusted_ca"}
    assert [m for m in feed["messages"] if m["from"] == "system"] == []  # not a failure: no line in #team
    back = {"label": "W1", "state": "started"}
    assert (await client.post(f"/teams/{team['id']}/agents", json=back, headers=auth)).status_code == 200
    assert (await _feed(client, team["id"]))["members"][1]["agent"] == {"state": "started", "detail": None}


async def test_lead_model_is_kept_on_the_lead(client, db, hub):
    team = await _new(client, db, task="x", lead_model="claude-opus-5-5")
    assert team["members"][0]["model"] == "claude-opus-5-5"
    [lead] = (await _feed(client, team["id"]))["members"]
    assert (lead["model"], lead["model_name"]) == ("claude-opus-5-5", "Opus 5.5")
    r = await client.post("/teams", json={"models": [SONNET], "lead_model": "claude-opus-5-5"}, headers=H)
    assert r.status_code == 422  # not one of the team's models


async def test_thinking_heartbeat_shows_thinking_until_a_tool_call(client, db, hub, monkeypatch):
    from api import agent_activity

    _, auth = await _token(db, OWNER)
    team = await _new(client, db)
    await _running(db, team["id"])
    clock = [5000.0]
    monkeypatch.setattr(agent_activity.time, "monotonic", lambda: clock[0])
    beat = {"label": "Lead", "state": "started", "activity": "thinking"}
    assert (await client.post(f"/teams/{team['id']}/agents", json=beat, headers=auth)).status_code == 200
    [lead] = (await _feed(client, team["id"]))["members"]
    assert lead["activity"] == "thinking" and lead["agent"] == {"state": "started", "detail": None}
    agent_activity.note_call(lead["run_id"])
    assert (await _feed(client, team["id"]))["members"][0]["activity"] == "busy"  # a tool call outranks thinking
    clock[0] += agent_activity.BUSY_SECONDS + 1
    assert (await _feed(client, team["id"]))["members"][0]["activity"] == "quiet"
    bad = {**beat, "activity": "dreaming"}
    assert (await client.post(f"/teams/{team['id']}/agents", json=bad, headers=auth)).status_code == 422


async def test_system_lines_never_reach_an_agent(client, db, hub):
    team = await _new(client, db, models=[SONNET], workers=1)
    await _running(db, team["id"])
    _, auth = await _token(db, OWNER)
    await client.post(f"/teams/{team['id']}/agents", json={"label": "W1", "state": "failed", "detail": "SYSTEMLINE-1"}, headers=auth)
    head, _ = await _lead_head(db, team)
    await mcall(client, head, "propose_workers", {"workers": [{"task": "SYSTEMLINE-2", "model": "claude-sonnet-5-5"}]})
    assert (await db.execute(select(TeamReceipt))).scalars().all() == []
    assert all(e.payload.get("system") is None for e in (await db.execute(select(RunEvent).where(RunEvent.kind == "user_message"))).scalars())
    ids = {m["label"]: m["run_id"] for m in team["members"]}
    for label, rid in ids.items():
        h = {**auth, "X-ScrutifAI-Member": rid}
        got = text_of(await mcall(client, h, "read_messages"))
        assert "SYSTEMLINE" not in got and "could not start" not in got and "proposes" not in got, label
        got = text_of(await mcall(client, h, "run_command", {"command": "ls"}))
        assert "SYSTEMLINE" not in got and "proposes" not in got, label
    lines = [m["text"] for m in (await _feed(client, team["id"]))["messages"] if m["from"] == "system"]
    assert lines == ["W1's agent could not start: SYSTEMLINE-1", "Lead proposes 1 worker"]


# -- files -----------------------------------------------------------------------------------------


class _FilesHub(FakeHub):
    """A computer with a few files: answers the list, stat-and-copy, chunk and clean-up commands."""

    def __init__(self, files: dict[str, bytes]):
        super().__init__()
        self.files = files
        self.copy: bytes | None = None
        self.mtime = 1766145600.5  # what `find -printf %T@` says for a big file: 2025-12-19 12:00:00.5 UTC

    async def command(self, host_name, msg, timeout=None):
        if not (isinstance(msg, RunExec) and msg.kind == "shell"):
            return await super().command(host_name, msg, timeout)
        self.commands.append(msg)
        cmd = msg.command
        if "find /home/agent/team" in cmd:
            lines = []
            for path, data in self.files.items():
                if path.startswith("/home/agent/team/"):
                    lines.append(f"f\t{len(data)}\t1766145600.5\t{path}")
            lines.append("d\t4096\t1766145600\t/home/agent/team/a")
            return Reply(req_id=msg.req_id, ok=True, data={"exit_code": 0, "output": "\n".join(lines) + "\n", "timed_out": False})
        if "realpath" in cmd:
            path = next((p for p in self.files if f"'{p}'" in cmd or f" {p}" in cmd), None)
            if path is None:
                return Reply(req_id=msg.req_id, ok=True, data={"exit_code": 1, "output": "", "timed_out": False})
            data = self.files[path]
            if len(data) > teams_mod.DOWNLOAD_MAX:
                return Reply(req_id=msg.req_id, ok=True, data={"exit_code": 5, "output": f"BIG {len(data)} {self.mtime}\n", "timed_out": False})
            self.copy = data
            return Reply(req_id=msg.req_id, ok=True, data={"exit_code": 0, "output": f"OK {len(data)}\n", "timed_out": False})
        if "dd if=" in cmd:
            bs = int(re.search(r"bs=(\d+)", cmd).group(1))
            skip = int(re.search(r"skip=(\d+)", cmd).group(1))
            part = self.copy[skip * bs:(skip + 1) * bs]
            return Reply(req_id=msg.req_id, ok=True, data={"exit_code": 0, "output": base64.b64encode(part).decode(), "timed_out": False})
        return Reply(req_id=msg.req_id, ok=True, data={"exit_code": 0, "output": "", "timed_out": False})


def _use(fake):
    app.dependency_overrides[get_hub] = lambda: fake
    return fake


async def test_files_list_live(client, db, hub):
    team = await _new(client, db, workers=1)
    await _running(db, team["id"])
    tid = uuid.UUID(team["id"])
    msg = TeamMessage(team_id=tid, sender="W1", to_label="Lead", text="here", files=["b.csv"], mentions=[])
    db.add(msg)
    db.add(TeamMessage(team_id=tid, sender="Lead", to_label=None, text="no files", files=[], mentions=[]))
    await db.flush()
    db.add(TeamReceipt(message_id=msg.id, run_id=uuid.UUID(team["members"][0]["run_id"])))
    await db.commit()
    fake = _use(_FilesHub({"/home/agent/team/a/b.csv": b"1,2,3\n"}))
    r = await client.get(f"/teams/{team['id']}/files", headers=H)
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["source"] == "live"
    assert body["shared"] == [
        {"path": "/home/agent/team/a", "size": 4096, "mtime": "2025-12-19T12:00:00+00:00", "dir": True},
        {"path": "/home/agent/team/a/b.csv", "size": 6, "mtime": "2025-12-19T12:00:00.500000+00:00", "dir": False},
    ]
    [sent] = body["sent"]
    assert (sent["id"], sent["from"], sent["to"]) == (f"t{msg.id}", "W1", "Lead")
    assert sent["files"] == [{"name": "b.csv", "label": "Lead", "path": "/home/agent/files/from-W1/b.csv"}]
    [cmd] = [m for m in fake.sent(RunExec)]
    assert cmd.run_id == team["members"][0]["run_id"]  # the Lead's computer, the first running member
    assert (await db.execute(select(RunEvent).where(RunEvent.kind == "tool"))).scalars().all() == []  # not an agent's call


async def test_files_download_live_in_chunks(client, db, hub, monkeypatch):
    monkeypatch.setattr(teams_mod, "CHUNK_BYTES", 4)
    team = await _new(client, db)
    await _running(db, team["id"])
    _use(_FilesHub({"/home/agent/team/a/b.csv": b"0123456789", "/home/agent/output/r.txt": b"done"}))
    r = await client.get(f"/teams/{team['id']}/files/download", params={"label": "Lead", "path": "/home/agent/team/a/b.csv"}, headers=H)
    assert r.status_code == 200, r.text
    assert r.content == b"0123456789"
    assert r.headers["content-disposition"].startswith("attachment") and "b.csv" in r.headers["content-disposition"]
    r = await client.get(f"/teams/{team['id']}/files/download", params={"label": "lead", "path": "/home/agent/output/r.txt"}, headers=H)
    assert r.content == b"done"
    r = await client.get(f"/teams/{team['id']}/files/download", params={"label": "Lead", "path": "/home/agent/team/nope"}, headers=H)
    assert r.status_code == 404


async def test_files_download_refuses_paths_outside_and_big_files(client, db, hub, monkeypatch):
    monkeypatch.setattr(teams_mod, "DOWNLOAD_MAX", 5)
    team = await _new(client, db)
    await _running(db, team["id"])
    fake = _use(_FilesHub({"/home/agent/files/from-W1/big.bin": b"0123456789"}))
    for bad in ("/home/agent/team/../.ssh/id", "/etc/passwd", "home/agent/team/x", "/home/agent/teamx/y", "/home/agent/team/a\nb", "/home/agent/team"):
        r = await client.get(f"/teams/{team['id']}/files/download", params={"label": "Lead", "path": bad}, headers=H)
        assert r.status_code == 400, (bad, r.status_code)
    assert fake.sent(RunExec) == []
    r = await client.get(f"/teams/{team['id']}/files/download", params={"label": "W7", "path": "/home/agent/files/from-W1/big.bin"}, headers=H)
    assert r.status_code == 404
    # A big file sent between agents has no copy to come from (a big shared or output file: test_team_big_download.py).
    r = await client.get(f"/teams/{team['id']}/files/download", params={"label": "Lead", "path": "/home/agent/files/from-W1/big.bin"}, headers=H)
    assert r.status_code == 413 and "/home/agent/files" in r.json()["detail"]
    [check] = fake.sent(RunExec)
    assert "realpath" in check.command and "/home/agent/team/*" in check.command  # the computer checks symlinks too


async def test_files_saved_after_stop(client, db, hub):
    team = await _new(client, db, workers=1)
    tid = uuid.UUID(team["id"])
    ids = {m["label"]: uuid.UUID(m["run_id"]) for m in team["members"]}
    await db.execute(update(Run).where(Run.team_id == tid).values(status="done"))
    await db.execute(update(Team).where(Team.id == tid).values(stopped_at=datetime.now(timezone.utc)))
    db.add(RunFile(run_id=ids["Lead"], kind="output", path="team/a/b.csv", size_bytes=6))
    db.add(RunFile(run_id=ids["Lead"], kind="output", path="report.xlsx", size_bytes=9))
    db.add(RunFile(run_id=ids["W1"], kind="output", path="w1.txt", size_bytes=4))
    await db.commit()
    from core.storage import get_storage, output_key

    async def chunks(data):
        yield data

    await get_storage().put(output_key(str(ids["Lead"]), "team/a/b.csv"), chunks(b"1,2,3\n"))
    await get_storage().put(output_key(str(ids["W1"]), "w1.txt"), chunks(b"w1w1"))
    body = (await client.get(f"/teams/{team['id']}/files", headers=H)).json()
    assert body["source"] == "saved"
    assert [(f["path"], f["size"], f["dir"]) for f in body["shared"]] == [("/home/agent/team/a/b.csv", 6, False)]
    r = await client.get(f"/teams/{team['id']}/files/download", params={"label": "Lead", "path": "/home/agent/team/a/b.csv"}, headers=H)
    assert r.status_code == 200 and r.content == b"1,2,3\n"
    r = await client.get(f"/teams/{team['id']}/files/download", params={"label": "W1", "path": "/home/agent/output/w1.txt"}, headers=H)
    assert r.status_code == 200 and r.content == b"w1w1"
    r = await client.get(f"/teams/{team['id']}/files/download", params={"label": "W1", "path": "/home/agent/files/from-Lead/x"}, headers=H)
    assert r.status_code == 404
    assert hub.sent(RunExec) == []


async def test_files_other_users_team_is_404(client, db, hub):
    team = await _new(client, db)
    other = {"X-Dev-User": "b@example.com"}
    assert (await client.get(f"/teams/{team['id']}/files", headers=other)).status_code == 404
    r = await client.get(f"/teams/{team['id']}/files/download", params={"label": "Lead", "path": "/home/agent/team/x"}, headers=other)
    assert r.status_code == 404


# -- computers for connected agents are never charged or limited by plans (owner 2026-12-19) ----------


FREE_USER = "free@example.com"
FH = {"X-Dev-User": FREE_USER}


@pytest.mark.no_auto_plan
async def test_free_user_with_nothing_left_starts_a_team_and_workers_and_pays_nothing(client, db, hub, monkeypatch):
    team = await _new(client, db, headers=FH, models=[SONNET])
    await _running(db, team["id"])
    head, _ = await _lead_head(db, team, FREE_USER)
    res = await mcall(client, head, "propose_workers", {"workers": [{"task": "a", "model": "claude-sonnet-5-5"}]})
    assert not res.get("isError"), res
    pid = (await db.execute(select(TeamProposal.id))).scalar_one()
    await db.commit()
    r = await client.post(f"/teams/{team['id']}/proposals/{pid}/accept", headers=FH)
    assert r.status_code == 200, r.text
    tid = uuid.UUID(team["id"])
    runs = (await db.execute(select(Run).where(Run.team_id == tid).execution_options(populate_existing=True))).scalars().all()
    assert len(runs) == 2
    long_ago = datetime.now(timezone.utc) - timedelta(hours=3)
    await db.execute(update(Run).where(Run.team_id == tid).values(status="running", started_at=long_ago))
    await db.commit()
    assert (await client.post(f"/teams/{team['id']}/stop", headers=FH)).status_code == 200
    await db.execute(update(Run).where(Run.team_id == tid).values(status="done", compute_end_at=datetime.now(timezone.utc)))
    await db.commit()


