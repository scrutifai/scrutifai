"""Add computers while the team works (docs/superpowers/specs/2026-12-31-add-computers-design.md): the owner's button
(`add_computers`), and the same request typed in the chat, which ends in one Start workers press."""

import importlib.util
import json
import uuid

import pytest
from sqlalchemy import select

from api import teams as team_api
from core.settings import settings
from db.models import Run, RunEvent, Team
from tests.api.test_mcp import _settings, _token, hub, rpc, text_of  # noqa: F401  (fixtures)
from tests.api.test_team_autostart import O, S, _lines, _subs, _team, _workers
from tests.api.test_team_tree import _big_limit, _labels, _member_head, _propose_as  # noqa: F401
from tests.api.test_teams_v2 import H, _feed, _running, _teams_on, mcall  # noqa: F401

TWO = {"sub_leads": 0, "workers_each": 0, "lead_workers": 2, "gpu": False}


async def _add(client, team, count, note=None, headers=H):
    return await client.post(f"/teams/{team['id']}/computers", json={"count": count, "note": note}, headers=headers)


async def _full(client, db, **body):
    """The Lead and the 2 workers of its set-up, all running."""
    team = await _team(client, db, layout=TWO, **body)
    lead = await _member_head(db, team["id"], "Lead")
    assert json.loads(text_of(await _propose_as(client, lead, _workers("first", 2))))["started"] == ["W1", "W2"]
    await _running(db, team["id"])
    return team, lead


async def _notes(db, team):
    rows = (await db.execute(
        select(RunEvent.payload).join(Run, Run.id == RunEvent.run_id)
        .where(Run.team_id == uuid.UUID(team["id"]), Run.team_label == "Lead", RunEvent.kind == "user_message").order_by(RunEvent.id)
    )).scalars().all()
    await db.commit()
    return rows


async def test_added_computers_start_past_the_set_up_with_no_second_press(client, db, hub):
    team, lead = await _full(client, db)
    r = await _add(client, team, 2, "check the prices")
    assert r.status_code == 200 and r.json() == {"asked": 2}, r.text
    note = (await _notes(db, team))[-1]
    assert "exactly 2 workers" in note["text"] and "What for: check the prices." in note["text"]
    assert note["line"] == (await _lines(db, team["id"]))[-1]
    assert (await _feed(client, team["id"]))["add"]["asked"] == 2
    status = text_of(await mcall(client, lead, "team_status"))  # the owner's message comes first, then the answer
    assert "I pressed Add computers" in status and '"computers_added": 2' in status
    out = json.loads(text_of(await _propose_as(client, lead, _workers("more", 2))))
    assert out["started"] == ["W3", "W4"] and "owner added computers" in out["message"]
    feed = await _feed(client, team["id"])
    assert feed["add"]["asked"] == 0 and feed["proposal"]["added"] is True
    # used up: the next one past the set-up waits again
    out = json.loads(text_of(await _propose_as(client, lead, _workers("again", 1))))
    assert "started" not in out and len(await _labels(db, team["id"])) == 5


@pytest.mark.parametrize("body", [{}, {"layout": TWO, "auto_start": False}])
async def test_added_computers_start_without_auto_start(client, db, hub, body):
    team = await _team(client, db, **body)
    lead = await _member_head(db, team["id"], "Lead")
    await _add(client, team, 1)
    assert json.loads(text_of(await _propose_as(client, lead, _workers("a", 1))))["started"] == ["W1"]
    await _running(db, team["id"])
    assert "started" not in json.loads(text_of(await _propose_as(client, lead, _workers("b", 1))))


async def test_more_than_the_owner_added_waits_and_says_how_many(client, db, hub):
    team, lead = await _full(client, db)
    await _add(client, team, 1)
    out = json.loads(text_of(await _propose_as(client, lead, _workers("more", 2))))
    assert "started" not in out and "Propose at most 1 worker" in out["message"]
    assert (await _feed(client, team["id"]))["add"]["asked"] == 1
    assert json.loads(text_of(await _propose_as(client, lead, _workers("less", 1))))["started"] == ["W3"]


async def test_the_owners_models_still_hold(client, db, hub):
    team = await _team(client, db, layout={**TWO, "models": [O]})
    lead = await _member_head(db, team["id"], "Lead")
    await _add(client, team, 1)
    out = json.loads(text_of(await _propose_as(client, lead, _workers("a", 1, model=S))))
    assert "started" not in out and "allows only" in out["message"]


async def test_asked_in_the_chat_it_waits_for_one_press(client, db, hub):
    team, lead = await _full(client, db)
    out = json.loads(text_of(await _propose_as(client, lead, _workers("more", 2))))
    assert "started" not in out and "press Start workers" in out["message"]
    feed = await _feed(client, team["id"])
    assert "press Start workers" not in feed["proposal"]["fit"]["why"]  # that part is for the Lead only
    r = await client.post(f"/teams/{team['id']}/proposals/{feed['proposal']['id']}/accept", headers=H)
    assert r.status_code == 200 and [m["label"] for m in r.json()["members"]] == ["W3", "W4"], r.text


