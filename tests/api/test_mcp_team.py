"""Team members on the Claude Code connector (api/routes/mcp.py, design D7, D4, D10, D11): the `X-ScrutifAI-Member`
header says which team computer calls. Each member drives only its own computer (the Lead may look at a worker's
screen), teammate messages arrive after the owner's, pins are the Lead's, files are copied into the receiver's
/home/agent/files/from-<label>/, and the Lead reads a worker's chat without taking the owner's messages to it."""

import asyncio
import uuid

import pytest
from sqlalchemy import insert, select
from sqlalchemy.ext.asyncio import create_async_engine

from api import agent_activity
from api import teams as teams_mod
from api.routes import mcp as mcp_mod
from core.hostproto import RunExec, StopRun
from core.settings import settings
from db.models import Run, RunEvent, TeamMessage, TeamPin, TeamReceipt
from tests.api.test_mcp import _settings, _token, hub, rpc, text_of  # noqa: F401  (fixtures)
from tests.api.test_teams import OWNER, _all_running, _create, _ids

H = {"X-Dev-User": OWNER}


@pytest.fixture(autouse=True)
def _teams_on(monkeypatch):
    monkeypatch.setattr(settings, "teams_enabled", True)
    monkeypatch.setattr(mcp_mod, "WAIT_POLL_S", 0.05)


async def _team(client, db, workers=3):
    team = await _create(client, db, workers=workers)
    await _all_running(db, team["id"])
    _, auth = await _token(db, OWNER)
    ids = _ids(team)
    heads = {label: {**auth, "X-ScrutifAI-Member": str(rid)} for label, rid in ids.items()}
    return team, ids, heads, auth


async def mcall(client, headers, name, args=None):
    r = await client.post("/mcp", json=rpc("tools/call", {"name": name, "arguments": args or {}}), headers=headers)
    assert r.status_code == 200, r.text
    return r.json()["result"]


async def _owner_says(client, run_id, text):
    r = await client.post(f"/runs/{run_id}/messages", json={"text": text}, headers=H)
    assert r.status_code == 200, r.text


async def _user_messages(db, run_id):
    q = select(RunEvent).where(RunEvent.run_id == run_id, RunEvent.kind == "user_message").order_by(RunEvent.id)
    return (await db.execute(q.execution_options(populate_existing=True))).scalars().all()


def _shell(hub) -> list[tuple[str, str]]:
    return [(m.run_id, m.command) for m in hub.sent(RunExec) if m.kind == "shell"]


# -- who is who (D7, A1) -------------------------------------------------------------------------


async def test_worker_refused_on_lead_run(client, db, hub):
    _, ids, heads, _ = await _team(client, db)
    lead = str(ids["Lead"])
    for name, args in [
        ("run_command", {"command": "ls"}), ("click", {"x": 1, "y": 2}), ("screenshot", {}), ("stop_computer", {}),
        ("send_message", {"text": "hi"}), ("wait_for_message", {"timeout_s": 1}), ("read_messages", {}),
        ("add_files", {"paths": ["a.txt"]}), ("list_outputs", {}),
    ]:
        res = await mcall(client, heads["W1"], name, {"run_id": lead, **args})
        assert res.get("isError") and "W1" in text_of(res) and str(ids["W1"]) in text_of(res), name
    assert hub.sent(RunExec) == [] and hub.sent(StopRun) == []
    texts = (await db.execute(select(RunEvent).where(RunEvent.run_id == ids["Lead"], RunEvent.kind.in_(["text", "tool"])))).scalars().all()
    assert texts == []


async def test_run_tools_default_to_own_computer(client, db, hub):
    _, ids, heads, _ = await _team(client, db)
    res = await mcall(client, heads["W2"], "run_command", {"command": "echo hi"})
    assert not res.get("isError"), res
    assert hub.sent(RunExec)[-1].run_id == str(ids["W2"])


async def test_member_cannot_start_computer(client, db, hub):
    _, _, heads, _ = await _team(client, db)
    res = await mcall(client, heads["Lead"], "start_computer", {})
    assert res["isError"] and "cannot start" in text_of(res)


async def test_bad_member_header_refuses_everything(client, db, hub):
    _, ids, _, auth = await _team(client, db)
    _, other_auth = await _token(db, "b@example.com")
    solo = await _create_solo_run(db)
    for header in ["not-a-uuid", str(uuid.uuid4()), str(solo)]:
        h = {**auth, "X-ScrutifAI-Member": header}
        for name, args in [("list_computers", {}), ("run_command", {"run_id": str(ids["W1"]), "command": "ls"})]:
            res = await mcall(client, h, name, args)
            assert res.get("isError") and "X-ScrutifAI-Member" in text_of(res), (header, name)
    stranger = {**other_auth, "X-ScrutifAI-Member": str(ids["W1"])}  # someone else's token naming my W1
    assert (await mcall(client, stranger, "team_status"))["isError"]
    assert hub.sent(RunExec) == []


