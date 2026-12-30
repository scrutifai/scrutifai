"""Agent teams on the prototype (api/routes/teams.py, api/teams.py): POST /teams starts a Lead and workers as ordinary
Claude Code runs with the team's id, GET /teams/{id} is the team page's feed, the owner can write in #team, and stopping
the team stops the workers first, then the Lead. The host hub is the fake from tests/api/test_mcp.py."""

import uuid
from datetime import datetime, timezone

import pytest
from sqlalchemy import select, update

from api import teams as teams_mod
from api.routes import mcp as mcp_mod
from core.hostproto import StartRun, StopRun
from core.settings import settings
from db.models import Host, Run, RunEvent, Team, TeamMessage, TeamReceipt
from tests.api.test_mcp import _settings, _token, call, hub, text_of  # noqa: F401  (fixtures)

OWNER = "a@example.com"
H = {"X-Dev-User": OWNER}


@pytest.fixture(autouse=True)
def _teams_on(monkeypatch):
    monkeypatch.setattr(settings, "teams_enabled", True)


async def _big_host(db):
    if (await db.execute(select(Host).where(Host.name == "h1"))).scalar_one_or_none() is None:
        db.add(Host(name="h1", token_hash="x", total_slots=8, gpu_slots=1, online=True))
        await db.commit()


async def _create(client, db, workers=3, name="Grants"):
    await _big_host(db)
    r = await client.post("/teams", json={"name": name, "workers": workers}, headers=H)
    assert r.status_code == 201, r.text
    return r.json()


async def _all_running(db, team_id):
    await db.execute(update(Run).where(Run.team_id == uuid.UUID(team_id)).values(status="running"))
    await db.commit()


def _ids(team) -> dict[str, uuid.UUID]:
    return {m["label"]: uuid.UUID(m["run_id"]) for m in team["members"]}


async def test_create_team_starts_lead_and_workers(client, db, hub):
    team = await _create(client, db)
    assert [(m["label"], m["role"]) for m in team["members"]] == [
        ("Lead", "lead"), ("W1", "worker"), ("W2", "worker"), ("W3", "worker"),
    ]
    assert team["url"] == f"https://app.example.com/teams/{team['id']}"
    starts = hub.sent(StartRun)
    assert len(starts) == 4
    assert {s.team_id for s in starts} == {team["id"]}
    assert [s.team_lead for s in starts] == [True, False, False, False]
    assert all(s.gateway_token == "" and s.config["harness"] == "external" for s in starts)
    runs = (await db.execute(select(Run).where(Run.team_id == uuid.UUID(team["id"])))).scalars().all()
    assert sorted(r.team_label for r in runs) == ["Lead", "W1", "W2", "W3"]
    assert {r.title for r in runs} >= {"Grants: Lead", "Grants: W3"}


async def test_workers_param_not_hardcoded(client, db, hub):
    team = await _create(client, db, workers=1)
    assert [m["label"] for m in team["members"]] == ["Lead", "W1"]


async def test_teams_off_is_404(client, db, hub, monkeypatch):
    team = await _create(client, db)
    monkeypatch.setattr(settings, "teams_enabled", False)
    assert (await client.post("/teams", json={}, headers=H)).status_code == 404
    assert (await client.get(f"/teams/{team['id']}", headers=H)).status_code == 404


async def test_other_users_team_is_404(client, db, hub):
    team = await _create(client, db)
    other = {"X-Dev-User": "b@example.com"}
    assert (await client.get(f"/teams/{team['id']}", headers=other)).status_code == 404
    assert (await client.post(f"/teams/{team['id']}/stop", headers=other)).status_code == 404
    assert (await client.post(f"/teams/{team['id']}/messages", json={"text": "hi"}, headers=other)).status_code == 404
    assert (await client.get(f"/teams/{uuid.uuid4()}", headers=H)).status_code == 404


