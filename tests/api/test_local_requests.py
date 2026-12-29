"""Contract C3, the host helper's requests (api/routes/local.py): the signed-in owner asks, the helper on the PC claims
with the local token, reports progress and the end. Open edition only."""

import re
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path

import secrets
import time

import pytest
from sqlalchemy import select

from api import local_auth
from api.routes import local
from core import apitokens
from core.extensions import ext
from core.settings import settings
from db.models import ApiToken, LocalRequest, User

A = {"X-Dev-User": "a@example.com"}
B = {"X-Dev-User": "b@example.com"}
SECRET = "local-secret-for-tests-0123456789abcdef"  # 32 or more characters: shorter local tokens are refused
HELPER = {"Authorization": f"Bearer {SECRET}"}


@pytest.fixture(autouse=True)
def _open(monkeypatch):
    # the open edition, whichever edition's suite runs this file: no add-on, the local sign-in rules
    monkeypatch.setattr(settings, "addon", None)
    monkeypatch.setattr(ext, "loaded", None)
    monkeypatch.setattr(ext, "identity", None)
    monkeypatch.setattr(settings, "local_token", SECRET)
    monkeypatch.setattr(local, "MADE", {}, raising=False)  # what token calls remember, empty for every test
    local.SECRETS.clear()
    yield
    local.SECRETS.clear()


async def _ask(client, kind="install_agent", payload=None, headers=A) -> str:
    r = await client.post("/local/requests", json={"kind": kind, "payload": {"tool": "codex"} if payload is None else payload}, headers=headers)
    assert r.status_code == 201, r.text
    assert set(r.json()) == {"id"}
    return r.json()["id"]


async def test_ask_claim_progress_done(client):
    rid = await _ask(client)
    r = await client.get(f"/local/requests/{rid}", headers=A)
    assert r.json() == {"id": rid, "kind": "install_agent", "status": "queued", "message": "", "result": None}

    r = await client.post("/local/helper/claim", headers=HELPER)
    assert r.status_code == 200, r.text
    assert r.json() == {"id": rid, "kind": "install_agent", "payload": {"tool": "codex"}}
    assert (await client.get(f"/local/requests/{rid}", headers=A)).json()["status"] == "running"
    # nothing else waits
    r = await client.post("/local/helper/claim", headers=HELPER)
    assert r.status_code == 204 and r.content == b""

    r = await client.post(f"/local/helper/{rid}/progress", json={"message": "Installing Codex"}, headers=HELPER)
    assert r.status_code == 200, r.text
    got = (await client.get(f"/local/requests/{rid}", headers=A)).json()
    assert (got["status"], got["message"]) == ("running", "Installing Codex")

    r = await client.post(
        f"/local/helper/{rid}/done", json={"ok": True, "message": "Codex is ready.", "result": {"tool": "codex"}}, headers=HELPER
    )
    assert r.status_code == 200, r.text
    assert (await client.get(f"/local/requests/{rid}", headers=A)).json() == {
        "id": rid, "kind": "install_agent", "status": "done", "message": "Codex is ready.", "result": {"tool": "codex"},
    }
    # a finished request takes no more reports
    assert (await client.post(f"/local/helper/{rid}/done", json={"ok": False, "message": "x"}, headers=HELPER)).status_code == 409
    assert (await client.post(f"/local/helper/{rid}/progress", json={"message": "x"}, headers=HELPER)).status_code == 409


async def test_a_failure_is_failed_with_its_message(client):
    rid = await _ask(client)
    await client.post("/local/helper/claim", headers=HELPER)
    await client.post(f"/local/helper/{rid}/done", json={"ok": False, "message": "The install did not work."}, headers=HELPER)
    got = (await client.get(f"/local/requests/{rid}", headers=A)).json()
    assert (got["status"], got["message"]) == ("failed", "The install did not work.")


async def test_requests_are_claimed_oldest_first(client):
    first = await _ask(client, payload={"tool": "claude"})
    second = await _ask(client, payload={"tool": "gemini"})
    assert (await client.post("/local/helper/claim", headers=HELPER)).json()["id"] == first
    assert (await client.post("/local/helper/claim", headers=HELPER)).json()["id"] == second


async def test_only_a_signed_in_person_asks_and_only_the_asker_reads(client, monkeypatch):
    assert (await client.post("/local/requests", json={"kind": "install_agent", "payload": {}})).status_code == 401
    rid = await _ask(client)
    assert (await client.get(f"/local/requests/{rid}")).status_code == 401
    assert (await client.get(f"/local/requests/{rid}", headers=B)).status_code == 404
    assert (await client.get(f"/local/requests/{uuid.uuid4()}", headers=A)).status_code == 404
    assert (await client.get("/local/requests/not-an-id", headers=A)).status_code == 404
    # an agent's scr_ token is not the owner: it cannot ask the PC to do things
    made = (await client.post("/me/api-tokens", json={}, headers=A)).json()
    monkeypatch.setattr(settings, "dev_auth", False)
    bearer = {"Authorization": f"Bearer {made['token']}"}
    assert (await client.post("/local/requests", json={"kind": "start_team", "payload": {}}, headers=bearer)).status_code == 401


