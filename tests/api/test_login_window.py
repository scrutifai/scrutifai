"""The private login window (api/routes/runs.py): only the computer's owner opens, sees and ends it, the agent hears of
it when it gets the browser, and the feed says which step it is at."""

import json
import uuid

import pytest
from websockets.asyncio.client import connect
from websockets.exceptions import InvalidStatus

from api.hosts import HostCommandTimeout
from api.main import app
from api.routes import mcp
from api.routes import runs as runs_mod
from api.routes.runs import get_hub
from core.hostproto import LoginWindow, Reply
from core.settings import Settings, settings
from tests.api.test_runs import A, B, FakeHub, FakeTunnel, Run, _computer, _settings, events_of, fresh, server, set_status  # noqa: F401
from tests.api.test_teams import H, _all_running, _create


class LoginHub(FakeHub):
    def __init__(self):
        super().__init__()
        self.data: dict[str, dict] = {}
        self.screens: list[str] = []

    async def command(self, host_name, msg, timeout=None):
        reply = await super().command(host_name, msg)
        if reply.ok and isinstance(msg, LoginWindow):
            assert timeout and timeout > 60  # a browser takes seconds to open
            return Reply(req_id=msg.req_id, ok=True, data=self.data.get(msg.action, {}))
        return reply

    async def open_tunnel(self, run, screen="desktop"):
        self.screens.append(screen)
        t = FakeTunnel()
        self.tunnels.append(t)
        return t


@pytest.fixture(autouse=True)
def switched_on(monkeypatch):
    monkeypatch.setattr(settings, "login_window", True)


@pytest.fixture
def hub():
    fake = LoginHub()
    app.dependency_overrides[get_hub] = lambda: fake
    yield fake
    app.dependency_overrides.pop(get_hub, None)


async def notes(db, rid) -> list[dict]:
    return [e.payload for e in await events_of(db, uuid.UUID(rid)) if e.kind == "user_message"]


async def states(db, rid) -> list[dict]:
    return [e.payload for e in await events_of(db, uuid.UUID(rid)) if e.kind == "login_window"]


async def test_sign_in_then_done(client, db, hub):
    rid = str(await _computer(db))
    r = await client.post(f"/runs/{rid}/login", json={"url": "github.com/login?a=secret"}, headers=A)
    assert r.status_code == 200 and r.json() == {"id": rid, "login": {"state": "ready", "site": "github.com"}}
    [(_, msg)] = hub.commands
    assert (msg.action, msg.url, msg.run_id) == ("open", "https://github.com/login?a=secret", rid)
    assert await notes(db, rid) == []  # the agent hears nothing before the owner is done
    r = await client.post(f"/runs/{rid}/login/done", headers=A)
    assert r.status_code == 200 and r.json()["login"] == {"state": "shared", "site": "github.com"}
    assert hub.commands[-1][1].action == "share"
    assert await notes(db, rid) == [{"text": runs_mod.login_note("github.com"), "system": True}]
    # only the site's name is kept: an address can hold a sign-in code
    assert await states(db, rid) == [{"state": "ready", "site": "github.com"}, {"state": "shared", "site": "github.com"}]
    assert (await client.post(f"/runs/{rid}/login/done", headers=A)).status_code == 409  # nothing is open


async def test_cancel_ends_it_or_gives_the_agent_back_what_it_had(client, db, hub):
    rid = str(await _computer(db))
    await client.post(f"/runs/{rid}/login", json={"url": "a.example"}, headers=A)
    hub.data["cancel"] = {"shared": False}
    assert (await client.post(f"/runs/{rid}/login/cancel", headers=A)).json()["login"] is None
    await client.post(f"/runs/{rid}/login", json={"url": "b.example"}, headers=A)
    hub.data["cancel"] = {"shared": True}
    assert (await client.post(f"/runs/{rid}/login/cancel", headers=A)).json()["login"]["state"] == "shared"
    assert await notes(db, rid) == []


@pytest.mark.parametrize("failure", ["bad message", HostCommandTimeout("late")])
async def test_a_host_that_cannot_leaves_no_open_window(client, db, hub, failure):
    rid = str(await _computer(db))
    hub.fail["login_window"] = failure
    assert (await client.post(f"/runs/{rid}/login", json={"url": "a.example"}, headers=A)).status_code == 502
    assert await states(db, rid) == []
    hub.fail.clear()
    await client.post(f"/runs/{rid}/login", json={"url": "a.example"}, headers=A)
    hub.fail["login_window"] = failure
    assert (await client.post(f"/runs/{rid}/login/done", headers=A)).status_code == 502
    assert (await states(db, rid))[-1]["state"] == "ready" and await notes(db, rid) == []


