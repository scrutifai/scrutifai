"""Stepping away (owner 2026-12-29; api/teams.py `set_away`, docs/superpowers/specs/2026-12-29-stepping-away-design.md):
the owner presses it before leaving the computer. The Lead asks everything at once and the team never waits for an
answer, until the owner presses I'm back. Only the signed-in owner can press it, never an agent's token."""

import importlib.util
import json
import uuid

import pytest
from sqlalchemy import select

from api import teams as team_api
from api.routes import mcp as mcp_mod
from db.models import Run, RunEvent, Team
from tests.api.test_mcp import _settings, _token, call, text_of  # noqa: F401  (fixtures)
from tests.api.test_team_continue import H, _open_edition, _team, hub  # noqa: F401  (fixtures)


@pytest.fixture(autouse=True)
def _fast_wait(monkeypatch):
    monkeypatch.setattr(mcp_mod, "WAIT_POLL_S", 0.05)


async def _away(client, team, away, headers=H):
    return await client.put(f"/teams/{team['id']}/away", json={"away": away}, headers=headers)


async def _feed(client, team) -> dict:
    return (await client.get(f"/teams/{team['id']}", headers=H)).json()


async def _running(db, team) -> dict[str, uuid.UUID]:
    """Label -> run id (plain ids: a rollback in the shared session expires the rows)."""
    runs = (await db.execute(
        select(Run).where(Run.team_id == uuid.UUID(team["id"])).execution_options(populate_existing=True)
    )).scalars().all()
    ids = {r.team_label: r.id for r in runs}
    for r in runs:
        r.status = "running"
    await db.commit()
    return ids


async def _notes(db, run_id) -> list[str]:
    rows = (await db.execute(
        select(RunEvent).where(RunEvent.run_id == run_id, RunEvent.kind == "user_message").order_by(RunEvent.id)
        .execution_options(populate_existing=True)
    )).scalars().all()
    return [e.payload["text"] for e in rows]


async def test_pressing_it_tells_the_lead_to_ask_now_and_the_workers_to_ask_the_lead(client, db, hub):
    team = await _team(client, db)
    runs = await _running(db, team)
    assert (await _feed(client, team))["away_at"] is None
    r = await _away(client, team, True)
    assert r.status_code == 200 and r.json()["away_at"], r.text
    assert (await _feed(client, team))["away_at"] == r.json()["away_at"]
    [lead] = await _notes(db, runs["Lead"])
    assert "ask_user" in lead and "do not wait" in lead.lower()
    for w in ("W1", "W2"):
        [note] = await _notes(db, runs[w])
        assert "team_send to Lead" in note and "ask_user" not in note
    lines = [m["text"] for m in (await _feed(client, team))["messages"] if m["system"] and m["to"] == "#team"]
    assert lines[-1] == team_api.AWAY_LINE
    # The Lead's own chat shows the owner that line too, not the long words meant for the agent.
    [shown] = [m for m in (await _feed(client, team))["messages"] if m["to"] == "Lead"]
    assert shown["text"] == team_api.AWAY_LINE and shown["system"]


async def test_a_second_press_says_nothing_twice_and_im_back_ends_it(client, db, hub):
    team = await _team(client, db)
    runs = await _running(db, team)
    first = (await _away(client, team, True)).json()["away_at"]
    assert (await _away(client, team, True)).json()["away_at"] == first
    assert len(await _notes(db, runs["Lead"])) == 1
    assert (await _away(client, team, False)).json() == {"away_at": None}
    assert (await _away(client, team, False)).json() == {"away_at": None}
    notes = await _notes(db, runs["Lead"])
    assert len(notes) == 2 and "is back" in notes[1]
    assert (await _feed(client, team))["away_at"] is None