@pytest.mark.parametrize("headers", [{}, {"Authorization": "Bearer wrong"}, {"Authorization": SECRET}, A])
async def test_the_helper_routes_need_the_local_token(client, headers):
    rid = await _ask(client)
    assert (await client.post("/local/helper/claim", headers=headers)).status_code == 401
    assert (await client.post(f"/local/helper/{rid}/progress", json={"message": "x"}, headers=headers)).status_code == 401
    assert (await client.post(f"/local/helper/{rid}/done", json={"ok": True, "message": ""}, headers=headers)).status_code == 401
    assert (await client.post(f"/local/helper/{rid}/token", headers=headers)).status_code == 401
    assert (await client.post(f"/local/helper/{rid}/beat", headers=headers)).status_code == 401
    assert (await client.get(f"/local/requests/{rid}", headers=A)).json()["status"] == "queued"


async def test_no_local_token_set_refuses_every_helper_call(client, monkeypatch):
    monkeypatch.setattr(settings, "local_token", None)
    assert (await client.post("/local/helper/claim", headers={"Authorization": "Bearer "})).status_code == 401
    assert (await client.post("/local/helper/claim", headers={"Authorization": "Bearer None"})).status_code == 401
    monkeypatch.setattr(settings, "local_token", "")
    assert (await client.post("/local/helper/claim", headers={"Authorization": "Bearer "})).status_code == 401


async def test_hosted_has_none_of_it(client, monkeypatch):
    rid = await _ask(client)
    monkeypatch.setattr(settings, "addon", "hosted")
    assert (await client.post("/local/requests", json={"kind": "install_agent", "payload": {}}, headers=A)).status_code == 404
    assert (await client.get(f"/local/requests/{rid}", headers=A)).status_code == 404
    assert (await client.post("/local/helper/claim", headers=HELPER)).status_code == 404
    assert (await client.post(f"/local/helper/{rid}/progress", json={"message": "x"}, headers=HELPER)).status_code == 404
    assert (await client.post(f"/local/helper/{rid}/done", json={"ok": True, "message": ""}, headers=HELPER)).status_code == 404
    assert (await client.post(f"/local/helper/{rid}/token", headers=HELPER)).status_code == 404
    assert (await client.post(f"/local/helper/{rid}/beat", headers=HELPER)).status_code == 404
    assert (await client.post("/local/helper/token", headers=HELPER)).status_code == 404


@pytest.mark.parametrize(
    "body",
    [
        {"payload": {}},
        {"kind": "", "payload": {}},
        {"kind": "Install Agent", "payload": {}},
        {"kind": "x" * 41, "payload": {}},
        {"kind": "install_agent", "payload": "codex"},
        {"kind": "install_agent", "payload": {"text": "x" * 20000}},
    ],
)
async def test_bad_requests_are_422(client, body):
    assert (await client.post("/local/requests", json=body, headers=A)).status_code == 422


async def test_any_kind_is_kept_for_the_helper(client):
    # the server keeps no list of kinds: another track's kind (cloud_login) needs no change here
    rid = await _ask(client, kind="cloud_login", payload={})
    assert (await client.post("/local/helper/claim", headers=HELPER)).json() == {"id": rid, "kind": "cloud_login", "payload": {}}


async def test_an_api_key_reaches_the_helper_once_and_never_the_database(client, db):
    key = "sk-test-never-stored-123456"
    rid = await _ask(client, payload={"tool": "opencode", "provider": "openai", "apiKey": key, "model": "gpt-x"})
    row = await db.get(LocalRequest, uuid.UUID(rid), populate_existing=True)
    # the row only says that a key was typed, never the key
    assert row.payload == {"tool": "opencode", "provider": "openai", "model": "gpt-x", "has_key": True}
    assert key not in (await client.get(f"/local/requests/{rid}", headers=A)).text

    claimed = (await client.post("/local/helper/claim", headers=HELPER)).json()
    assert claimed["payload"] == {"tool": "opencode", "provider": "openai", "apiKey": key, "model": "gpt-x"}
    assert local.SECRETS == {}  # handed over once, then forgotten
    await client.post(f"/local/helper/{rid}/done", json={"ok": True, "message": "ready"}, headers=HELPER)
    row = await db.get(LocalRequest, uuid.UUID(rid), populate_existing=True)
    assert key not in str(row.payload) and key not in (row.message or "") and key not in str(row.result)
    assert key not in (await client.get(f"/local/requests/{rid}", headers=A)).text


async def test_a_request_nobody_claims_fails_after_two_minutes(client, db):
    rid = await _ask(client, payload={"tool": "opencode", "provider": "openai", "apiKey": "sk-old", "model": "m"})
    row = await db.get(LocalRequest, uuid.UUID(rid), populate_existing=True)
    row.created_at = datetime.now(timezone.utc) - local.QUEUE_TTL - timedelta(seconds=5)
    await db.commit()
    got = (await client.get(f"/local/requests/{rid}", headers=A)).json()
    assert got["status"] == "failed"
    assert got["message"] == local.NOT_OPEN
    # and the helper never gets it later (a team must not start hours after the press)
    assert (await client.post("/local/helper/claim", headers=HELPER)).status_code == 204
    assert local.SECRETS == {}


async def test_an_old_request_is_not_claimed_even_before_anyone_reads_it(client, db):
    rid = await _ask(client, kind="start_team", payload={"task": "x"})
    row = await db.get(LocalRequest, uuid.UUID(rid), populate_existing=True)
    row.created_at = datetime.now(timezone.utc) - local.QUEUE_TTL - timedelta(seconds=5)
    await db.commit()
    assert (await client.post("/local/helper/claim", headers=HELPER)).status_code == 204
    assert (await client.get(f"/local/requests/{rid}", headers=A)).json()["status"] == "failed"


