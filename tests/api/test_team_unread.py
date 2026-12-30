"""`unread_since` in the team feed: since when a member has a message its agent has not had. The launcher starts an
agent that ended by itself again when there is one (cli/src/launcher.ts `wakeEnded`), so it must cover everything
read_messages would hand out, and nothing it already has."""

from datetime import datetime

from api.routes import mcp as mcp_mod
from tests.api.test_mcp import _settings, _token, call, text_of  # noqa: F401  (fixtures)
from tests.api.test_team_away import _away, _feed, _running
from tests.api.test_team_continue import H, _open_edition, _team, hub  # noqa: F401  (fixtures)


async def _unread(client, team) -> dict[str, str | None]:
    return {m["label"]: m["unread_since"] for m in (await _feed(client, team))["members"]}


async def _read(client, headers, run_id) -> str:
    return text_of(await call(client, {**headers, "X-ScrutifAI-Member": str(run_id)}, "read_messages", {"run_id": str(run_id)}))


async def _send(client, headers, run_id, args: dict) -> None:
    sent = await call(client, {**headers, "X-ScrutifAI-Member": str(run_id)}, "team_send", args)
    assert not sent.get("isError"), sent


async def test_a_teammates_message_is_unread_until_its_agent_takes_it(client, db, hub):
    team = await _team(client, db)
    runs = await _running(db, team)
    _, headers = await _token(db)
    assert (await _unread(client, team))["W1"] is None
    await _send(client, headers, runs["Lead"], {"to": "W1", "text": "New price: 4"})
    since = await _unread(client, team)
    assert datetime.fromisoformat(since["W1"]) and since["Lead"] is None  # the sender has nothing new
    await _send(client, headers, runs["Lead"], {"to": "W1", "text": "And 5 for the big one"})
    assert (await _unread(client, team))["W1"] == since["W1"]  # the oldest one counts
    assert "New price: 4" in await _read(client, headers, runs["W1"])
    assert (await _unread(client, team))["W1"] is None


async def test_the_owners_message_is_unread_until_its_agent_takes_it(client, db, hub):
    team = await _team(client, db)
    runs = await _running(db, team)
    _, headers = await _token(db)
    assert (await client.post(f"/runs/{runs['Lead']}/messages", json={"text": "green"}, headers=H)).status_code < 300
    since = await _unread(client, team)
    assert since["Lead"] and since["W1"] is None
    await _send(client, headers, runs["W1"], {"to": "Lead", "text": "done"})
    assert (await _unread(client, team))["Lead"] == since["Lead"]  # of both kinds, the oldest one counts
    assert "green" in await _read(client, headers, runs["Lead"])
    assert (await _unread(client, team))["Lead"] is None


async def test_what_the_agent_itself_writes_is_not_unread(client, db, hub):
    team = await _team(client, db)
    runs = await _running(db, team)
    _, headers = await _token(db)
    await call(client, headers, "send_message", {"run_id": str(runs["Lead"]), "text": "The plan: 1, 2, 3"})
    assert (await _unread(client, team))["Lead"] is None


async def test_the_buttons_notes_count_too(client, db, hub):
    """Stepping away and I'm back reach an agent as notes: an ended Lead must come back to ask, and to report."""
    team = await _team(client, db)
    runs = await _running(db, team)
    _, headers = await _token(db)
    await _away(client, team, True)
    assert (await _unread(client, team))["Lead"]
    assert mcp_mod.OWNER_HEAD in await _read(client, headers, runs["Lead"])
    await _away(client, team, False)
    assert (await _unread(client, team))["Lead"]