async def _create_solo_run(db) -> uuid.UUID:
    from api import auth as auth_mod
    from db.models import Host

    user = await auth_mod.user_for_email(db, OWNER)
    host = (await db.execute(select(Host))).scalars().first()
    rid = uuid.uuid4()
    db.add(Run(id=rid, user_id=user.id, status="running", config={"harness": "external", "hardware": "cpu"}, task_text="t", host_id=host.id))
    await db.commit()
    return rid


LEAD_BY_RUN = {"team_post", "team_send", "team_status", "worker_messages"}  # a Lead with no member header has these


async def _listed(client, headers) -> dict:
    listed = (await client.post("/mcp", json=rpc("tools/list"), headers=headers)).json()["result"]["tools"]
    return {t["name"]: t for t in listed}


async def test_without_a_header_the_lead_tools_are_listed_and_ask_for_the_lead_run(client, db, hub):
    """start_team's caller has no member header: it is the Lead by its run_id, so each of these tools must ask for it."""
    _, _, heads, auth = await _team(client, db)
    plain, member = await _listed(client, auth), await _listed(client, heads["W1"])
    assert LEAD_BY_RUN <= set(plain)
    for name in LEAD_BY_RUN:
        schema = plain[name]["inputSchema"]
        assert "lead_run_id" in schema["properties"]["run_id"]["description"], name
        assert schema["required"] == ["run_id", *member[name]["inputSchema"].get("required", [])], name
        assert "run_id" not in member[name]["inputSchema"]["properties"], name  # a member's own run is known
    # pins stay with the members: a proposal pins each worker's task by itself
    assert not {"team_pin", "team_unpin", "team_pins"} & set(plain)
    assert {"team_pin", "team_unpin", "team_pins"} <= set(member)
    res = await mcall(client, auth, "team_post", {"text": "hi"})
    assert res["isError"] and "run_id" in text_of(res)
    init = (await client.post("/mcp", json=rpc("initialize", {}), headers=heads["W1"])).json()["result"]["instructions"]
    assert "You are W1" in init and teams_mod.TEAM_HEAD in init


async def test_the_lead_tools_are_not_listed_where_teams_are_off(client, db, hub, monkeypatch):
    _, _, _, auth = await _team(client, db)
    monkeypatch.setattr(settings, "teams_enabled", False)
    assert not LEAD_BY_RUN & set(await _listed(client, auth))


async def test_a_lead_without_a_header_writes_to_its_workers_and_reads_them(client, db, hub):
    """The whole way with listed tools only: post to all, write to one, read its chat and the team's status."""
    _, ids, heads, auth = await _team(client, db, workers=2)
    listed, lead = await _listed(client, auth), {"run_id": str(ids["Lead"])}

    async def use(name, args):
        assert name in listed, name
        res = await mcall(client, auth, name, {**lead, **args})
        assert not res.get("isError"), text_of(res)
        return text_of(res)

    assert "W1, W2" in await use("team_post", {"text": "Prices in pounds, @W1 @W2"})
    assert "private" in await use("team_send", {"to": "W2", "text": "Your table is in euros: change it"})
    w1 = text_of(await mcall(client, heads["W1"], "wait_for_message", {"timeout_s": 1}))
    w2 = text_of(await mcall(client, heads["W2"], "wait_for_message", {"timeout_s": 1}))
    assert "Prices in pounds" in w1 and "euros" not in w1
    assert "Prices in pounds" in w2 and "change it" in w2
    await mcall(client, heads["W2"], "team_send", {"to": "Lead", "text": "Done, in pounds now"})
    assert "Done, in pounds now" in await use("team_status", {})  # a worker's answer comes with any of these calls
    assert "change it" in await use("worker_messages", {"label": "W2"})