async def test_an_agent_that_waits_wakes_up_and_is_never_told_to_wait_for_the_owner(client, db, hub):
    team = await _team(client, db)
    runs = await _running(db, team)
    _, headers = await _token(db)
    lead = {"run_id": str(runs["Lead"])}

    asked = text_of(await call(client, headers, "ask_user", {**lead, "text": "Blue or green?"}))
    waited = text_of(await call(client, headers, "wait_for_message", {**lead, "timeout_s": 1}))
    assert "away" not in asked + waited

    await _away(client, team, True)
    woke = text_of(await call(client, headers, "wait_for_message", {**lead, "timeout_s": 5}))
    assert woke.startswith(mcp_mod.OWNER_HEAD) and "ask_user" in woke
    asked = text_of(await call(client, headers, "ask_user", {**lead, "text": "Blue or green?"}))
    waited = text_of(await call(client, headers, "wait_for_message", {**lead, "timeout_s": 1}))
    assert mcp_mod.AWAY_ASKED in asked and mcp_mod.AWAY_WAIT in waited
    assert json.loads(text_of(await call(client, headers, "team_status", lead)))["owner_away"] is True

    await client.post(f"/runs/{lead['run_id']}/messages", json={"text": "green"}, headers=H)  # an answer still arrives
    assert "green" in text_of(await call(client, headers, "wait_for_message", {**lead, "timeout_s": 5}))
    assert (await _feed(client, team))["away_at"]  # and answering does not end it: they may still be about to leave

    await _away(client, team, False)
    await call(client, headers, "read_messages", lead)
    assert mcp_mod.AWAY_WAIT not in text_of(await call(client, headers, "wait_for_message", {**lead, "timeout_s": 1}))
    assert json.loads(text_of(await call(client, headers, "team_status", lead)))["owner_away"] is False


async def test_a_proposal_while_away_does_not_hold_the_lead_and_still_needs_the_owner(client, db, hub):
    team = await _team(client, db, workers=0)
    await _running(db, team)
    tid = uuid.UUID(team["id"])
    workers = [{"task": "Collect the numbers and save them in numbers.csv"}]
    out = await team_api.propose_workers(db, tid, workers)
    assert "Now wait for the owner" in out["message"]
    await _away(client, team, True)
    out = await team_api.propose_workers(db, tid, workers)
    assert "Now wait for the owner" not in out["message"] and "away" in out["message"]
    feed = await _feed(client, team)
    assert feed["proposal"]["status"] == "pending" and len(feed["members"]) == 1  # nothing started by itself


async def test_only_the_signed_in_owner_can_press_it(client, db, hub):
    team = await _team(client, db)
    await _running(db, team)
    _, headers = await _token(db)
    assert (await _away(client, team, True, headers)).status_code == 401
    assert (await _away(client, team, True, {"X-Dev-User": "b@example.com"})).status_code == 404
    assert (await _feed(client, team))["away_at"] is None


async def test_a_stopped_team_is_refused_and_is_not_away_when_it_starts_again(client, db, hub):
    team = await _team(client, db)
    await _running(db, team)
    await _away(client, team, True)
    row = await db.get(Team, uuid.UUID(team["id"]), populate_existing=True)
    assert (await client.post(f"/teams/{team['id']}/stop", headers=H)).status_code == 200
    assert (await _away(client, team, True)).status_code == 409
    await db.refresh(row)
    assert row.away_at is None
    assert (await _feed(client, team))["away_at"] is None


async def test_migration_0061_adds_the_column_and_its_downgrade_drops_it(db):
    from alembic.migration import MigrationContext
    from alembic.operations import Operations
    from sqlalchemy import inspect

    path = team_api.__file__.replace("\\", "/").rsplit("/api/", 1)[0] + "/db/alembic/versions/0061_team_away.py"
    spec = importlib.util.spec_from_file_location("mig0061", path)
    mig = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mig)
    assert (mig.revision, mig.down_revision) == ("0061_team_away", "0059_github_repos")

    def cols(sync):
        return {c["name"] for c in inspect(sync).get_columns("teams")}

    def go(sync, step):
        with Operations.context(MigrationContext.configure(sync)):
            step()

    conn = await db.connection()
    await conn.run_sync(go, mig.downgrade)
    assert "away_at" not in await conn.run_sync(cols)
    await conn.run_sync(go, mig.upgrade)
    assert "away_at" in await conn.run_sync(cols)
    await db.commit()
