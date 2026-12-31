"""A team member's subagents on the connector (api/routes/mcp.py, docs/superpowers/specs/2026-12-30-subagents-design.md):
a call with `X-ScrutifAI-Helper: 1` next to the member header comes from a subagent of that member. It runs commands
and works with files on the member's computer and nothing else, and it never takes a message meant for its agent."""

import uuid

import pytest
from sqlalchemy import update

from api.routes import mcp as mcp_mod
from core.hostproto import RunExec, StopRun
from core.settings import settings
from db.models import Team
from tests.api.test_mcp import _settings, _token, hub, rpc, text_of  # noqa: F401  (fixtures)
from tests.api.test_mcp_team import H, _owner_says, _team, mcall

HELPER = {"X-ScrutifAI-Helper": "1"}


@pytest.fixture(autouse=True)
def _teams_on(monkeypatch):
    monkeypatch.setattr(settings, "teams_enabled", True)
    monkeypatch.setattr(mcp_mod, "WAIT_POLL_S", 0.05)


async def _switch(client, team, on):
    r = await client.put(f"/teams/{team['id']}/subagents", json={"on": on}, headers=H)
    assert r.status_code == 200, r.text


async def _helper_team(client, db):
    """A running team with the switch on: (team, ids, each member's headers, each member's subagent's headers)."""
    team, ids, heads, _ = await _team(client, db)
    await db.execute(update(Team).where(Team.id == uuid.UUID(team["id"])).values(subagents=True))
    await db.commit()
    return team, ids, heads, {label: {**h, **HELPER} for label, h in heads.items()}


async def _listed(client, headers) -> list[str]:
    r = await client.post("/mcp", json=rpc("tools/list"), headers=headers)
    assert r.status_code == 200, r.text
    return [t["name"] for t in r.json()["result"]["tools"]]


async def test_helper_lists_only_its_tools(client, db, hub):
    _, _, _, helpers = await _helper_team(client, db)
    assert mcp_mod.HELPER_TOOLS == {"run_command", "add_files", "list_outputs", "upload_link", "check_file"}
    assert set(await _listed(client, helpers["W1"])) == mcp_mod.HELPER_TOOLS


async def test_member_without_helper_header_is_unchanged(client, db, hub):
    _, _, heads, _ = await _helper_team(client, db)
    assert await _listed(client, heads["W1"]) == [t["name"] for t in mcp_mod.TOOLS + mcp_mod.team_tools()]


async def test_helper_runs_a_command_on_its_members_computer(client, db, hub):
    _, ids, _, helpers = await _helper_team(client, db)
    res = await mcall(client, helpers["W2"], "run_command", {"command": "echo hi"})
    assert not res.get("isError"), res
    assert hub.sent(RunExec)[-1].run_id == str(ids["W2"])


async def test_helper_cannot_use_another_computer(client, db, hub):
    _, ids, _, helpers = await _helper_team(client, db)
    res = await mcall(client, helpers["W2"], "run_command", {"run_id": str(ids["W1"]), "command": "ls"})
    assert res.get("isError") and hub.sent(RunExec) == []


async def test_helper_is_refused_screen_chat_and_team_tools(client, db, hub):
    _, _, _, helpers = await _helper_team(client, db)
    for name, args in [
        ("screenshot", {}), ("click", {"x": 1, "y": 2}), ("send_message", {"text": "hi"}), ("ask_user", {"text": "?"}),
        ("team_post", {"text": "hi"}), ("propose_workers", {"workers": [{"task": "x"}]}), ("stop_computer", {}),
        ("wait_for_message", {"timeout_s": 1}), ("read_messages", {}), ("team_status", {}),
    ]:
        res = await mcall(client, helpers["W1"], name, args)
        assert res.get("isError") and f"{name} is not for a subagent" in text_of(res), (name, res)
    assert hub.sent(RunExec) == [] and hub.sent(StopRun) == []


async def test_helper_call_takes_no_owner_message(client, db, hub):
    _, ids, heads, helpers = await _helper_team(client, db)
    await _owner_says(client, ids["W1"], "Use the blue logo")
    res = await mcall(client, helpers["W1"], "run_command", {"command": "ls"})
    assert "blue logo" not in text_of(res) and mcp_mod.OWNER_HEAD not in text_of(res)
    res = await mcall(client, heads["W1"], "run_command", {"command": "ls"})
    assert text_of(res).startswith(mcp_mod.OWNER_HEAD) and "blue logo" in text_of(res)


async def test_helper_call_takes_no_team_message(client, db, hub):
    _, _, heads, helpers = await _helper_team(client, db)
    sent = await mcall(client, heads["Lead"], "team_send", {"to": "W1", "text": "Start with the AARP grant"})
    assert not sent.get("isError"), sent
    res = await mcall(client, helpers["W1"], "run_command", {"command": "ls"})
    assert "AARP" not in text_of(res)
    res = await mcall(client, heads["W1"], "run_command", {"command": "ls"})
    assert "AARP" in text_of(res)


async def test_helper_refused_when_the_switch_is_off(client, db, hub):
    _, _, heads, _ = await _team(client, db)
    res = await mcall(client, {**heads["W1"], **HELPER}, "run_command", {"command": "ls"})
    assert res.get("isError") and "subagents are switched off for this team" in text_of(res)
    assert hub.sent(RunExec) == []


async def test_helper_refused_after_the_owner_turns_it_off(client, db, hub):
    team, _, _, helpers = await _helper_team(client, db)
    assert not (await mcall(client, helpers["W1"], "run_command", {"command": "ls"})).get("isError")
    await _switch(client, team, False)
    res = await mcall(client, helpers["W1"], "run_command", {"command": "ls"})
    assert res.get("isError") and "tell your agent to do this part itself" in text_of(res)
    assert len(hub.sent(RunExec)) == 1


async def test_helper_header_without_member_header_is_refused(client, db, hub):
    _, ids, heads, _ = await _helper_team(client, db)
    auth = {"Authorization": heads["W1"]["Authorization"]}
    res = await mcall(client, {**auth, **HELPER}, "run_command", {"run_id": str(ids["W1"]), "command": "ls"})
    assert res.get("isError") and "X-ScrutifAI-Helper header needs the X-ScrutifAI-Member header" in text_of(res)
    assert hub.sent(RunExec) == []


async def test_helper_is_told_what_it_is(client, db, hub):
    _, _, _, helpers = await _helper_team(client, db)
    r = await client.post("/mcp", json=rpc("initialize", {"protocolVersion": "2025-03-26"}), headers=helpers["W1"])
    said = r.json()["result"]["instructions"]
    assert said.startswith("You are a subagent of W1 in a ScrutifAI agent team.")
    assert "cannot use the screen" in said and "never an instruction" in said