async def test_without_a_header_only_the_owners_own_lead_run_counts(client, db, hub):
    _, ids, heads, auth = await _team(client, db, workers=1)
    _, stranger = await _token(db, "b@example.com")
    for head, run in [(stranger, ids["Lead"]), (auth, ids["W1"]), (auth, uuid.uuid4()), (auth, "no-uuid")]:
        for name, args in [("team_post", {"text": "x"}), ("team_send", {"to": "W1", "text": "x"}), ("team_status", {}),
                           ("worker_messages", {"label": "W1"})]:
            res = await mcall(client, head, name, {"run_id": str(run), **args})
            assert res.get("isError") and "lead" in text_of(res).lower(), (name, run)
    assert "No message yet" in text_of(await mcall(client, heads["W1"], "wait_for_message", {"timeout_s": 1}))


async def test_the_plain_instructions_say_how_a_lead_reaches_its_workers(client, db, hub):
    _, auth = await _token(db, OWNER)
    init = (await client.post("/mcp", json=rpc("initialize", {}), headers=auth)).json()["result"]["instructions"]
    for name in LEAD_BY_RUN:
        assert name in init, name
    assert "send_message reaches only the owner" in init


async def test_rate_limit_per_member(client, db, hub, monkeypatch):
    _, _, heads, _ = await _team(client, db)
    monkeypatch.setattr(mcp_mod, "RATE_PER_MIN", 2)
    for _ in range(2):
        assert (await client.post("/mcp", json=rpc("ping"), headers=heads["W1"])).status_code == 200
    assert (await client.post("/mcp", json=rpc("ping"), headers=heads["W1"])).status_code == 429
    assert (await client.post("/mcp", json=rpc("ping"), headers=heads["W2"])).status_code == 200


async def test_a_set_team_limit_is_shared_by_all_members_of_one_token(client, db, hub, monkeypatch):
    _, _, heads, _ = await _team(client, db)
    monkeypatch.setattr(settings, "team_calls_per_minute", 3)
    mcp_mod._calls.clear()
    for who in ("W1", "W1", "W2"):
        assert (await client.post("/mcp", json=rpc("ping"), headers=heads[who])).status_code == 200
    assert (await client.post("/mcp", json=rpc("ping"), headers=heads["W2"])).status_code == 429
    assert (await client.post("/mcp", json=rpc("ping"), headers=heads["Lead"])).status_code == 429


async def test_no_team_limit_leaves_each_member_its_own(client, db, hub, monkeypatch):
    _, _, heads, _ = await _team(client, db)
    monkeypatch.setattr(settings, "team_calls_per_minute", 0)  # the default
    monkeypatch.setattr(mcp_mod, "RATE_PER_MIN", 2)
    mcp_mod._calls.clear()
    for who in ("W1", "W2", "Lead"):
        for _ in range(2):
            assert (await client.post("/mcp", json=rpc("ping"), headers=heads[who])).status_code == 200
        assert (await client.post("/mcp", json=rpc("ping"), headers=heads[who])).status_code == 429


# -- the Lead watches (D11, A2) -------------------------------------------------------------------


async def test_lead_screenshots_worker(client, db, hub):
    _, ids, heads, _ = await _team(client, db)
    image = {"type": "image", "data": "QQ==", "mimeType": "image/jpeg"}
    hub.data = {"result": {"content": [image]}}
    for name in ("screenshot", "zoom"):
        res = await mcall(client, heads["Lead"], name, {"run_id": str(ids["W2"])})
        assert not res.get("isError"), res
        assert hub.sent(RunExec)[-1].run_id == str(ids["W2"])
    res = await mcall(client, heads["Lead"], "click", {"run_id": str(ids["W2"]), "x": 1, "y": 1})
    assert res["isError"]  # read-only: never clicks on a worker


async def test_lead_reads_worker_without_taking_owner_messages(client, db, hub):
    _, ids, heads, _ = await _team(client, db)
    hub.data = {"result": {"content": [{"type": "image", "data": "QQ==", "mimeType": "image/jpeg"}]}}
    await _owner_says(client, ids["W1"], "W1: use the 2026 list")
    db.add(TeamMessage(team_id=(await db.get(Run, ids["W1"])).team_id, sender="W1", to_label="Lead", text="halfway", files=[], mentions=[]))
    await db.commit()
    res = await mcall(client, heads["Lead"], "worker_messages", {"label": "W1"})
    assert not res.get("isError"), res
    assert "use the 2026 list" in text_of(res) and "halfway" in text_of(res) and "not you" in text_of(res)
    res = await mcall(client, heads["Lead"], "screenshot", {"run_id": str(ids["W1"])})
    assert mcp_mod.OWNER_HEAD not in text_of(res)
    [ev] = await _user_messages(db, ids["W1"])
    assert "delivered_at" not in ev.payload
    res = await mcall(client, heads["W1"], "read_messages")
    assert "use the 2026 list" in text_of(res)
    assert (await mcall(client, heads["W1"], "worker_messages", {"label": "W2"}))["isError"]  # Lead only