async def test_feed_merges_team_owner_and_agent_messages(client, db, hub):
    team = await _create(client, db)
    ids = _ids(team)
    await _all_running(db, team["id"])
    tid = uuid.UUID(team["id"])
    db.add(TeamMessage(team_id=tid, sender="Lead", to_label=None, text="Plan: W1 AARP", files=[], mentions=["W1"]))
    db.add(TeamMessage(team_id=tid, sender="W1", to_label="Lead", text="found 3", files=["a.xlsx"], mentions=[]))
    await db.commit()
    assert (await client.post(f"/runs/{ids['W2']}/messages", json={"text": "check Ohio"}, headers=H)).status_code == 200
    db.add(RunEvent(run_id=ids["W2"], kind="text", payload={"text": "Which year?", "source": "claude_code", "question": True}))
    db.add(RunEvent(run_id=ids["W2"], kind="tool", payload={"name": "claude_code_click"}))
    await db.commit()
    feed = (await client.get(f"/teams/{team['id']}", headers=H)).json()
    got = [(m["from"], m["to"], m["text"]) for m in feed["messages"]]
    assert got == [
        ("Lead", "#team", "Plan: W1 AARP"),
        ("W1", "Lead", "found 3"),
        ("owner", "W2", "check Ohio"),
        ("W2", "owner", "Which year?"),
    ]
    assert feed["messages"][1]["files"] == ["a.xlsx"]
    assert feed["messages"][3]["question"] is True
    assert [m["activity"] for m in feed["members"]] == ["quiet"] * 4
    assert feed["pins"] == [] and feed["stopped_at"] is None


async def _host_event(db, run_id, kind):
    """What the host sends for a run, stored as api/hosts.py stores it."""
    db.add(RunEvent(run_id=run_id, kind=kind, payload={}))
    await db.commit()


async def test_feed_says_how_far_a_password_pause_is(client, db, hub):
    """The page lets the owner type only at "ready": the host has stopped the recording by then."""
    team = await _create(client, db, workers=1)
    ids = _ids(team)
    await _all_running(db, team["id"])

    async def password() -> dict:
        feed = (await client.get(f"/teams/{team['id']}", headers=H)).json()
        return {m["label"]: m["password"] for m in feed["members"]}

    async def act(action):
        r = await client.post(f"/runs/{ids['Lead']}/{action}", json={}, headers=H)
        assert r.status_code == 200, r.text

    assert await password() == {"Lead": None, "W1": None}
    await act("password-pause")
    assert await password() == {"Lead": "pausing", "W1": None}
    await _host_event(db, ids["Lead"], "recording_paused")
    await _host_event(db, ids["Lead"], "control_ready")
    assert await password() == {"Lead": "ready", "W1": None}
    await act("hand-back")
    assert await password() == {"Lead": None, "W1": None}
    # an ordinary takeover after it is not a password pause, and a second pause starts at "pausing" again
    await act("take-control")
    assert await password() == {"Lead": None, "W1": None}
    await act("password-pause")
    assert await password() == {"Lead": "pausing", "W1": None}


async def test_owner_team_post_reaches_each_member_as_owner(client, db, hub):
    team = await _create(client, db)
    ids = _ids(team)
    await _all_running(db, team["id"])
    r = await client.post(f"/teams/{team['id']}/messages", json={"text": "@W2 add Ohio"}, headers=H)
    assert r.status_code == 200, r.text
    for label, rid in ids.items():
        evs = (await db.execute(select(RunEvent).where(RunEvent.run_id == rid, RunEvent.kind == "user_message"))).scalars().all()
        assert [e.payload for e in evs] == [{"text": "@W2 add Ohio", "team": True}], label
    feed = (await client.get(f"/teams/{team['id']}", headers=H)).json()
    assert [(m["from"], m["to"], m["text"]) for m in feed["messages"]] == [("owner", "#team", "@W2 add Ohio")]
    assert (await db.execute(select(TeamReceipt))).scalars().all() == []  # owner words go in the owner block
    _, headers = await _token(db, OWNER)
    res = await call(client, headers, "read_messages", {"run_id": str(ids["W1"])})
    assert text_of(res).startswith(mcp_mod.OWNER_HEAD) and "@W2 add Ohio" in text_of(res)