async def test_the_helper_gets_a_token_for_the_askers_agents(client, db):
    rid = await _ask(client, kind="start_team", payload={"task": "x", "members": []})
    # not before the helper has claimed it
    assert (await client.post(f"/local/helper/{rid}/token", headers=HELPER)).status_code == 409
    await client.post("/local/helper/claim", headers=HELPER)
    r = await client.post(f"/local/helper/{rid}/token", headers=HELPER)
    assert r.status_code == 200, r.text
    token = r.json()["token"]
    assert token.startswith("scr_")
    user, row = await apitokens.user_for_token(db, token)
    assert user.email == "a@example.com"
    assert row.name == local.AGENT_TOKEN_NAME
    # the token works where the launcher uses it
    assert (await client.get("/teams", headers={"Authorization": f"Bearer {token}"})).status_code == 200
    # the token is never kept on the request
    got = (await client.get(f"/local/requests/{rid}", headers=A)).text
    assert token not in got
    await client.post(f"/local/helper/{rid}/done", json={"ok": True, "message": ""}, headers=HELPER)
    assert (await client.post(f"/local/helper/{rid}/token", headers=HELPER)).status_code == 409


async def test_starting_a_teams_agents_again_gets_the_agents_token_too(client, db):
    # Team saving: the team page's Start again asks the PC to start the agents again (`continue_team`).
    rid = await _ask(client, kind="continue_team", payload={"team_id": "00000000-0000-4000-8000-000000000001"})
    await client.post("/local/helper/claim", headers=HELPER)
    r = await client.post(f"/local/helper/{rid}/token", headers=HELPER)
    assert r.status_code == 200, r.text
    _, row = await apitokens.user_for_token(db, r.json()["token"])
    assert row.name == local.AGENT_TOKEN_NAME


async def test_only_a_team_start_gets_a_token(client):
    rid = await _ask(client, kind="install_agent")
    await client.post("/local/helper/claim", headers=HELPER)
    assert (await client.post(f"/local/helper/{rid}/token", headers=HELPER)).status_code == 409


async def test_too_many_tokens_says_what_to_do(client, monkeypatch):
    monkeypatch.setattr(apitokens, "MAX_LIVE", 0)
    rid = await _ask(client, kind="start_team", payload={"task": "x"})
    await client.post("/local/helper/claim", headers=HELPER)
    r = await client.post(f"/local/helper/{rid}/token", headers=HELPER)
    assert r.status_code == 409
    assert "Connect page" in r.json()["detail"]


# -- a token for one of the owner's own AI tools (kind connect_tool, contract C5) -----------------------

ADDED = " (added by ScrutifAI)"  # the end of the name of every token this route makes for a tool


async def _connect(client, target, headers=A) -> str:
    rid = await _ask(client, kind="connect_tool", payload={"target": target}, headers=headers)
    await client.post("/local/helper/claim", headers=HELPER)
    return rid


async def _token(client, rid) -> str:
    r = await client.post(f"/local/helper/{rid}/token", headers=HELPER)
    assert r.status_code == 200, r.text
    return r.json()["token"]


async def _done(client, rid, ok=True) -> None:
    r = await client.post(f"/local/helper/{rid}/done", json={"ok": ok, "message": ""}, headers=HELPER)
    assert r.status_code == 200, r.text


async def _add(client, target, headers=A, ok=True) -> str:
    """One press of Add, as the helper does it: claim, token, then done (ok) or failed."""
    rid = await _connect(client, target, headers)
    token = await _token(client, rid)
    await _done(client, rid, ok)
    return token


async def _works(client, token) -> bool:
    return (await client.get("/teams", headers={"Authorization": f"Bearer {token}"})).status_code == 200


async def test_a_tool_added_from_the_app_gets_a_token_with_a_name_only_this_route_makes(client, db):
    rid = await _ask(client, kind="connect_tool", payload={"target": "claude-code"})
    # not before the helper has claimed it
    assert (await client.post(f"/local/helper/{rid}/token", headers=HELPER)).status_code == 409
    await client.post("/local/helper/claim", headers=HELPER)
    r = await client.post(f"/local/helper/{rid}/token", headers=HELPER)
    assert r.status_code == 200, r.text
    assert set(r.json()) == {"token"}
    token = r.json()["token"]
    assert token.startswith("scr_")
    user, row = await apitokens.user_for_token(db, token)
    assert user.email == "a@example.com"
    assert row.name == "Claude Code (added by ScrutifAI)"
    # it works where the tool uses it, and it is never kept on the request
    assert await _works(client, token)
    assert token not in (await client.get(f"/local/requests/{rid}", headers=A)).text
    await _done(client, rid)
    assert (await client.post(f"/local/helper/{rid}/token", headers=HELPER)).status_code == 409


async def test_every_tool_the_command_knows_has_its_own_token_name(client, db):
    assert local.CONNECT_TOOL_NAMES == {
        "claude-code": "Claude Code", "claude-desktop": "Claude Desktop", "codex": "Codex", "gemini": "Gemini CLI",
        "cursor": "Cursor", "vscode": "VS Code", "windsurf": "Windsurf", "opencode": "opencode",
        "grok": "Grok Build", "muse": "Muse Code",
    }
    # the same ids and names as the command's own list (cli/src/connect/targets.ts TARGETS)
    text = (Path(__file__).resolve().parents[2] / "cli" / "src" / "connect" / "targets.ts").read_text(encoding="utf-8")
    pairs = dict(re.findall(r"^  id: '([a-z-]+)',\n  name: '([^']+)',$", text, re.M))
    assert pairs == local.CONNECT_TOOL_NAMES
    for target, name in local.CONNECT_TOOL_NAMES.items():
        # the whole name is kept: a cut name would no longer be the route's own
        assert local.connect_token_name(target) == name + ADDED and len(name + ADDED) <= apitokens.NAME_MAX
        token = await _add(client, target)
        _user, row = await apitokens.user_for_token(db, token)
        assert row.name == name + ADDED