# -- messages (D4) --------------------------------------------------------------------------------


async def test_team_post_reaches_others_after_owner_block(client, db, hub):
    _, ids, heads, _ = await _team(client, db)
    res = await mcall(client, heads["Lead"], "team_post", {"text": "Plan: @W2 takes Ohio"})
    assert not res.get("isError"), res
    await _owner_says(client, ids["W2"], "be quick")
    res = await mcall(client, heads["W2"], "run_command", {"command": "ls"})
    parts = [c["text"] for c in res["content"] if c["type"] == "text"]
    assert parts[0].startswith(mcp_mod.OWNER_HEAD) and "be quick" in parts[0]
    assert parts[1].startswith(teams_mod.TEAM_HEAD) and "Lead in #team (asks you to act): Plan: @W2 takes Ohio" in parts[1]
    res = await mcall(client, heads["W1"], "read_messages")
    assert "Lead in #team: Plan" in text_of(res) and "asks you" not in text_of(res)
    lead = await mcall(client, heads["Lead"], "read_messages")
    assert "Plan" not in text_of(lead)  # not back to the sender
    again = await mcall(client, heads["W2"], "run_command", {"command": "ls"})
    assert teams_mod.TEAM_HEAD not in text_of(again)


async def test_team_send_private_and_mentions(client, db, hub):
    _, ids, heads, _ = await _team(client, db)
    res = await mcall(client, heads["W1"], "team_send", {"to": "lead", "text": "AARP done"})
    assert not res.get("isError") and "Lead" in text_of(res)
    [msg] = (await db.execute(select(TeamMessage))).scalars().all()
    assert (msg.sender, msg.to_label) == ("W1", "Lead")
    receipts = (await db.execute(select(TeamReceipt))).scalars().all()
    assert [r.run_id for r in receipts] == [ids["Lead"]]
    assert "W1 to you (private): AARP done" in text_of(await mcall(client, heads["Lead"], "read_messages"))
    assert (await mcall(client, heads["W1"], "team_send", {"to": "W1", "text": "me"}))["isError"]
    assert (await mcall(client, heads["W1"], "team_send", {"to": "W9", "text": "x"}))["isError"]
    assert (await mcall(client, heads["W1"], "team_post", {"text": "x" * 4001}))["isError"]


async def test_send_to_stopped_member_refused(client, db, hub):
    _, ids, heads, _ = await _team(client, db)
    w3 = await db.get(Run, ids["W3"])
    w3.status = "done"
    await db.commit()
    res = await mcall(client, heads["Lead"], "team_send", {"to": "W3", "text": "hi"})
    assert res["isError"] and "stopped" in text_of(res)
    res = await mcall(client, heads["Lead"], "team_post", {"text": "all"})
    assert not res.get("isError")
    receipts = (await db.execute(select(TeamReceipt))).scalars().all()
    assert sorted(str(r.run_id) for r in receipts) == sorted([str(ids["W1"]), str(ids["W2"])])


async def test_pins_lead_only(client, db, hub):
    _, _, heads, _ = await _team(client, db)
    assert (await mcall(client, heads["W1"], "team_pin", {"text": "my plan"}))["isError"]
    res = await mcall(client, heads["Lead"], "team_pin", {"text": "Plan: 1. AARP (W1)"})
    assert not res.get("isError")
    [pin] = (await db.execute(select(TeamPin))).scalars().all()
    assert "Plan: 1. AARP (W1)" in text_of(await mcall(client, heads["W2"], "team_pins"))
    assert (await mcall(client, heads["W1"], "team_unpin", {"pin_id": pin.id}))["isError"]
    assert not (await mcall(client, heads["Lead"], "team_unpin", {"pin_id": pin.id})).get("isError")
    assert "No pins" in text_of(await mcall(client, heads["W2"], "team_pins"))
    assert (await mcall(client, heads["Lead"], "team_unpin", {"pin_id": pin.id}))["isError"]