async def test_a_press_by_hand_uses_up_what_was_added(client, db, hub):
    team, lead = await _full(client, db)
    await _add(client, team, 1)
    await _propose_as(client, lead, _workers("more", 2))
    pid = (await _feed(client, team["id"]))["proposal"]["id"]
    assert (await client.post(f"/teams/{team['id']}/proposals/{pid}/accept", headers=H)).status_code == 200
    assert (await _feed(client, team["id"]))["add"]["asked"] == 0


async def test_added_computers_take_no_room_from_the_groups(client, db, hub):
    team = await _team(client, db, layout={"sub_leads": 1, "workers_each": 2, "lead_workers": 0, "gpu": False})
    lead = await _member_head(db, team["id"], "Lead")
    await _add(client, team, 1)
    assert json.loads(text_of(await _propose_as(client, lead, _workers("own", 1))))["started"] == ["W1"]
    assert json.loads(text_of(await _propose_as(client, lead, _subs(1))))["started"] == ["L1"]
    await _running(db, team["id"])
    l1 = await _member_head(db, team["id"], "L1")
    assert json.loads(text_of(await _propose_as(client, l1, _workers("L1", 2))))["started"] == ["L1·W1", "L1·W2"]


async def test_a_sub_lead_cannot_use_what_the_owner_added(client, db, hub):
    team = await _team(client, db, layout={"sub_leads": 1, "workers_each": 0, "lead_workers": 0, "gpu": False})
    lead = await _member_head(db, team["id"], "Lead")
    await _propose_as(client, lead, _subs(1))
    await _running(db, team["id"])
    await _add(client, team, 1)
    l1 = await _member_head(db, team["id"], "L1")
    assert "started" not in json.loads(text_of(await _propose_as(client, l1, _workers("L1", 1))))
    assert (await _feed(client, team["id"]))["add"]["asked"] == 1


async def test_the_lead_has_at_most_six_workers(client, db, hub):
    team, lead = await _full(client, db)
    await _add(client, team, 4)
    assert len(json.loads(text_of(await _propose_as(client, lead, _workers("more", 4))))["started"]) == 4
    await _running(db, team["id"])
    res = await _propose_as(client, lead, _workers("seventh", 1))
    assert res["isError"] and "at most 6 workers" in text_of(res)


async def test_only_the_signed_in_owner_adds(client, db, hub):
    team, lead = await _full(client, db)
    token = {"Authorization": lead["Authorization"]}
    assert (await _add(client, team, 1, headers=token)).status_code == 401
    assert (await _add(client, team, 1, headers={"X-Dev-User": "b@example.com"})).status_code == 404
    for bad in (0, -1, 10):
        assert (await _add(client, team, bad)).status_code == 422
    assert (await _feed(client, team["id"]))["add"]["asked"] == 0


async def test_no_room_says_why(client, db, hub, monkeypatch):
    team, _lead = await _full(client, db)
    monkeypatch.setattr(settings, "max_cpu_runs", 4)
    assert (await _feed(client, team["id"]))["add"] == {"most": 1, "why": {"code": "pc", "max": 4}, "asked": 0}
    r = await _add(client, team, 2)
    assert r.status_code == 409 and r.json()["detail"] == "this PC can run at most 4 computers at once: at most 1 more can join now"
    monkeypatch.setattr(settings, "max_cpu_runs", 0)
    monkeypatch.setattr(settings, "team_max_seats", 3)
    r = await _add(client, team, 1)
    assert r.status_code == 409 and "no more can join now" in r.json()["detail"]


async def test_a_stop_ends_it(client, db, hub):
    team, _lead = await _full(client, db)
    await _add(client, team, 2)
    await client.post(f"/teams/{team['id']}/stop", headers=H)
    assert (await _add(client, team, 1)).status_code == 409
    row = await db.get(Team, uuid.UUID(team["id"]), populate_existing=True)
    assert row.extra_computers == 0
    assert (await _feed(client, team["id"]))["add"] is None


async def test_migration_0062(db):
    from alembic.migration import MigrationContext
    from alembic.operations import Operations
    from sqlalchemy import inspect

    path = team_api.__file__.replace("\\", "/").rsplit("/api/", 1)[0] + "/db/alembic/versions/0062_team_extra_computers.py"
    spec = importlib.util.spec_from_file_location("mig0062", path)
    mig = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mig)
    assert (mig.revision, mig.down_revision) == ("0062_team_extra_computers", "0061_team_away")

    def cols(sync):
        return {c["name"] for c in inspect(sync).get_columns("teams")}

    def go(sync, step):
        with Operations.context(MigrationContext.configure(sync)):
            step()

    conn = await db.connection()
    await conn.run_sync(go, mig.downgrade)
    assert "extra_computers" not in await conn.run_sync(cols)
    await conn.run_sync(go, mig.upgrade)
    assert "extra_computers" in await conn.run_sync(cols)
    await db.commit()
