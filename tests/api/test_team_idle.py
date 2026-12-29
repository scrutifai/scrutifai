"""The idle stop takes a team as a whole (api/teams.py `idle_clock`, worker/reaper.py `stop_idle_teams`, owner
2026-12-28): the page asks "Are you still there?" once no computer of the team had a call for
SCRUTIFAI_IDLE_WARN_MINUTES, and the team is stopped after SCRUTIFAI_IDLE_MINUTES. One member is never stopped alone,
so a computer that waits while a teammate works stays up. The same in both editions."""

import uuid
from datetime import datetime, timedelta, timezone

import pytest
from sqlalchemy import select, update

from api import team_continue as tc
from api import teams as team_api
from core.extensions import ext
from core.hostproto import StopRun
from core.settings import settings
from db.models import Run
from tests.api.test_mcp import _settings  # noqa: F401  (fixture)
from tests.api.test_team_continue import H, _open_edition, _team, hub  # noqa: F401  (fixtures)
from worker.reaper import reap_once, stop_idle_teams


@pytest.fixture(autouse=True)
def _idle_stop(monkeypatch):
    monkeypatch.setattr(settings, "external_idle_stop", True)
    monkeypatch.setattr(settings, "idle_warn_minutes", 30)
    monkeypatch.setattr(settings, "idle_minutes", 60)


def _now() -> datetime:
    return datetime.now(timezone.utc)


async def _quiet(db, team, minutes, label=None, **values):
    """No call on the team's computers (or only on the one with `label`) for `minutes`."""
    q = update(Run).where(Run.team_id == uuid.UUID(team["id"]))
    if label is not None:
        q = q.where(Run.team_label == label)
    await db.execute(q.values(**{"last_activity_at": _now() - timedelta(minutes=minutes), "agent_busy": False, "status": "running", **values}))
    await db.commit()


async def _feed(client, team) -> dict:
    return (await client.get(f"/teams/{team['id']}", headers=H)).json()


async def _nothing_stops(client, db, hub, team) -> None:
    hub.commands.clear()
    assert await stop_idle_teams(db, hub, _now()) == []
    assert await reap_once(db, hub, _now()) == []
    assert hub.sent(StopRun) == []
    feed = await _feed(client, team)
    assert feed["idle"] is None and feed["stopped_at"] is None


async def test_a_computer_that_waits_while_a_teammate_works_is_not_stopped(client, db, hub):
    team = await _team(client, db)
    await _quiet(db, team, 90)
    await _quiet(db, team, 5, label="Lead")  # the Lead had a call 5 minutes ago: the workers only wait
    await _nothing_stops(client, db, hub, team)

    await _quiet(db, team, 90)
    await _quiet(db, team, 90, label="W1", agent_busy=True)  # W1's agent is at work with no call (a long render)
    await _nothing_stops(client, db, hub, team)

    await _quiet(db, team, 90)
    await _quiet(db, team, 90, label="W2", status="user_control")  # the owner uses W2's desktop
    await _nothing_stops(client, db, hub, team)

    await _quiet(db, team, 90)
    await _quiet(db, team, 90, label="W2", status="starting")  # a new member is starting
    await _nothing_stops(client, db, hub, team)


async def test_the_page_is_asked_after_the_warning_time_and_nothing_stops_yet(client, db, hub):
    team = await _team(client, db)
    await _quiet(db, team, 29)
    assert (await _feed(client, team))["idle"] is None
    await _quiet(db, team, 31)
    assert (await _feed(client, team))["idle"] == {"minutes": 31, "left": 29}
    hub.commands.clear()
    assert await stop_idle_teams(db, hub, _now()) == [] and await reap_once(db, hub, _now()) == []
    assert hub.sent(StopRun) == []


async def test_still_here_starts_the_clock_again(client, db, hub):
    team = await _team(client, db)
    await _quiet(db, team, 59)
    assert (await _feed(client, team))["idle"] == {"minutes": 59, "left": 1}
    r = await client.post(f"/teams/{team['id']}/still-here", headers=H)
    assert r.status_code == 200 and r.json() == {"ok": True}, r.text
    last = (await db.execute(
        select(Run.last_activity_at).where(Run.team_id == uuid.UUID(team["id"])).execution_options(populate_existing=True)
    )).scalars().all()
    assert len(last) == 3 and all(_now() - t < timedelta(minutes=1) for t in last)
    await _nothing_stops(client, db, hub, team)
    assert (await client.post(f"/teams/{uuid.uuid4()}/still-here", headers=H)).status_code == 404


async def test_an_idle_team_is_stopped_as_a_whole_after_the_stop_time(client, db, hub):
    team = await _team(client, db)
    other = await _team(client, db, workers=0)  # a second team with a call just now stays
    await _quiet(db, team, 61)
    hub.commands.clear()
    assert await stop_idle_teams(db, hub, _now()) == [uuid.UUID(team["id"])]
    ids = [m["run_id"] for m in team["members"]]
    # The workers first, then the Lead, each with the reason "idle".
    assert [(s.run_id, s.reason) for s in hub.sent(StopRun)] == [(ids[1], "idle"), (ids[2], "idle"), (ids[0], "idle")]
    feed = await _feed(client, team)
    assert feed["stopped_at"] is not None and feed["idle"] is None
    assert feed["messages"][-1]["text"] == tc.IDLE_LINE.format(n=60)  # the open edition: its files are kept
    assert await stop_idle_teams(db, hub, _now()) == []  # once
    assert (await _feed(client, other))["stopped_at"] is None


async def test_the_hosted_service_has_the_same_rule_and_its_own_line(client, db, hub, monkeypatch):
    team = await _team(client, db)
    waiting = await _team(client, db)
    monkeypatch.setattr(ext, "loaded", "hosted")
    await _quiet(db, waiting, 90, label="W1")  # one member waits, its teammates had calls: nothing stops
    await _quiet(db, team, 61)
    hub.commands.clear()
    assert await reap_once(db, hub, _now()) == [] and hub.sent(StopRun) == []
    assert await stop_idle_teams(db, hub, _now()) == [uuid.UUID(team["id"])]
    assert {s.run_id for s in hub.sent(StopRun)} == {m["run_id"] for m in team["members"]}
    feed = await _feed(client, team)
    assert feed["stopped_at"] is not None
    assert feed["messages"][-1]["text"] == team_api.IDLE_LINE.format(n=60)


async def test_with_the_idle_stop_off_nothing_is_asked_or_stopped(client, db, hub, monkeypatch):
    monkeypatch.setattr(settings, "external_idle_stop", False)
    team = await _team(client, db)
    await _quiet(db, team, 600)
    await _nothing_stops(client, db, hub, team)