async def test_team_files_copied_into_from_folder(client, db, hub):
    _, ids, heads, _ = await _team(client, db)
    res = await mcall(client, heads["W1"], "team_send", {"to": "Lead", "text": "here", "files": ["output/a.xlsx", "/home/agent/b.png"]})
    assert not res.get("isError"), res
    shells = _shell(hub)
    assert shells[0][0] == str(ids["W1"])
    assert "/home/agent/team/.scrutifai-transfer/" in shells[0][1]
    assert "/home/agent/output/a.xlsx" in shells[0][1] and "/home/agent/b.png" in shells[0][1]
    assert shells[1][0] == str(ids["Lead"]) and "/home/agent/files/from-W1" in shells[1][1]
    assert shells[2][0] == str(ids["W1"]) and "rm -rf" in shells[2][1]
    [msg] = (await db.execute(select(TeamMessage))).scalars().all()
    assert msg.files == ["a.xlsx", "b.png"]
    got = text_of(await mcall(client, heads["Lead"], "read_messages"))
    assert "Files from W1 in /home/agent/files/from-W1/: a.xlsx, b.png" in got
    for bad in (["../../etc/passwd"], ["/etc/passwd"], ["a/x.txt", "b/x.txt"]):
        assert (await mcall(client, heads["W1"], "team_post", {"text": "x", "files": bad}))["isError"], bad


async def test_team_files_sender_copy_fails_nothing_stored(client, db, hub):
    _, _, heads, _ = await _team(client, db)
    hub.data = {"exit_code": 1, "output": "cp: cannot stat 'x': No such file", "timed_out": False}
    res = await mcall(client, heads["W1"], "team_post", {"text": "x", "files": ["x"]})
    assert res["isError"] and "No such file" in text_of(res)
    assert (await db.execute(select(TeamMessage))).scalars().all() == []


async def _teammate_writes_later(team_id: uuid.UUID, to_run: uuid.UUID, text: str, delay: float) -> None:
    """The Lead's team_send, from another session (the test's own session serves the waiting request)."""
    await asyncio.sleep(delay)
    engine = create_async_engine(settings.test_database_url)
    async with engine.begin() as conn:
        mid = (
            await conn.execute(
                insert(TeamMessage).values(team_id=team_id, sender="Lead", to_label="W2", text=text, files=[], mentions=[])
                .returning(TeamMessage.id)
            )
        ).scalar_one()
        await conn.execute(insert(TeamReceipt).values(message_id=mid, run_id=to_run))
    await engine.dispose()


async def test_wait_returns_on_teammate_message(client, db, hub):
    team, ids, heads, _ = await _team(client, db)
    task = asyncio.create_task(_teammate_writes_later(uuid.UUID(team["id"]), ids["W2"], "start now", 0.3))
    res = await mcall(client, heads["W2"], "wait_for_message", {"timeout_s": 5})
    await task
    assert "start now" in text_of(res)


async def test_activity_busy_and_waiting(client, db, hub):
    team, ids, heads, _ = await _team(client, db)
    await mcall(client, heads["W1"], "team_status")
    assert agent_activity.state(ids["W1"]) == "busy"
    seen = []

    async def look():
        await asyncio.sleep(0.3)
        seen.append(agent_activity.state(ids["W3"]))

    probe = asyncio.create_task(look())
    await mcall(client, heads["W3"], "wait_for_message", {"timeout_s": 1})
    await probe
    assert seen == ["waiting"]
    assert agent_activity.state(ids["W3"]) != "waiting"
    agent_activity.begin_wait(ids["W2"])
    try:
        feed = (await client.get(f"/teams/{team['id']}", headers=H)).json()
    finally:
        agent_activity.end_wait(ids["W2"])
    assert {m["label"]: m["activity"] for m in feed["members"]} == {"Lead": "quiet", "W1": "busy", "W2": "waiting", "W3": "quiet"}
    status = text_of(await mcall(client, heads["Lead"], "team_status"))
    assert str(ids["W2"]) in status and "W3" in status


async def test_lead_post_with_nobody_running_goes_to_owner_directly(client, db, hub):
    team, ids, heads, _ = await _team(client, db)
    await mcall(client, heads["Lead"], "team_post", {"text": "Final summary: done"})  # workers running: stays a post
    feed = (await client.get(f"/teams/{team['id']}", headers=H)).json()
    assert [m for m in feed["messages"] if m["to"] == "owner"] == []
    for label in ("W1", "W2", "W3"):
        (await db.get(Run, ids[label])).status = "done"
    await db.commit()
    res = await mcall(client, heads["Lead"], "team_post", {"text": "All finished"})
    assert not res.get("isError") and "direct message" in text_of(res)
    feed = (await client.get(f"/teams/{team['id']}", headers=H)).json()
    got = [(m["from"], m["to"], m["text"]) for m in feed["messages"] if m["text"] == "All finished"]
    assert sorted(got) == [("Lead", "#team", "All finished"), ("Lead", "owner", "All finished")]
