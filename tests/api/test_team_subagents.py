"""The team's Subagents switch (owner 2026-12-30; api/teams.py `set_subagents`,
docs/superpowers/specs/2026-12-30-subagents-design.md): when it is on, each Claude Code member may start up to 2
subagents of its own. Only the signed-in owner changes it, never an agent's token."""

import uuid

from api import teams as team_api
from db.models import Team
from tests.api.test_mcp import _settings, _token  # noqa: F401  (fixtures)
from tests.api.test_team_continue import H, _host, _open_edition, _team, hub  # noqa: F401  (fixtures)


async def _switch(client, team, on, headers=H):
    return await client.put(f"/teams/{team['id']}/subagents", json={"on": on}, headers=headers)


async def _feed(client, team) -> dict:
    return (await client.get(f"/teams/{team['id']}", headers=H)).json()


def _lines(feed) -> list[str]:
    return [m["text"] for m in feed["messages"] if m["system"] and m["to"] == "#team"]


async def test_a_new_team_has_subagents_off(client, db, hub):
    team = await _team(client, db)
    assert (await _feed(client, team))["subagents"] is False


async def test_post_teams_takes_subagents(client, db, hub):
    await _host(db)
    r = await client.post("/teams", json={"name": "Grants", "task": "Find grants", "subagents": True}, headers=H)
    assert r.status_code == 201, r.text
    feed = await _feed(client, r.json())
    assert feed["subagents"] is True and feed["layout"] is None


async def test_post_teams_refuses_subagents_that_is_not_true_or_false(client, db, hub):
    await _host(db)
    r = await client.post("/teams", json={"name": "Grants", "subagents": "yes"}, headers=H)
    assert r.status_code == 422


async def test_owner_turns_subagents_on_and_off(client, db, hub):
    team = await _team(client, db)
    r = await _switch(client, team, True)
    assert r.status_code == 200 and r.json() == {"subagents": True}, r.text
    feed = await _feed(client, team)
    assert feed["subagents"] is True
    assert _lines(feed)[-1] == "Subagents are on: each Claude Code agent that starts from now may start up to 2."
    assert (await _switch(client, team, False)).json() == {"subagents": False}
    feed = await _feed(client, team)
    assert feed["subagents"] is False
    assert _lines(feed)[-1] == "Subagents are off for agents that start from now."


async def test_the_same_value_twice_writes_no_second_line(client, db, hub):
    team = await _team(client, db)
    await _switch(client, team, True)
    before = _lines(await _feed(client, team))
    assert (await _switch(client, team, True)).json() == {"subagents": True}
    assert _lines(await _feed(client, team)) == before


async def test_turning_it_on_sets_no_shape_and_no_auto_start(client, db, hub):
    team = await _team(client, db)
    await _switch(client, team, True)
    feed = await _feed(client, team)
    assert feed["layout"] is None and feed["setup"]["auto_start"] is False


async def test_an_agent_token_cannot_change_subagents(client, db, hub):
    team = await _team(client, db)
    _, headers = await _token(db)
    assert (await _switch(client, team, True, headers)).status_code == 401
    assert (await _switch(client, team, True, {"X-Dev-User": "b@example.com"})).status_code == 404
    assert (await _feed(client, team))["subagents"] is False


async def test_subagents_refused_for_a_stopped_team(client, db, hub):
    team = await _team(client, db)
    assert (await client.post(f"/teams/{team['id']}/stop", headers=H)).status_code == 200
    assert (await _switch(client, team, True)).status_code == 409
    row = await db.get(Team, uuid.UUID(team["id"]), populate_existing=True)
    assert row.subagents is False


async def test_the_lines_are_the_ones_the_page_shows():
    assert team_api.SUBAGENTS_ON_LINE.startswith("Subagents are on")
    assert team_api.SUBAGENTS_OFF_LINE.startswith("Subagents are off")