async def test_asking_for_a_tools_token_ends_nothing_and_a_finished_add_ends_the_ones_before_it(client, db):
    first = await _add(client, "codex")
    other = await _add(client, "cursor")
    theirs = await _add(client, "codex", headers=B)  # the same tool for another user of this install
    user, _row = await apitokens.user_for_token(db, first)
    uid = user.id
    # R6-3: the second press makes its token while the first one still works, so a write that fails on the PC
    # leaves the tool with a token that works
    rid = await _connect(client, "codex")
    second = await _token(client, rid)
    assert second != first
    assert await _works(client, first) and await _works(client, second)
    # the PC says the tool holds the new one: now the one before it is ended
    await _done(client, rid)
    assert not await _works(client, first)
    for live in (second, other, theirs):
        assert await _works(client, live)
    assert sorted(t.name for t in await apitokens.list_for(db, uid)) == ["Codex" + ADDED, "Cursor" + ADDED]
    # pressed many times, they never pile up
    for _ in range(apitokens.MAX_LIVE + 2):
        last = await _add(client, "codex")
    assert await _works(client, last) and not await _works(client, second)
    assert len(await apitokens.list_for(db, uid)) == 2


async def test_an_add_that_failed_on_the_pc_ends_no_token(client, db):
    first = await _add(client, "cursor")
    # N4: the tool's settings could not be written, so the tool still holds the first token
    stray = await _add(client, "cursor", ok=False)
    assert await _works(client, first) and await _works(client, stray)
    # the next add that works ends both: the tool holds only the newest
    third = await _add(client, "cursor")
    assert await _works(client, third)
    assert not await _works(client, first) and not await _works(client, stray)


async def test_a_token_the_user_named_like_a_tool_and_a_sign_in_under_that_name_are_never_ended(client, db):
    first = await _add(client, "codex")
    user, _row = await apitokens.user_for_token(db, first)
    # N1: typed on the Connect page under the tool's own name, for example for the same tool inside WSL
    _row, typed = await apitokens.create(db, user, "Codex")
    # a sign-in of the tool itself (api/oauth.py: the row's name is the name the client gave)
    oauth, oauth_hash, last4 = apitokens.new_token()
    now = datetime.now(timezone.utc)
    db.add(ApiToken(id=uuid.uuid4(), user_id=user.id, name="Codex", token_hash=oauth_hash, last4=last4, created_at=now, expires_at=now + timedelta(days=30)))
    await db.commit()
    second = await _add(client, "codex")
    assert not await _works(client, first)
    for live in (typed, oauth, second):
        assert await _works(client, live)
    assert sorted(t.name for t in await apitokens.list_for(db, user.id)) == ["Codex", "Codex", "Codex" + ADDED]


async def test_two_adds_of_one_tool_at_once_each_keeps_its_own_token_and_the_one_still_in_work(client, db):
    # R7-2 case 1: add A's `done` comes after add B has made its token (two tabs). The helper writes B's token into
    # the tool after A's, so the tool ends up with B's.
    first = await _add(client, "codex")
    a = await _connect(client, "codex")
    token_a = await _token(client, a)
    b = await _connect(client, "codex")
    token_b = await _token(client, b)
    await _done(client, a)
    # A's done ends the ones before it. It keeps its own, and B's, which the helper is about to write
    assert not await _works(client, first)
    assert await _works(client, token_a) and await _works(client, token_b)
    await _done(client, b)
    assert not await _works(client, token_a) and await _works(client, token_b)
    assert local.MADE == {}, "nothing is remembered once the requests are finished"
    # and when B's write fails on the PC, the tool still holds A's token, which works
    a = await _connect(client, "cursor")
    token_a = await _token(client, a)
    b = await _connect(client, "cursor")
    token_b = await _token(client, b)
    await _done(client, a)
    await _done(client, b, ok=False)
    assert await _works(client, token_a) and await _works(client, token_b)
    assert local.MADE == {}


async def test_done_keeps_the_token_this_request_made_also_when_the_clock_was_set_back(client, db):
    # R7-2 case 3: the server's clock went back between two adds, so the new token has the older date
    first = await _add(client, "codex")
    rid = await _connect(client, "codex")
    second = await _token(client, rid)
    _user, old_row = await apitokens.user_for_token(db, first)
    _user, new_row = await apitokens.user_for_token(db, second)
    new_row.created_at = old_row.created_at - timedelta(hours=1)
    await db.commit()
    await _done(client, rid)
    assert await _works(client, second) and not await _works(client, first)


async def test_a_request_that_made_no_token_ends_none(client, db):
    first = await _add(client, "claude-code")
    stray = await _add(client, "claude-code", ok=False)
    # the tool signs in by itself on this PC (Claude Code on Linux or Mac), so the helper asks for no token
    rid = await _connect(client, "claude-code")
    await _done(client, rid)
    assert await _works(client, first) and await _works(client, stray)
    # the same when the API was started again between the token call and done: what it remembered is gone
    rid = await _connect(client, "claude-code")
    third = await _token(client, rid)
    local.MADE.clear()
    await _done(client, rid)
    for live in (first, stray, third):
        assert await _works(client, live)


