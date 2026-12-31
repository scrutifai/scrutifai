"""GitHub repositories plugged into a team's computers (api/github.py, api/routes/github.py; migration 0059): the
owner saves one GitHub access token, a team names up to 5 repositories when it starts, and every list that describes
the team carries them. GitHub's answer is faked here: no test calls github.com, and the token in these tests is made
up. What a computer is sent when it becomes ready is in tests/api/test_github_setup.py."""

import importlib.util
import json
import logging
import uuid
from pathlib import Path

import httpx
import pytest
import sqlalchemy as sa
from fastapi import HTTPException
from sqlalchemy import select

from api import github as github_mod
from api import teams as teams_mod
from api.routes import mcp as mcp_mod
from core.settings import settings
from db.models import GitHubToken, RunEvent, Team, TeamMessage
from tests.api.test_mcp import FakeHub, _settings, _token, call, hub, rpc, text_of  # noqa: F401  (fixtures)
from tests.api.test_team_tree import _member_head  # noqa: F401
from tests.api.test_teams_v2 import H, SONNET, _feed, _new, _running, _teams_on, mcall  # noqa: F401

ROOT = Path(__file__).resolve().parents[2]
TOKEN = "github_pat_" + "A1b2C3d4E5" * 4  # made up: no account has it
OTHER = "ghp_" + "Z9y8X7w6V5" * 3
SECRET = "s" * 40  # the install's own secret (SCRUTIFAI_LOCAL_TOKEN)