async def test_owner_team_post_reaches_member_the_owner_controls(client, db, hub):
    team = await _create(client, db)
    ids = _ids(team)
    await _all_running(db, team["id"])
    await db.execute(update(Run).where(Run.id == ids["W2"]).values(status="user_control"))
    await db.commit()
    r = await client.post(f"/teams/{team['id']}/messages", json={"text": "all: stop at 5"}, headers=H)
    assert r.status_code == 200, r.text
    assert sorted(r.json()["members"]) == ["Lead", "W1", "W2", "W3"]
    evs = (await db.execute(select(RunEvent).where(RunEvent.run_id == ids["W2"], RunEvent.kind == "user_message"))).scalars().all()
    assert [e.payload["text"] for e in evs] == ["all: stop at 5"]
    await db.execute(update(Run).where(Run.team_id == uuid.UUID(team["id"])).values(status="user_control"))
    await db.commit()
    r = await client.post(f"/teams/{team['id']}/messages", json={"text": "still there?"}, headers=H)
    assert r.status_code == 200, r.text


async def test_stop_team_stops_workers_then_lead(client, db, hub):
    team = await _create(client, db)
    ids = _ids(team)
    await _all_running(db, team["id"])
    r = await client.post(f"/teams/{team['id']}/stop", headers=H)
    assert r.status_code == 200, r.text
    assert [uuid.UUID(m.run_id) for m in hub.sent(StopRun)] == [ids["W1"], ids["W2"], ids["W3"], ids["Lead"]]
    t = await db.get(Team, uuid.UUID(team["id"]), populate_existing=True)
    assert t.stopped_at is not None
    again = await client.post(f"/teams/{team['id']}/stop", headers=H)  # nothing left to stop: still fine
    assert again.status_code == 200 and len(hub.sent(StopRun)) == 4


async def test_take_team_messages_once_and_team_text():
    when = datetime(2026, 12, 19, 12, 1, tzinfo=timezone.utc)
    text = teams_mod.team_text(
        [
            {"ts": when, "sender": "Lead", "to_label": None, "text": "Plan", "files": [], "mentions": ["W2"]},
            {"ts": when, "sender": "W1", "to_label": "W2", "text": "see file", "files": ["a.xlsx"], "mentions": []},
        ],
        "W2",
    )
    assert text.splitlines() == [
        teams_mod.TEAM_HEAD,
        "- (12:01 UTC) Lead in #team (asks you to act): Plan",
        "- (12:01 UTC) W1 to you (private): see file",
        "  Files from W1 in /home/agent/files/from-W1/: a.xlsx",
    ]
    assert teams_mod.labels(3) == ["Lead", "W1", "W2", "W3"]
    assert teams_mod.mentions("@w2 and @Lead, not @W9", ["Lead", "W1", "W2"]) == ["W2", "Lead"]


async def test_take_team_messages_marks_delivered(client, db, hub):
    team = await _create(client, db)
    ids = _ids(team)
    msg = TeamMessage(team_id=uuid.UUID(team["id"]), sender="Lead", to_label="W1", text="go", files=[], mentions=[])
    db.add(msg)
    await db.flush()
    db.add(TeamReceipt(message_id=msg.id, run_id=ids["W1"]))
    await db.commit()
    got = await teams_mod.take_team_messages(db, ids["W1"])
    assert [(m["sender"], m["text"]) for m in got] == [("Lead", "go")]
    assert await teams_mod.take_team_messages(db, ids["W1"]) == []
    assert await teams_mod.take_team_messages(db, ids["W2"]) == []