async def test_what_a_token_call_remembers_is_dropped_with_the_request(client, db, monkeypatch):
    rid = await _connect(client, "codex")
    token = await _token(client, rid)
    _user, row = await apitokens.user_for_token(db, token)
    assert [made for _put, made in local.MADE.values()] == [row.id]
    # only the token's id is kept, never the token
    assert token not in repr(local.MADE)
    # a request that ends without `done` (the helper's window was closed): the page's next read drops it
    await db.execute(LocalRequest.__table__.update().values(heartbeat_at=datetime.now(timezone.utc) - local.RUNNING_TTL - timedelta(seconds=5)))
    await db.commit()
    assert (await client.get(f"/local/requests/{rid}", headers=A)).json()["status"] == "failed"
    assert local.MADE == {}
    # and one nobody reads again goes after MADE_TTL, at the next request anybody makes
    rid = await _connect(client, "codex")
    await _token(client, rid)
    assert len(local.MADE) == 1
    real = time.monotonic()
    monkeypatch.setattr(local.time, "monotonic", lambda: real + local.MADE_TTL + 1)
    await _ask(client)
    assert local.MADE == {}


async def test_a_token_typed_with_the_exact_name_this_route_gives_is_ended_like_the_routes_own(client, db):
    # R7-2 case 2: the token table has no field that says who made a token, so the name is all there is. The
    # documents say so (SECURITY.md: "ends the older tokens of that exact name").
    first = await _add(client, "codex")
    user, _row = await apitokens.user_for_token(db, first)
    _row, typed = await apitokens.create(db, user, "Codex" + ADDED)
    _row, near = await apitokens.create(db, user, "Codex (added by me)")
    second = await _add(client, "codex")
    assert not await _works(client, first) and not await _works(client, typed)
    assert await _works(client, near) and await _works(client, second)


@pytest.mark.parametrize("payload", [{}, {"target": "notepad"}, {"target": ""}, {"target": 7}, {"target": ["codex"]}, {"tool": "codex"}, {"target": "Codex"}])
async def test_a_tool_the_server_does_not_know_gets_no_token(client, db, payload):
    rid = await _ask(client, kind="connect_tool", payload=payload)
    await client.post("/local/helper/claim", headers=HELPER)
    r = await client.post(f"/local/helper/{rid}/token", headers=HELPER)
    assert r.status_code == 409
    assert r.json()["detail"] == "ScrutifAI does not know that tool."
    user = (await db.execute(select(User).where(User.email == "a@example.com"))).scalar_one()
    assert await apitokens.list_for(db, user.id) == []
    # and its done ends nothing either
    await _done(client, rid)


async def test_too_many_tokens_for_a_tool_says_what_to_do_and_ends_none(client, db):
    first = await _add(client, "codex")
    user, _row = await apitokens.user_for_token(db, first)
    typed = [(await apitokens.create(db, user, f"typed {n}"))[1] for n in range(apitokens.MAX_LIVE - 1)]
    for target in ("codex", "cursor"):
        r = await client.post(f"/local/helper/{await _connect(client, target)}/token", headers=HELPER)
        assert r.status_code == 409 and "Connect page" in r.json()["detail"]
    for live in (first, *typed):
        assert await _works(client, live)


async def test_a_team_start_still_gets_the_agents_token_and_ends_no_other(client, db):
    kept = await _add(client, "codex")
    tokens = []
    for _ in range(2):
        rid = await _ask(client, kind="start_team", payload={"task": "x", "members": []})
        await client.post("/local/helper/claim", headers=HELPER)
        tokens.append(await _token(client, rid))
        await _done(client, rid)
    for live in (kept, *tokens):
        assert await _works(client, live)


async def test_a_running_request_fails_when_the_helper_stops_answering(client, db):
    # F6: the helper window was closed (or the PC restarted) in the middle of a request
    rid = await _ask(client)
    await client.post("/local/helper/claim", headers=HELPER)
    row = await db.get(LocalRequest, uuid.UUID(rid), populate_existing=True)
    assert row.heartbeat_at is not None  # the claim is the first sign of life
    old = datetime.now(timezone.utc) - local.RUNNING_TTL - timedelta(seconds=5)
    row.claimed_at = old
    row.heartbeat_at = old
    await db.commit()
    got = (await client.get(f"/local/requests/{rid}", headers=A)).json()
    assert (got["status"], got["message"]) == ("failed", local.STOPPED)
    # nobody but the helper can bring it back: reading it again leaves it failed
    assert (await client.get(f"/local/requests/{rid}", headers=A)).json()["status"] == "failed"