class FakeGitHub:
    """What api.github.com would say. Keeps every request it got, so a test can see that only GitHub got the token."""

    def __init__(self):
        self.status = 200
        self.body: dict | str = {"login": "octo-owner", "id": 4242}
        self.headers: dict = {}
        self.fail: Exception | None = None
        self.requests: list[httpx.Request] = []

    def handler(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        if self.fail is not None:
            raise self.fail
        if isinstance(self.body, str):
            return httpx.Response(self.status, text=self.body, headers=self.headers)
        return httpx.Response(self.status, json=self.body, headers=self.headers)


@pytest.fixture(autouse=True)
def gh(monkeypatch):
    fake = FakeGitHub()
    monkeypatch.setattr(github_mod, "_client", lambda: httpx.AsyncClient(transport=httpx.MockTransport(fake.handler)))
    monkeypatch.setattr(settings, "local_token", SECRET)
    monkeypatch.setattr(github_mod, "set_up_soon", lambda *a, **k: None)  # no computer is asked anything here
    return fake


async def _save(client, token=TOKEN, headers=H):
    return await client.put("/account/github", json={"token": token}, headers=headers)


async def _state(client, headers=H):
    r = await client.get("/account/github", headers=headers)
    assert r.status_code == 200, r.text
    return r.json()


async def _rows(db) -> list[GitHubToken]:
    rows = (await db.execute(select(GitHubToken).execution_options(populate_existing=True))).scalars().all()
    await db.commit()
    return list(rows)


# -- repository names (G3) ----------------------------------------------------------------------------


def test_a_repository_is_owner_and_name_in_githubs_own_characters():
    ok = github_mod.clean_repo
    assert ok("octocat/hello-world") == "octocat/hello-world"
    assert ok("  Acme-Inc/site.web_2  ") == "Acme-Inc/site.web_2"
    assert ok("acme/.github") == "acme/.github"
    assert ok("a/b") == "a/b"
    assert ok("a" * 39 + "/" + "n" * 100) == "a" * 39 + "/" + "n" * 100


def test_a_full_github_address_is_kept_as_owner_and_name():
    ok = github_mod.clean_repo
    for typed in (
        "https://github.com/octocat/hello-world", "https://github.com/octocat/hello-world.git",
        "https://github.com/octocat/hello-world/", "github.com/octocat/hello-world", "octocat/hello-world.git",
        "https://www.github.com/octocat/hello-world", "HTTPS://GitHub.com/octocat/hello-world",
    ):
        assert ok(typed) == "octocat/hello-world", typed


BAD_REPOS = [
    "", "   ", "octocat", "octocat/", "/hello", "octocat/hello/world", "octocat//hello", "octocat/.", "octocat/..",
    "octocat/...", "../..", "./x", "octocat/.git", "octocat/x.git.git", "-octocat/x", "octocat-/x", "octo--cat/x",
    "a" * 40 + "/x", "octocat/" + "n" * 101, "octo cat/x", "octocat/he llo", "octocat/hello\nworld", "octocat/x;rm -rf ~",
    "octocat/$(id)", "octocat/`id`", "octocat/x'y", 'octocat/x"y', "octocat/x?y=1", "octocat/x#frag", "octocat/x@y",
    "octo.cat/x", "octo_cat/x", "octocat\\x", "öcto/x", "octocat/héllo", "ｏctocat/x",
    # another site, or GitHub's name used as a trick
    "https://gitlab.com/octocat/hello", "https://github.com.evil.example/octocat/hello",
    "https://evil.example/github.com/octocat/hello", "https://github.com@evil.example/octocat/hello",
    "https://user:pass@github.com/octocat/hello", "http://github.com/octocat/hello",
    "https://github.com/octocat/hello/tree/main", "https://github.com/octocat/hello?tab=readme",
    "git@github.com:octocat/hello.git", "ssh://git@github.com/octocat/hello", "file:///etc/passwd",
    "https://github.com/octocat", "https://github.com//hello",
]


def test_a_bad_repository_name_is_refused_in_plain_words():
    for bad in BAD_REPOS:
        with pytest.raises(HTTPException) as e:
            github_mod.clean_repo(bad)
        assert e.value.status_code == 422 and "owner/name" in e.value.detail, (bad, e.value.detail)
    for not_text in (None, 5, True, ["a/b"], {"repo": "a/b"}):
        with pytest.raises(HTTPException) as e:
            github_mod.clean_repo(not_text)
        assert e.value.status_code == 422 and "owner/name" in e.value.detail


def test_a_team_names_at_most_five_repositories_each_once():
    ok = github_mod.clean_repos
    assert github_mod.REPOS_MAX == 5
    assert ok(None) == [] and ok([]) == []
    assert ok(["a/one", "https://github.com/b/two.git"]) == ["a/one", "b/two"]
    assert ok(["a/one", "A/One", "a/one.git"]) == ["a/one"]  # the same repository typed three ways
    assert len(ok([f"a/r{i}" for i in range(5)])) == 5
    for bad, says in (
        ([f"a/r{i}" for i in range(6)], "at most 5"), ("a/one", "a list"), ({"a": 1}, "a list"), (7, "a list"),
        (["a/one", 7], "owner/name"), (["a/site", "b/site"], "same name"), (["a/Site", "b/site"], "same name"),
    ):
        with pytest.raises(HTTPException) as e:
            ok(bad)
        assert e.value.status_code == 422 and says in e.value.detail, (bad, e.value.detail)


def test_each_repository_has_its_folder_on_the_computer():
    assert github_mod.folder("acme/site") == "/home/agent/repos/site"
    assert github_mod.described(["acme/site", "acme/.github"]) == [
        {"repo": "acme/site", "folder": "/home/agent/repos/site"},
        {"repo": "acme/.github", "folder": "/home/agent/repos/.github"},
    ]


# -- the token: save, state, remove (G1) -----------------------------------------------------------------


async def test_the_owner_saves_a_token_sees_who_it_is_and_removes_it(client, db, gh):
    assert await _state(client) == {"connected": False, "login": None, "saved_at": None, "problem": None}
    r = await _save(client)
    assert r.status_code == 200, r.text
    saved = r.json()
    assert (saved["connected"], saved["login"], saved["problem"]) == (True, "octo-owner", None)
    assert saved["saved_at"] and await _state(client) == saved
    # GitHub was asked who the token belongs to, with the token in a header and nowhere else
    [asked] = gh.requests
    assert (asked.method, str(asked.url)) == ("GET", "https://api.github.com/user")
    assert asked.headers["authorization"] == f"Bearer {TOKEN}"
    assert TOKEN not in str(asked.url)
    r = await client.delete("/account/github", headers=H)
    assert r.status_code == 200 and r.json() == {"connected": False, "login": None, "saved_at": None, "problem": None}
    assert await _rows(db) == []
    assert (await client.delete("/account/github", headers=H)).status_code == 200  # nothing to remove: the same answer


async def test_a_new_token_replaces_the_old_one(client, db, gh):
    assert (await _save(client)).status_code == 200
    gh.body = {"login": "second-owner", "id": 7}
    r = await _save(client, OTHER)
    assert r.status_code == 200 and r.json()["login"] == "second-owner"
    [row] = await _rows(db)
    assert (row.login, row.account_id) == ("second-owner", 7)
    assert github_mod.unseal(row.token_enc) == OTHER


async def test_the_token_is_never_in_an_answer(client, db, gh):
    saved = await _save(client)
    for r in (saved, await client.get("/account/github", headers=H), await client.delete("/account/github", headers=H)):
        assert TOKEN not in r.text and TOKEN[-8:] not in r.text and TOKEN[:16] not in r.text
        assert set(r.json()) == {"connected", "login", "saved_at", "problem"}


async def test_a_token_with_spaces_around_it_is_saved_without_them(client, db, gh):
    assert (await _save(client, f"  {TOKEN}\n")).status_code == 200
    assert gh.requests[0].headers["authorization"] == f"Bearer {TOKEN}"
    [row] = await _rows(db)
    assert github_mod.unseal(row.token_enc) == TOKEN


# -- each refusal (G1) ----------------------------------------------------------------------------------


async def test_github_says_no_and_nothing_is_saved(client, db, gh):
    for status, headers in ((401, {}), (403, {}), (404, {})):
        gh.status, gh.body, gh.headers = status, {"message": "Bad credentials"}, headers
        r = await _save(client)
        assert r.status_code == 422, (status, r.text)
        assert "GitHub did not accept this token" in r.json()["detail"]
        assert TOKEN not in r.text and "Bad credentials" not in r.text
    assert await _rows(db) == []
    assert (await _state(client))["connected"] is False


async def test_github_cannot_be_reached_and_nothing_is_saved(client, db, gh):
    cases = [
        (httpx.ConnectError("no route to api.github.com"), 200, {}), (httpx.ReadTimeout("slow"), 200, {}),
        (None, 500, {}), (None, 502, {}), (None, 503, {}), (None, 403, {"x-ratelimit-remaining": "0"}), (None, 429, {}),
    ]
    for fail, status, headers in cases:
        gh.fail, gh.status, gh.body, gh.headers = fail, status, {"message": "down"}, headers
        r = await _save(client)
        assert r.status_code == 502, (fail, status, r.text)
        assert "GitHub could not be reached" in r.json()["detail"] and "Nothing was saved" in r.json()["detail"]
        assert TOKEN not in r.text
    assert await _rows(db) == []


async def test_an_answer_from_github_that_names_nobody_saves_nothing(client, db, gh):
    for body in ({}, {"login": ""}, {"login": 5}, {"login": "bad login!"}, {"login": "x" * 60}, "not json", []):
        gh.body = body if not isinstance(body, list) else "[]"
        r = await _save(client)
        assert r.status_code == 502 and "GitHub could not be reached" in r.json()["detail"], (body, r.text)
    assert await _rows(db) == []


async def test_a_failure_keeps_the_token_that_was_saved_before(client, db, gh):
    assert (await _save(client)).status_code == 200
    gh.status = 401
    assert (await _save(client, OTHER)).status_code == 422
    [row] = await _rows(db)
    assert github_mod.unseal(row.token_enc) == TOKEN and row.login == "octo-owner"


async def test_what_is_not_a_token_is_refused_before_github_is_asked(client, db, gh):
    for bad in ("", "   ", "ghp_with space", "ghp_new\nline", "ghp_" + "a" * 300, "token;rm -rf", "https://x@github.com",
                "ghp_é", 5, None, ["ghp_x"], {"token": "x"}, True):
        r = await client.put("/account/github", json={"token": bad}, headers=H)
        assert r.status_code == 422, (bad, r.text)
        assert "GitHub token" in r.json()["detail"], r.text
    assert gh.requests == [] and await _rows(db) == []


async def test_a_body_that_is_not_what_the_route_takes_never_comes_back(client, db, gh):
    """A wrong field name or a body that is not JSON: the answer says what is wrong and repeats nothing sent."""
    for kwargs in (
        {"json": {"tokn": TOKEN}}, {"json": [TOKEN]}, {"json": TOKEN}, {"content": TOKEN.encode()},
        {"content": b'{"token": "' + TOKEN.encode()}, {"json": {"token": TOKEN, "more": 1}},
    ):
        r = await client.put("/account/github", headers=H, **kwargs)
        assert r.status_code == 422, (kwargs, r.text)
        assert TOKEN not in r.text and TOKEN[:16] not in r.text, r.text
    assert gh.requests == [] and await _rows(db) == []


async def test_only_the_signed_in_owner_reaches_the_token(client, db, gh):
    _, agent = await _token(db, "a@example.com")  # a scr_ token: every agent of a team holds one
    for method, kwargs in (("PUT", {"json": {"token": TOKEN}}), ("GET", {}), ("DELETE", {})):
        assert (await client.request(method, "/account/github", headers=agent, **kwargs)).status_code == 401, method
        assert (await client.request(method, "/account/github", **kwargs)).status_code == 401, method
    assert gh.requests == [] and await _rows(db) == []
    assert (await _save(client)).status_code == 200
    assert (await _state(client, {"X-Dev-User": "b@example.com"}))["connected"] is False  # another account's is its own
    assert (await client.get("/account/github", headers=agent)).status_code == 401


async def test_without_a_secret_of_its_own_the_install_keeps_no_token(client, db, gh, monkeypatch):
    monkeypatch.setattr(settings, "local_token", None)
    monkeypatch.setattr(settings, "file_link_secret", None)
    r = await _save(client)
    assert r.status_code == 503 and "cannot keep a token safely" in r.json()["detail"]
    assert gh.requests == [] and await _rows(db) == []


# -- storage: encrypted with a key made from the install's secret (G2) -----------------------------------


async def test_the_stored_text_is_not_the_token(client, db, gh):
    assert (await _save(client)).status_code == 200
    [row] = await _rows(db)
    assert TOKEN not in row.token_enc and TOKEN[:12] not in row.token_enc and TOKEN[-8:] not in row.token_enc
    raw = (await db.execute(sa.text("select * from github_tokens"))).mappings().one()
    await db.commit()
    assert TOKEN not in json.dumps({k: str(v) for k, v in raw.items()})
    assert set(raw) == {"user_id", "login", "account_id", "token_enc", "created_at"}
    assert github_mod.unseal(row.token_enc) == TOKEN


def test_sealing_twice_gives_two_texts_and_both_open(gh):
    a, b = github_mod.seal(TOKEN), github_mod.seal(TOKEN)
    assert a != b and TOKEN not in a + b
    assert github_mod.unseal(a) == TOKEN == github_mod.unseal(b)


def test_another_secret_or_a_changed_text_opens_nothing(gh, monkeypatch):
    sealed = github_mod.seal(TOKEN)
    assert github_mod.unseal(sealed[:-4] + ("AAAA" if not sealed.endswith("AAAA") else "BBBB")) is None
    assert github_mod.unseal("") is None and github_mod.unseal("not sealed") is None
    monkeypatch.setattr(settings, "local_token", "t" * 40)
    assert github_mod.unseal(sealed) is None  # a copy of the database with another install's secret gives nothing
    monkeypatch.setattr(settings, "local_token", None)
    monkeypatch.setattr(settings, "file_link_secret", None)
    assert github_mod.unseal(sealed) is None
    with pytest.raises(HTTPException):
        github_mod.seal(TOKEN)


def test_the_key_is_made_from_the_secret_and_is_not_the_secret(gh, monkeypatch):
    key = github_mod._key()
    assert key is not None and SECRET.encode() not in key and len(key) == 44  # 32 bytes, base64
    monkeypatch.setattr(settings, "local_token", "t" * 40)
    assert github_mod._key() != key
    monkeypatch.setattr(settings, "local_token", None)
    monkeypatch.setattr(settings, "file_link_secret", "the prototype's own secret")
    assert github_mod._key() not in (None, key)  # an install without the local token: its file-link secret


async def test_a_token_sealed_with_an_old_secret_shows_as_not_connected(client, db, gh, monkeypatch):
    assert (await _save(client)).status_code == 200
    monkeypatch.setattr(settings, "local_token", "t" * 40)  # the owner changed SCRUTIFAI_LOCAL_TOKEN
    state = await _state(client)
    assert state["connected"] is False and state["login"] is None
    assert "Paste it again" in state["problem"]
    assert (await _save(client)).status_code == 200  # pasting it again works
    assert (await _state(client))["connected"] is True


# -- the token in no log (G8) ---------------------------------------------------------------------------


async def test_the_token_is_in_no_log_line(client, db, gh, caplog):
    caplog.set_level(logging.DEBUG)
    assert (await _save(client)).status_code == 200
    gh.status = 401
    assert (await _save(client, OTHER)).status_code == 422
    gh.status, gh.fail = 200, httpx.ConnectError(f"cannot reach GitHub with {OTHER}")  # even an error that names it
    r = await _save(client, OTHER)
    assert r.status_code == 502 and OTHER not in r.text
    await client.delete("/account/github", headers=H)
    said = "\n".join(rec.getMessage() + str(rec.args) + str(rec.exc_info or "") for rec in caplog.records)
    assert TOKEN not in said and OTHER not in said


# -- a team's repositories (G3) --------------------------------------------------------------------------


async def test_a_team_keeps_the_repositories_it_names_when_it_starts(client, db, hub):
    team = await _new(client, db, models=[SONNET], repos=["octocat/hello-world", "https://github.com/acme/site.git"])
    assert team["repos"] == ["octocat/hello-world", "acme/site"]  # POST /teams
    row = await db.get(Team, uuid.UUID(team["id"]), populate_existing=True)
    assert row.repos == ["octocat/hello-world", "acme/site"]
    feed = await _feed(client, team["id"])
    assert feed["repos"] == ["octocat/hello-world", "acme/site"]  # GET /teams/{id}: the team page
    teams = (await client.get("/teams", headers=H)).json()
    assert next(t for t in teams if t["id"] == team["id"])["repos"] == ["octocat/hello-world", "acme/site"]


async def test_a_team_without_repositories_is_as_it_was(client, db, hub):
    team = await _new(client, db, models=[SONNET])
    assert team["repos"] == [] and (await _feed(client, team["id"]))["repos"] == []
    assert (await db.get(Team, uuid.UUID(team["id"]), populate_existing=True)).repos == []


async def test_post_teams_refuses_bad_repositories_and_starts_nothing(client, db, hub):
    await _new(client, db, models=[SONNET])  # the host is there
    before = len(hub.commands)
    for repos, says in ((["octocat/hello/world"], "owner/name"), ([f"a/r{i}" for i in range(6)], "at most 5"),
                        ("octocat/hello", "a list"), (["a/site", "b/site"], "same name")):
        r = await client.post("/teams", json={"name": "Grants", "repos": repos}, headers=H)
        assert r.status_code == 422 and says in r.json()["detail"], (repos, r.text)
    assert len(hub.commands) == before
    assert len((await db.execute(select(Team))).scalars().all()) == 1


async def test_start_team_takes_repos_and_says_where_they_are(client, db, hub):
    await _new(client, db, models=[SONNET])
    _, auth = await _token(db, "a@example.com")
    res = await call(client, auth, "start_team", {"name": "Site", "task": "Fix the footer", "repos": ["acme/site"]})
    assert not res.get("isError"), res
    out = json.loads(text_of(res))
    assert out["repos"] == [{"repo": "acme/site", "folder": "/home/agent/repos/site"}]
    assert "/home/agent/repos/site" in out["note"] and "scrutifai/lead/" in out["note"]
    assert "never push to the default branch" in out["note"].lower()
    row = await db.get(Team, uuid.UUID(out["team_id"]), populate_existing=True)
    assert row.repos == ["acme/site"]
    bad = await call(client, auth, "start_team", {"name": "Site", "repos": ["acme/site/x"]})
    assert bad.get("isError") and "owner/name" in text_of(bad)
    plain = json.loads(text_of(await call(client, auth, "start_team", {"name": "Plain"})))
    assert "repos" not in plain and "repositor" not in plain["note"].lower()  # no repositories: the words are as they were


async def test_the_start_team_tool_explains_repos(client, db, hub):
    _, auth = await _token(db, "a@example.com")
    tools = (await client.post("/mcp", json=rpc("tools/list"), headers=auth)).json()["result"]["tools"]
    start = next(t for t in tools if t["name"] == "start_team")
    repos = start["inputSchema"]["properties"]["repos"]
    assert repos["type"] == "array" and repos["maxItems"] == 5 and repos["items"] == {"type": "string"}
    assert "owner/name" in repos["description"] and "/home/agent/repos" in repos["description"]
    assert "repos" not in start["inputSchema"].get("required", [])
    assert "repos" not in mcp_mod.START_TEAM_TOOL["inputSchema"]["properties"]  # the hosted tool is as it was


# -- the owner plugs repositories into a team that has started (the start form) ---------------------------


async def test_the_owner_sets_a_started_teams_repositories(client, db, hub, monkeypatch):
    asked = []
    monkeypatch.setattr(github_mod, "set_up_soon", lambda sessions, hub_, run_id: asked.append(str(run_id)))
    team = await _new(client, db, models=[SONNET], workers=1)
    await _running(db, team["id"])
    r = await client.put(f"/teams/{team['id']}/repos", json={"repos": ["https://github.com/acme/site", "acme/api"]}, headers=H)
    assert r.status_code == 200, r.text
    assert r.json() == {"repos": ["acme/site", "acme/api"]}
    assert (await db.get(Team, uuid.UUID(team["id"]), populate_existing=True)).repos == ["acme/site", "acme/api"]
    assert sorted(asked) == sorted(m["run_id"] for m in team["members"])  # every running computer copies them now
    lines = (await db.execute(select(TeamMessage.text).where(TeamMessage.sender == "system"))).scalars().all()
    assert lines == ["GitHub repositories of this team: acme/site, acme/api"]
    notes = (await db.execute(select(RunEvent).where(RunEvent.kind == "user_message"))).scalars().all()
    assert len(notes) == 2 and all(n.payload["system"] is True for n in notes)  # each member is told, in its own chat
    assert all("/home/agent/repos/site" in n.payload["text"] and "scrutifai/" in n.payload["text"] for n in notes)
    asked.clear()
    again = await client.put(f"/teams/{team['id']}/repos", json={"repos": ["acme/site", "acme/api"]}, headers=H)
    assert again.status_code == 200 and asked == []  # the same list: nothing is written or sent twice
    assert len((await db.execute(select(TeamMessage).where(TeamMessage.sender == "system"))).scalars().all()) == 1


async def test_setting_repositories_follows_the_rules_and_is_the_owners_alone(client, db, hub):
    team = await _new(client, db, models=[SONNET])
    await _running(db, team["id"])
    url = f"/teams/{team['id']}/repos"
    for repos, says in ((["a/b/c"], "owner/name"), ([f"a/r{i}" for i in range(6)], "at most 5"), ("a/b", "a list")):
        r = await client.put(url, json={"repos": repos}, headers=H)
        assert r.status_code == 422 and says in r.json()["detail"], (repos, r.text)
    assert (await client.put(url, json={}, headers=H)).status_code == 422
    _, agent = await _token(db, "a@example.com")
    assert (await client.put(url, json={"repos": ["a/b"]}, headers=agent)).status_code == 401  # an agent holds this token
    assert (await client.put(url, json={"repos": ["a/b"]}, headers={"X-Dev-User": "b@example.com"})).status_code == 404
    assert (await client.put(f"/teams/{uuid.uuid4()}/repos", json={"repos": ["a/b"]}, headers=H)).status_code == 404
    assert (await db.get(Team, uuid.UUID(team["id"]), populate_existing=True)).repos == []
    assert (await client.post(f"/teams/{team['id']}/stop", headers=H)).status_code == 200
    r = await client.put(url, json={"repos": ["a/b"]}, headers=H)
    assert r.status_code == 409 and "stopped" in r.json()["detail"]


# -- the agents know (G5) --------------------------------------------------------------------------------


async def _init(client, head) -> str:
    return (await client.post("/mcp", json=rpc("initialize", {}), headers=head)).json()["result"]["instructions"]


async def test_a_members_instructions_name_the_repositories_and_the_rules(client, db, hub):
    team = await _new(client, db, models=[SONNET], workers=1, repos=["acme/site", "acme/api"])
    await _running(db, team["id"])
    w1 = await _init(client, await _member_head(db, team["id"], "W1"))
    assert "acme/site in /home/agent/repos/site" in w1 and "acme/api in /home/agent/repos/api" in w1
    assert "scrutifai/w1/" in w1  # the branch of its own, with its label in it
    low = w1.lower()
    for rule in ("commit", "push that branch", "never push to the default branch", "never force-push",
                 "unless the owner says so", "tell the lead the branch name"):
        assert rule in low, rule
    lead = await _init(client, await _member_head(db, team["id"], "Lead"))
    assert "scrutifai/lead/" in lead and "acme/site in /home/agent/repos/site" in lead
    assert "tell the owner the branch names" in lead.lower()
    assert "tell the owner the branch names" not in low  # that part is the Lead's
    assert TOKEN not in w1 + lead


async def test_a_label_with_a_dot_becomes_a_plain_branch_name():
    assert github_mod.branch_prefix("W1") == "scrutifai/w1/"
    assert github_mod.branch_prefix("Lead") == "scrutifai/lead/"
    assert github_mod.branch_prefix("L1·W2") == "scrutifai/l1-w2/"
    assert github_mod.branch_prefix("L1·G2·W3") == "scrutifai/l1-g2-w3/"


async def test_a_team_without_repositories_reads_no_word_about_them(client, db, hub):
    team = await _new(client, db, models=[SONNET], workers=1)
    await _running(db, team["id"])
    for label in ("Lead", "W1"):
        text = await _init(client, await _member_head(db, team["id"], label))
        assert "repositor" not in text.lower() and "/home/agent/repos" not in text
    status = json.loads(text_of(await mcall(client, await _member_head(db, team["id"], "Lead"), "team_status")))
    assert status["repos"] == []


async def test_team_status_lists_the_repositories(client, db, hub):
    team = await _new(client, db, models=[SONNET], workers=1, repos=["acme/site"])
    await _running(db, team["id"])
    for label in ("Lead", "W1"):
        status = json.loads(text_of(await mcall(client, await _member_head(db, team["id"], label), "team_status")))
        assert status["repos"] == [{"repo": "acme/site", "folder": "/home/agent/repos/site"}]
    tools = (await client.post("/mcp", json=rpc("tools/list"), headers=await _member_head(db, team["id"], "W1"))).json()
    status_tool = next(t for t in tools["result"]["tools"] if t["name"] == "team_status")
    assert "repositories" in status_tool["description"]


# -- off on the hosted edition (G7) ----------------------------------------------------------------------


async def test_the_hosted_edition_has_no_github_routes_and_takes_no_repos(client, db, hub, gh, monkeypatch):
    team = await _new(client, db, models=[SONNET], repos=["acme/site"])
    await _running(db, team["id"])
    assert (await _save(client)).status_code == 200
    monkeypatch.setattr(teams_mod.ext, "loaded", "hosted")
    asked = len(gh.requests)
    for method, url, kwargs in (
        ("PUT", "/account/github", {"json": {"token": TOKEN}}), ("GET", "/account/github", {}),
        ("DELETE", "/account/github", {}), ("PUT", f"/teams/{team['id']}/repos", {"json": {"repos": ["a/b"]}}),
    ):
        r = await client.request(method, url, headers=H, **kwargs)
        assert r.status_code == 404 and r.json() == {"detail": "Not Found"}, (method, url, r.text)
    assert len(gh.requests) == asked and len(await _rows(db)) == 1
    r = await client.post("/teams", json={"name": "Grants", "repos": ["acme/site"]}, headers=H)
    assert r.status_code == 422 and "not available here" in r.json()["detail"]
    assert (await client.post("/teams", json={"name": "Grants", "repos": []}, headers=H)).status_code == 201
    _, auth = await _token(db, "a@example.com")
    tools = (await client.post("/mcp", json=rpc("tools/list"), headers=auth)).json()["result"]["tools"]
    start = next(t for t in tools if t["name"] == "start_team")
    assert "repos" not in start["inputSchema"]["properties"] and [start] == mcp_mod._labelled([mcp_mod.START_TEAM_TOOL])
    res = await call(client, auth, "start_team", {"name": "Site", "repos": ["acme/site"]})
    assert res.get("isError") and "not available here" in text_of(res)
    # a team that named repositories before (another edition's row) shows none and tells its agents nothing
    assert (await _feed(client, team["id"]))["repos"] == []
    lead = await _member_head(db, team["id"], "Lead")
    assert "/home/agent/repos" not in await _init(client, lead)
    assert json.loads(text_of(await mcall(client, lead, "team_status")))["repos"] == []


# -- the migration (G2, G3) ------------------------------------------------------------------------------


def _migration():
    path = ROOT / "db" / "alembic" / "versions" / "0059_github_repos.py"
    spec = importlib.util.spec_from_file_location("mig0059", path)
    mig = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mig)
    return mig