@pytest.mark.parametrize(
    "url", ["", "file:///login/state.json", "javascript:alert(1)", "https://", "a b.example", "https://user:pw@a.example", "https://[bad"]
)
async def test_only_web_addresses(client, db, hub, url):
    rid = str(await _computer(db))
    assert (await client.post(f"/runs/{rid}/login", json={"url": url}, headers=A)).status_code == 422
    assert hub.commands == []


async def test_nobody_but_the_owner_and_only_while_it_runs(client, db, hub, monkeypatch):
    rid = str(await _computer(db))
    monkeypatch.setattr(runs_mod, "is_admin", lambda user: user.email == "b@example.com")  # an admin is nobody here
    for path, body in (("login", {"url": "a.example"}), ("login/done", None), ("login/cancel", None)):
        assert (await client.post(f"/runs/{rid}/{path}", json=body, headers=B)).status_code == 404
    await set_status(db, rid, "finishing")
    assert (await client.post(f"/runs/{rid}/login", json={"url": "a.example"}, headers=A)).status_code == 409
    assert hub.commands == []


async def test_the_private_screen_is_the_owners_and_only_while_signing_in(server, client, db, hub, monkeypatch):  # noqa: F811
    addr, *_ = server
    rid = str(await _computer(db))
    monkeypatch.setattr(runs_mod, "is_admin", lambda user: user.email == "b@example.com")

    async def refused(who: str) -> bool:
        try:
            async with connect(f"ws://{addr}/runs/{rid}/login/live?dev_user={who}", proxy=None):
                return False
        except InvalidStatus:
            return True

    assert await refused("a@example.com")  # nothing is open yet
    await client.post(f"/runs/{rid}/login", json={"url": "a.example"}, headers=A)
    assert await refused("b@example.com")
    assert hub.tunnels == []
    assert not await refused("a@example.com")
    assert hub.screens == ["login"]
    await client.post(f"/runs/{rid}/login/done", headers=A)
    assert await refused("a@example.com")


async def test_a_stopped_computer_has_no_login_window(client, db, hub):
    rid = str(await _computer(db))
    await client.post(f"/runs/{rid}/login", json={"url": "a.example"}, headers=A)
    await set_status(db, rid, "done")
    assert await runs_mod.login_windows(db, [await fresh(db, Run, uuid.UUID(rid))]) == {}


# -- switched off, as every server starts ------------------------------------------------------------


def test_the_setting_is_off_unless_the_server_says_so(monkeypatch):
    monkeypatch.delenv("SCRUTIFAI_LOGIN_WINDOW", raising=False)
    assert Settings(_env_file=None).login_window is False
    monkeypatch.setenv("SCRUTIFAI_LOGIN_WINDOW", "true")
    assert Settings(_env_file=None).login_window is True


async def test_off_every_route_refuses_and_the_host_hears_nothing(client, db, hub, monkeypatch):
    monkeypatch.setattr(settings, "login_window", False)
    rid = str(await _computer(db))
    for path, body in (("login", {"url": "a.example"}), ("login/done", None), ("login/cancel", None)):
        assert (await client.post(f"/runs/{rid}/{path}", json=body, headers=A)).status_code == 404
    assert hub.commands == [] and await states(db, rid) == []


async def test_off_the_private_screen_closes_even_for_a_window_that_was_open(server, client, db, hub, monkeypatch):  # noqa: F811
    addr, *_ = server
    rid = str(await _computer(db))
    await client.post(f"/runs/{rid}/login", json={"url": "a.example"}, headers=A)
    monkeypatch.setattr(settings, "login_window", False)
    with pytest.raises(InvalidStatus):
        async with connect(f"ws://{addr}/runs/{rid}/login/live?dev_user=a@example.com", proxy=None):
            pass
    assert hub.tunnels == []


@pytest.mark.parametrize("on", [False, True])
async def test_the_team_page_is_told_whether_there_is_a_button(client, db, hub, monkeypatch, on):
    team = await _create(client, db, workers=0)
    await _all_running(db, team["id"])
    rid = team["members"][0]["run_id"]
    assert (await client.post(f"/runs/{rid}/login", json={"url": "a.example"}, headers=H)).status_code == 200
    monkeypatch.setattr(settings, "login_window", on)
    feed = (await client.get(f"/teams/{team['id']}", headers=H)).json()
    assert feed["login_window"] is on
    assert feed["members"][0]["login"] == ({"state": "ready", "site": "a.example"} if on else None)


@pytest.mark.parametrize("on", [False, True])
def test_agents_are_told_of_the_button_only_when_it_is_there(monkeypatch, on):
    monkeypatch.setattr(settings, "login_window", on)
    for tools in (mcp.listed_tools(), mcp.listed_tools(object())):  # any agent, and a team member
        assert ("Log in to a website" in json.dumps([t["description"] for t in tools], ensure_ascii=False)) is on
        [ask] = [t for t in tools if t["name"] == "ask_user"]
        assert ("never ask for a password" in ask["description"]) is on