@pytest.mark.parametrize("sign", ["beat", "progress", "done"])
async def test_a_helper_that_was_only_away_gets_its_request_back(client, db, sign):
    # RR-5: the PC slept or the API was restarted for longer than RUNNING_TTL in the middle of a long install or
    # sign-in. The page read the request before the helper's next sign of life, so it was failed as stopped. The
    # helper is alive: its next call brings the request back, and its result is kept.
    rid = await _ask(client)
    await client.post("/local/helper/claim", headers=HELPER)
    row = await db.get(LocalRequest, uuid.UUID(rid), populate_existing=True)
    row.claimed_at = row.heartbeat_at = datetime.now(timezone.utc) - local.RUNNING_TTL - timedelta(seconds=5)
    await db.commit()
    got = (await client.get(f"/local/requests/{rid}", headers=A)).json()
    assert (got["status"], got["message"]) == ("failed", local.STOPPED)
    body = {"beat": {}, "progress": {"json": {"message": "Installing"}}, "done": {"json": {"ok": True, "message": "Ready"}}}[sign]
    r = await client.post(f"/local/helper/{rid}/{sign}", headers=HELPER, **body)
    assert r.status_code == 200 and r.json() == {"ok": True}, r.text
    got = (await client.get(f"/local/requests/{rid}", headers=A)).json()
    want = {"beat": ("running", ""), "progress": ("running", "Installing"), "done": ("done", "Ready")}[sign]
    assert (got["status"], got["message"]) == want
    row = await db.get(LocalRequest, uuid.UUID(rid), populate_existing=True)
    assert (row.finished_at is None) == (sign != "done")
    assert row.heartbeat_at > datetime.now(timezone.utc) - timedelta(seconds=30)


async def test_only_a_request_that_failed_for_silence_comes_back(client, db):
    # a request the helper itself ended, and one nobody claimed in time, stay as they are
    ended = await _ask(client)
    await client.post("/local/helper/claim", headers=HELPER)
    await client.post(f"/local/helper/{ended}/done", json={"ok": False, "message": "No"}, headers=HELPER)
    late = await _ask(client)
    row = await db.get(LocalRequest, uuid.UUID(late), populate_existing=True)
    row.created_at = datetime.now(timezone.utc) - local.QUEUE_TTL - timedelta(seconds=5)
    await db.commit()
    assert (await client.get(f"/local/requests/{late}", headers=A)).json()["message"] == local.NOT_OPEN
    for rid in (ended, late):
        assert (await client.post(f"/local/helper/{rid}/beat", headers=HELPER)).status_code == 409
        assert (await client.post(f"/local/helper/{rid}/progress", json={"message": "x"}, headers=HELPER)).status_code == 409
        assert (await client.post(f"/local/helper/{rid}/done", json={"ok": True, "message": "late"}, headers=HELPER)).status_code == 409
        assert (await client.get(f"/local/requests/{rid}", headers=A)).json()["status"] == "failed"
    # and a stopped request gets no token back either: only a beat, a progress line or the result revive it
    stopped = await _ask(client, kind="start_team")
    await client.post("/local/helper/claim", headers=HELPER)
    row = await db.get(LocalRequest, uuid.UUID(stopped), populate_existing=True)
    row.claimed_at = row.heartbeat_at = datetime.now(timezone.utc) - local.RUNNING_TTL - timedelta(seconds=5)
    await db.commit()
    await client.get(f"/local/requests/{stopped}", headers=A)
    assert (await client.post(f"/local/helper/{stopped}/token", headers=HELPER)).status_code == 409


@pytest.mark.parametrize("sign", ["beat", "progress"])
async def test_a_helper_that_still_answers_keeps_its_request_running(client, db, sign):
    # a long sign-in or install: claimed long ago, but the helper said it is still working a moment ago
    rid = await _ask(client)
    await client.post("/local/helper/claim", headers=HELPER)
    row = await db.get(LocalRequest, uuid.UUID(rid), populate_existing=True)
    old = datetime.now(timezone.utc) - local.RUNNING_TTL - timedelta(minutes=9)
    row.claimed_at = old
    row.heartbeat_at = old
    await db.commit()
    body = {"json": {"message": "Installing"}} if sign == "progress" else {}
    r = await client.post(f"/local/helper/{rid}/{sign}", headers=HELPER, **body)
    assert r.status_code == 200 and r.json() == {"ok": True}, r.text
    assert (await client.get(f"/local/requests/{rid}", headers=A)).json()["status"] == "running"
    row = await db.get(LocalRequest, uuid.UUID(rid), populate_existing=True)
    assert row.heartbeat_at > old + timedelta(minutes=9)


async def test_a_stopped_helper_fails_its_requests_without_anyone_reading_them(client, db):
    # the next claim (a helper that was started again) clears what the old one left behind
    rid = await _ask(client)
    await client.post("/local/helper/claim", headers=HELPER)
    row = await db.get(LocalRequest, uuid.UUID(rid), populate_existing=True)
    row.claimed_at = row.heartbeat_at = datetime.now(timezone.utc) - local.RUNNING_TTL - timedelta(seconds=5)
    await db.commit()
    assert (await client.post("/local/helper/claim", headers=HELPER)).status_code == 204
    row = await db.get(LocalRequest, uuid.UUID(rid), populate_existing=True)
    assert (row.status, row.message) == ("failed", local.STOPPED)
    assert row.finished_at is not None


async def test_a_key_that_did_not_reach_the_helper_fails_the_request(client, db):
    # F7: the API was restarted between the press and the claim, so the key in its memory is gone. The helper must not
    # get the request without the key (it would report "ready" with an older saved key).
    key = "sk-test-lost-123456"
    rid = await _ask(client, payload={"tool": "opencode", "provider": "openai", "apiKey": key, "model": "gpt-x"})
    assert uuid.UUID(rid) in local.SECRETS  # kept before the row can be claimed
    local.SECRETS.clear()
    later = await _ask(client, payload={"tool": "claude"})
    claimed = (await client.post("/local/helper/claim", headers=HELPER)).json()
    assert claimed["id"] == later  # the request without its key is skipped, the next one is served
    got = (await client.get(f"/local/requests/{rid}", headers=A)).json()
    assert (got["status"], got["message"]) == ("failed", local.KEY_LOST)