def test_migration_0059_comes_after_0058_and_there_is_one_head():
    from alembic.config import Config
    from alembic.script import ScriptDirectory

    mig = _migration()
    assert (mig.revision, mig.down_revision) == ("0059_github_repos", "0058_run_team_job")
    cfg = Config()
    cfg.set_main_option("script_location", str(ROOT / "db" / "alembic"))
    assert ScriptDirectory.from_config(cfg).get_heads() == ["0063_team_subagents"]


async def test_migration_0059_adds_the_table_and_the_column_and_its_downgrade_drops_them(db):
    from alembic.migration import MigrationContext
    from alembic.operations import Operations

    mig = _migration()

    def shape(conn) -> tuple[set, dict, dict]:
        insp = sa.inspect(conn)
        tables = set(insp.get_table_names())
        tokens = {c["name"]: c for c in insp.get_columns("github_tokens")} if "github_tokens" in tables else {}
        return tables, {c["name"]: c for c in insp.get_columns("teams")}, tokens

    def down_then_up(conn):
        with Operations.context(MigrationContext.configure(conn)):
            mig.downgrade()
            gone = shape(conn)
            mig.upgrade()
            return gone, shape(conn)

    await db.commit()
    async with db.bind.begin() as conn:
        gone, back = await conn.run_sync(down_then_up)
    assert "github_tokens" not in gone[0] and "repos" not in gone[1] and "layout" in gone[1]
    tables, teams, tokens = back
    assert "github_tokens" in tables and set(tokens) == {"user_id", "login", "account_id", "token_enc", "created_at"}
    assert teams["repos"]["nullable"] is False
    assert all(tokens[c]["nullable"] is False for c in ("user_id", "login", "token_enc", "created_at"))
    # The models and the migration agree: a row written through the models reads back.
    from api import auth

    user = await auth.user_for_email(db, "a@example.com")
    team = Team(id=uuid.uuid4(), user_id=user.id, name="Repos", repos=["acme/site"])
    plain = Team(id=uuid.uuid4(), user_id=user.id, name="Plain")
    db.add_all([team, plain, GitHubToken(user_id=user.id, login="octo-owner", account_id=4242, token_enc="sealed")])
    await db.commit()
    assert (await db.get(Team, team.id, populate_existing=True)).repos == ["acme/site"]
    assert (await db.get(Team, plain.id, populate_existing=True)).repos == []
    assert (await db.get(GitHubToken, user.id, populate_existing=True)).login == "octo-owner"