async def test_the_helper_is_not_told_whether_a_key_was_typed(client):
    rid = await _ask(client, payload={"tool": "opencode", "provider": "openai", "apiKey": "sk-test-abc-123456", "model": "m"})
    claimed = (await client.post("/local/helper/claim", headers=HELPER)).json()
    assert claimed == {"id": rid, "kind": "install_agent",
                       "payload": {"tool": "opencode", "provider": "openai", "apiKey": "sk-test-abc-123456", "model": "m"}}


async def test_a_page_cannot_say_a_key_was_typed_without_one(client):
    # `has_key` is the server's own mark: one sent by a page is dropped
    rid = await _ask(client, payload={"tool": "claude", "has_key": True})
    assert (await client.post("/local/helper/claim", headers=HELPER)).json() == {"id": rid, "kind": "install_agent", "payload": {"tool": "claude"}}


async def test_a_key_nobody_claims_leaves_the_memory_on_its_own(client, monkeypatch):
    # F8: no later call is needed to forget it (the helper and the tab may both be closed)
    import asyncio

    monkeypatch.setattr(local, "SECRET_TTL", 0.05)
    rid = await _ask(client, payload={"tool": "opencode", "provider": "openai", "apiKey": "sk-test-timer-123456", "model": "m"})
    assert uuid.UUID(rid) in local.SECRETS
    await asyncio.sleep(0.3)
    assert local.SECRETS == {}


async def test_finished_requests_older_than_a_day_are_deleted(client, db):
    # F16: every visit to Home or Connect adds a row
    old = await _ask(client, kind="agent_status", payload={})
    fresh = await _ask(client, kind="agent_status", payload={})
    for _ in range(2):
        rid = (await client.post("/local/helper/claim", headers=HELPER)).json()["id"]
        await client.post(f"/local/helper/{rid}/done", json={"ok": True, "message": ""}, headers=HELPER)
    row = await db.get(LocalRequest, uuid.UUID(old), populate_existing=True)
    row.finished_at = datetime.now(timezone.utc) - local.KEEP_FINISHED - timedelta(minutes=1)
    await db.commit()
    await _ask(client, kind="agent_status", payload={})
    assert (await client.get(f"/local/requests/{old}", headers=A)).status_code == 404
    assert (await client.get(f"/local/requests/{fresh}", headers=A)).json()["status"] == "done"


def test_the_words_a_person_reads_name_no_command():
    for text in (local.NOT_OPEN, local.STOPPED, local.KEY_LOST):
        assert "scrutifai up" not in text and "scrutifai start" not in text and "(" not in text


def test_the_test_secret_is_long_enough_for_the_local_token_rule():
    assert len(SECRET) >= 32


async def test_unknown_ids_are_404_for_the_helper(client):
    for path in ("progress", "done", "token", "beat"):
        body = {"message": "x"} if path == "progress" else {"ok": True, "message": ""}
        assert (await client.post(f"/local/helper/{uuid.uuid4()}/{path}", json=body, headers=HELPER)).status_code == 404
        assert (await client.post(f"/local/helper/nope/{path}", json=body, headers=HELPER)).status_code == 404


def test_the_migration_follows_0054_and_matches_the_model():
    import importlib.util
    from pathlib import Path

    path = Path(__file__).resolve().parents[2] / "db" / "alembic" / "versions" / "0055_local_requests.py"
    spec = importlib.util.spec_from_file_location("mig0055_local_requests", path)
    mig = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mig)
    assert (mig.revision, mig.down_revision) == ("0055_local_requests", "0054")
    text = path.read_text(encoding="utf-8")
    for column in LocalRequest.__table__.columns:
        assert f'sa.Column("{column.name}"' in text, column.name
    for index in LocalRequest.__table__.indexes:
        assert f'"{index.name}"' in text, index.name


# -- the rules of api/local_auth.py hold for these routes --------------------------------------------


@pytest.mark.parametrize("short", ["x" * 31, "local-secret"])
async def test_a_local_token_under_32_characters_opens_nothing(client, monkeypatch, short):
    rid = await _ask(client)
    monkeypatch.setattr(settings, "local_token", short)
    headers = {"Authorization": f"Bearer {short}"}
    for path, body in (
        ("/local/helper/claim", None),
        ("/local/helper/token", None),
        (f"/local/helper/{rid}/progress", {"message": "x"}),
        (f"/local/helper/{rid}/beat", None),
        (f"/local/helper/{rid}/done", {"ok": True, "message": ""}),
        (f"/local/helper/{rid}/token", None),
    ):
        assert (await client.post(path, json=body, headers=headers)).status_code == 401, path


async def test_a_request_under_another_host_name_is_refused(client):
    # a page on another site that points its own name at this PC still sends its own name as Host
    for host in ("evil.example", "test.evil.example", "localhost.evil.example:8000"):
        r = await client.post("/local/helper/claim", headers={**HELPER, "Host": host})
        assert r.status_code == 400, host
        r = await client.post("/local/requests", json={"kind": "agent_status", "payload": {}}, headers={**A, "Host": host})
        assert r.status_code == 400, host
    assert (await client.post("/local/helper/claim", headers={**HELPER, "Host": "127.0.0.1:8000"})).status_code == 204


async def test_another_site_cannot_ask_this_pc_with_the_owners_cookie(client, monkeypatch):
    monkeypatch.setattr(settings, "dev_auth", False)
    local_auth.USED_CODES.clear()
    code = local_auth.make_sign_in_code(SECRET, int(time.time()) + 300, secrets.token_hex(16))
    assert (await client.get("/auth/local", params={"code": code})).status_code == 303  # the owner's cookie is set
    body = {"kind": "start_team", "payload": {"task": "x"}}
    for origin in ("http://evil.example", "null", "https://test"):
        r = await client.post("/local/requests", json=body, headers={"Origin": origin})
        assert r.status_code == 403 and "another site" in r.json()["detail"], origin
    assert (await client.post("/local/helper/claim", headers=HELPER)).status_code == 204  # nothing was queued
    r = await client.post("/local/requests", json=body, headers={"Origin": "http://test"})
    assert r.status_code == 201, r.text
    # the cookie is not the helper's sign-in
    assert (await client.post("/local/helper/claim")).status_code == 401
    assert (await client.post("/local/helper/token")).status_code == 401


# -- this PC's own token (POST /local/helper/token) --------------------------------------------------


async def _owner(db) -> User | None:
    return (await db.execute(select(User).where(User.email == local_auth.LOCAL_OWNER_EMAIL))).scalar_one_or_none()


async def test_the_helper_gets_a_token_for_this_pcs_owner(client, db):
    assert await _owner(db) is None  # nobody opened the sign-in link yet: the owner is made here
    r = await client.post("/local/helper/token", headers=HELPER)
    assert r.status_code == 200, r.text
    assert set(r.json()) == {"token"}
    token = r.json()["token"]
    assert token.startswith("scr_")
    owner = await _owner(db)
    assert owner is not None
    rows = await apitokens.list_for(db, owner.id)
    assert [t.name for t in rows] == [local.HELPER_TOKEN_NAME] == ["This PC"]
    # the token itself is in no row
    assert token not in str([(t.name, t.token_hash, t.last4) for t in rows])
    # it signs in as the owner, the same one the sign-in link makes
    user, _token_row = await apitokens.user_for_token(db, token)
    assert user.email == local_auth.LOCAL_OWNER_EMAIL
    assert (await client.get("/teams", headers={"Authorization": f"Bearer {token}"})).status_code == 200
    # the helper's check of a saved token: a team nobody has, 404 with a live token and 401 without
    assert (await client.get(f"/teams/{uuid.UUID(int=0)}", headers={"Authorization": f"Bearer {token}"})).status_code == 404
    assert (await client.get(f"/teams/{uuid.UUID(int=0)}", headers={"Authorization": "Bearer scr_nope"})).status_code == 401


async def test_a_new_token_for_this_pc_replaces_the_old_one_and_leaves_the_others(client, db):
    first = (await client.post("/local/helper/token", headers=HELPER)).json()["token"]
    owner = await _owner(db)
    _row, typed = await apitokens.create(db, owner, "My laptop")
    _row, agents = await apitokens.create(db, owner, local.AGENT_TOKEN_NAME)
    second = (await client.post("/local/helper/token", headers=HELPER)).json()["token"]
    assert second != first
    assert (await client.get("/teams", headers={"Authorization": f"Bearer {first}"})).status_code == 401
    for live in (second, typed, agents):
        assert (await client.get("/teams", headers={"Authorization": f"Bearer {live}"})).status_code == 200
    names = sorted(t.name for t in await apitokens.list_for(db, owner.id))
    assert names == sorted(["My laptop", local.AGENT_TOKEN_NAME, local.HELPER_TOKEN_NAME])
    # asked many times, they never pile up
    for _ in range(apitokens.MAX_LIVE + 2):
        assert (await client.post("/local/helper/token", headers=HELPER)).status_code == 200
    assert len(await apitokens.list_for(db, owner.id)) == 3


@pytest.mark.parametrize("headers", [{}, {"Authorization": "Bearer wrong-wrong-wrong-wrong-wrong-wrong-wrong"}, {"Authorization": f"Basic {SECRET}"}, A])
async def test_the_token_for_this_pc_needs_the_local_token(client, db, headers):
    r = await client.post("/local/helper/token", headers=headers)
    assert r.status_code == 401
    assert "token" not in r.json()
    assert await _owner(db) is None  # and nothing was made


async def test_a_closed_owner_gets_no_token(client, db):
    await client.post("/local/helper/token", headers=HELPER)
    owner = await _owner(db)
    owner.closed_at = datetime.now(timezone.utc)
    await db.commit()
    r = await client.post("/local/helper/token", headers=HELPER)
    assert r.status_code == 403


async def test_an_owner_with_too_many_tokens_is_told_what_to_do(client, db):
    await client.post("/local/helper/token", headers=HELPER)
    owner = await _owner(db)
    for n in range(apitokens.MAX_LIVE - 1):
        await apitokens.create(db, owner, f"typed {n}")
    assert (await client.post("/local/helper/token", headers=HELPER)).status_code == 200  # its own old one makes room
    for t in await apitokens.list_for(db, owner.id):
        if t.name == local.HELPER_TOKEN_NAME:
            await apitokens.revoke(db, owner.id, t.id)
    await apitokens.create(db, owner, "one more")
    r = await client.post("/local/helper/token", headers=HELPER)
    assert r.status_code == 409 and "Connect page" in r.json()["detail"]
