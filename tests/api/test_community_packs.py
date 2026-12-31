"""GET /community-packs (api/community_packs.py, api/routes/community_packs.py): the list of programs other people
made, read from one JSON file, checked as untrusted text and kept for ten minutes. The file is faked here: no test
reads the internet. The tests that take `client` go through the route. The others ask `listing()` itself, which is all
the route does."""

import asyncio
import json

import httpx
import pytest

import db.models  # noqa: F401  (the tables the `db` fixture makes)
from api import community_packs as mod
from core.settings import settings

H = {"X-Dev-User": "owner@example.com"}
URL = "https://lists.example.com/packs/index.json"
SHA = "a" * 64


def pack(pack_id: str, name: str, category: str = "Business and planning", **more) -> dict:
    return {
        "id": pack_id, "name": name, "summary": f"{name} does things.", "category": category, "version": "3.4.1",
        "size_mb": 0, "licence": "MIT", "source": "Debian 13 (deb.debian.org)", "author": "some-github-login",
        "tested": False, "needs": [], "apps": [name], "files": [{"path": "install.sh", "sha256": SHA, "size": 123}],
        **more,
    }


class FakeList:
    """What the list's address would say. Keeps every request it got."""

    def __init__(self):
        self.status = 200
        self.body: dict | str | bytes = {"format": 1, "packs": [pack("taskwarrior", "Taskwarrior")], "removed": []}
        self.headers: dict = {}
        self.fail: Exception | None = None
        self.requests: list[httpx.Request] = []

    def handler(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        if self.fail is not None:
            raise self.fail
        if isinstance(self.body, dict):
            return httpx.Response(self.status, json=self.body, headers=self.headers)
        return httpx.Response(self.status, content=self.body, headers=self.headers)


class Clock:
    def __init__(self):
        self.t = 1000.0

    def __call__(self) -> float:
        return self.t


@pytest.fixture(autouse=True)
def lst(monkeypatch):
    fake = FakeList()
    monkeypatch.setattr(mod, "_client", lambda: httpx.AsyncClient(transport=httpx.MockTransport(fake.handler)))
    monkeypatch.setattr(settings, "community_packs_url", URL)
    mod.forget()
    yield fake
    mod.forget()


@pytest.fixture
def clock(monkeypatch):
    c = Clock()
    monkeypatch.setattr(mod, "_now", c)
    return c


async def _get(client, headers=H) -> dict:
    r = await client.get("/community-packs", headers=headers)
    assert r.status_code == 200, r.text
    return r.json()


def test_the_setting_names_the_public_list_by_default_and_may_be_empty(monkeypatch):
    assert type(settings).model_fields["community_packs_url"].default == "https://raw.githubusercontent.com/scrutifai/packs/main/index.json"
    monkeypatch.setenv("SCRUTIFAI_COMMUNITY_PACKS_URL", "")  # the line that turns the list off
    assert type(settings)().community_packs_url == ""
    monkeypatch.setenv("SCRUTIFAI_COMMUNITY_PACKS_URL", "https://lists.example.com/mine.json")
    assert type(settings)().community_packs_url == "https://lists.example.com/mine.json"
    assert (mod.ASK_S, mod.MAX_BYTES, mod.MAX_PACKS, mod.KEEP_S) == (10, 2 * 1024 * 1024, 2000, 600)


async def test_a_good_list_is_given_sorted_by_category_then_name_and_without_the_files(client, lst):
    lst.body = {
        "format": 1,
        "packs": [
            pack("zim", "Zim", "Writing", size_mb=40, tested=True, needs=["taskwarrior"], apps=["Zim", "Zim Notes"]),
            pack("taskwarrior", "Taskwarrior"),
            pack("ledger", "ledger"),
            pack("nocat", "No category", ""),
        ],
        "removed": [],
    }
    out = await _get(client)
    assert (out["available"], out["stale"], out["removed"]) == (True, False, [])
    assert out["report_url"] == "https://github.com/scrutifai/packs/issues/new"
    assert out["list_url"] == "https://github.com/scrutifai/packs"
    # by category, then name whatever its capitals. A program with no category comes last
    assert [p["id"] for p in out["packs"]] == ["ledger", "taskwarrior", "zim", "nocat"]
    assert out["packs"][1] == {
        "id": "taskwarrior", "name": "Taskwarrior", "summary": "Taskwarrior does things.", "category": "Business and planning",
        "version": "3.4.1", "size_mb": 0, "licence": "MIT", "source": "Debian 13 (deb.debian.org)",
        "author": "some-github-login", "github": "", "tested": False, "needs": [], "apps": ["Taskwarrior"], "removed": False,
        "stars": None,
    }
    assert (out["packs"][2]["size_mb"], out["packs"][2]["tested"]) == (40, True)
    assert (out["packs"][2]["needs"], out["packs"][2]["apps"]) == (["taskwarrior"], ["Zim", "Zim Notes"])
    assert "files" not in json.dumps(out) and SHA not in json.dumps(out)
    # one request, to the address of the setting, with no sign-in of any kind
    assert [str(r.url) for r in lst.requests] == [URL]
    sent = lst.requests[0].headers
    assert "authorization" not in sent and "cookie" not in sent and "x-dev-user" not in sent


async def test_entries_that_do_not_fit_are_dropped_and_other_bad_texts_are_emptied(lst):
    lst.body = {
        "format": 1,
        "packs": [
            None, 7, "x", [],
            {"name": "No id", "summary": "s"},
            pack("Bad_Id", "Bad id"),
            pack("-dash", "Starts with a dash"),
            pack("a" * 41, "Id too long"),
            pack("good\n", "Id with a line break"),
            pack("noname", ""),
            pack("longname", "n" * 61),
            pack("twolines", "Two\nlines"),
            pack("turned", "evil\u202egpj.exe"),
            pack("unseen", "Un\u200bseen"),
            pack("nosummary", "No summary", summary=""),
            pack("longsummary", "Long summary", summary="s" * 201),
            pack("numbersummary", "Number summary", summary=5),
            pack("ok", "Ok"),
            pack("ok", "Ok again"),
            pack(
                "odd", "  Odd  ", summary=" Odd. ", category="c" * 61, licence="MIT\nGPL", source="s" * 121, version="1.0 beta", author="not a login",
                size_mb=500_001, tested="yes", needs=["ok", "ok", "Not An Id", 5, "zim"], apps=["Odd", "", 9, "a" * 61, "Second\tname", "Odd too"],
            ),
            pack("sizes", "Sizes", size_mb=True, needs="ok", apps={"a": 1}, version=3, author=None, category=None),
            pack("edge", "n" * 60, summary="s" * 200, category="c" * 60, licence="l" * 80, source="o" * 120, version="v" * 40,
                 author="a" * 39, size_mb=500_000, tested=True),
        ],
    }
    out = await mod.listing()
    by_id = {p["id"]: p for p in out["packs"]}
    assert sorted(by_id) == ["edge", "odd", "ok", "sizes"]
    assert by_id["ok"]["name"] == "Ok"  # the first of two with one id
    assert by_id["odd"] == {
        "id": "odd", "name": "Odd", "summary": "Odd.", "category": "", "version": "", "size_mb": 0,
        "licence": "", "source": "", "author": "", "github": "", "tested": False, "needs": ["ok", "zim"], "apps": ["Odd", "Odd too"],
        "removed": False, "stars": None,
    }
    sizes = by_id["sizes"]
    assert (sizes["size_mb"], sizes["needs"], sizes["apps"], sizes["version"], sizes["author"], sizes["category"]) == (0, [], [], "", "", "")
    edge = by_id["edge"]
    assert [len(edge[k]) for k in ("name", "summary", "category", "licence", "source", "version", "author")] == [60, 200, 60, 80, 120, 40, 39]
    assert (edge["size_mb"], edge["tested"]) == (500_000, True)


async def test_a_program_names_fifty_needs_and_fifty_apps_at_most(lst):
    lst.body = {"format": 1, "packs": [pack("many", "Many", needs=[f"p{i}" for i in range(80)], apps=[f"App {i}" for i in range(80)])]}
    many = (await mod.listing())["packs"][0]
    assert many["needs"] == [f"p{i}" for i in range(50)]
    assert many["apps"] == [f"App {i}" for i in range(50)]


async def test_removed_ids_are_left_out_of_the_programs_and_given_with_their_reason(lst):
    lst.body = {
        "format": 1,
        "packs": [pack("taskwarrior", "Taskwarrior"), pack("bad-pack", "Bad pack"), pack("zim", "Zim")],
        "removed": [
            {"id": "bad-pack", "reason": "It sent files to another server."},
            {"id": "gone", "reason": "two\nlines"},
            {"id": "gone", "reason": "said twice"},
            {"id": "Not An Id", "reason": "x"},
            {"id": "quiet"},
            "x", None,
        ],
    }
    out = await mod.listing()
    assert [p["id"] for p in out["packs"]] == ["taskwarrior", "zim"]
    assert all(p["removed"] is False for p in out["packs"])
    assert out["removed"] == [
        {"id": "bad-pack", "reason": "It sent files to another server."},
        {"id": "gone", "reason": ""},
        {"id": "quiet", "reason": ""},
    ]


@pytest.mark.parametrize(
    "body",
    [
        b" " * (2 * 1024 * 1024 + 1),
        {"format": 1, "packs": [{"id": f"p{i}", "name": "N", "summary": "s"} for i in range(2001)]},
        {"format": 1, "packs": [], "removed": [{"id": f"p{i}"} for i in range(2001)]},
        {"format": 2, "packs": []},
        {"format": True, "packs": []},
        {"packs": []},
        {"format": 1},
        {"format": 1, "packs": {}},
        {"format": 1, "packs": [], "removed": "none"},
        b"[]",
        b"not json",
        b"\xff\xfe\x00",
        b"[" * 100_000,
    ],
    ids=["over 2 MiB", "over 2000 programs", "over 2000 removed", "format 2", "format true", "no format", "no programs",
         "programs not a list", "removed not a list", "a list", "not JSON", "not UTF-8", "nested too deep"],
)
async def test_a_list_that_is_too_big_or_is_no_list_is_refused(lst, body):
    lst.body = body
    out = await mod.listing()
    assert out == {
        "available": False, "stale": False, "packs": [], "removed": [],
        "report_url": "https://github.com/scrutifai/packs/issues/new", "list_url": "https://github.com/scrutifai/packs",
    }


async def test_a_list_is_refused_from_its_size_alone_and_is_never_read_past_the_limit(lst):
    assert mod.clean(json.dumps({"format": 1, "packs": []}).encode())["available"] is True
    with pytest.raises(mod._Refused):
        mod.clean(b" " * (mod.MAX_BYTES + 1))
    # exactly the limit is still read
    lst.body = json.dumps({"format": 1, "packs": [pack("ok", "Ok")]}).encode().ljust(mod.MAX_BYTES)
    assert [p["id"] for p in (await mod.listing())["packs"]] == ["ok"]


async def test_a_list_that_does_not_say_its_size_is_given_up_at_the_limit(monkeypatch):
    sent = 0

    async def endless():
        nonlocal sent
        while True:
            sent += 1
            yield b" " * (512 * 1024)

    monkeypatch.setattr(
        mod, "_client", lambda: httpx.AsyncClient(transport=httpx.MockTransport(lambda request: httpx.Response(200, content=endless())))
    )
    assert (await mod.listing())["available"] is False
    assert sent == 5  # 2 MiB and the one part that went past it


async def test_a_list_that_takes_too_long_is_given_up(monkeypatch):
    async def slow(request: httpx.Request) -> httpx.Response:
        await asyncio.sleep(5)
        return httpx.Response(200, json={"format": 1, "packs": []})

    monkeypatch.setattr(mod, "_client", lambda: httpx.AsyncClient(transport=httpx.MockTransport(slow)))
    monkeypatch.setattr(mod, "ASK_S", 0.05)
    assert (await mod.listing())["available"] is False


async def test_a_failed_read_with_nothing_kept_says_the_list_is_not_available(lst):
    for fail, status in ((httpx.ConnectError("no route"), 200), (httpx.ReadTimeout("slow"), 200), (OSError("down"), 200), (None, 404), (None, 500)):
        mod.forget()
        lst.fail, lst.status = fail, status
        out = await mod.listing()
        assert (out["available"], out["stale"], out["packs"], out["removed"]) == (False, False, [], []), (fail, status)
        assert out["list_url"] and out["report_url"]


async def test_a_failed_read_gives_the_last_good_list_marked_stale(client, lst, clock):
    lst.body = {"format": 1, "packs": [pack("taskwarrior", "Taskwarrior")], "removed": [{"id": "bad-pack", "reason": "why"}]}
    good = await _get(client)
    assert (good["available"], good["stale"]) == (True, False)
    clock.t += mod.KEEP_S + 1
    lst.fail = httpx.ConnectError("no route")
    stale = await _get(client)
    assert stale == {**good, "stale": True}
    assert len(lst.requests) == 2
    # a list that is refused is a failed read too
    clock.t += mod.RETRY_S + 1
    lst.fail, lst.body = None, b"not json"
    assert await _get(client) == {**good, "stale": True}
    # and once the list can be read again, it is the new one and no longer stale
    clock.t += mod.RETRY_S + 1
    lst.body = {"format": 1, "packs": [pack("zim", "Zim")]}
    again = await _get(client)
    assert (again["stale"], [p["id"] for p in again["packs"]], again["removed"]) == (False, ["zim"], [])


async def test_after_a_failed_read_the_list_is_not_asked_for_again_at_once(client, lst, clock):
    lst.fail = httpx.ConnectError("no route")
    assert (await _get(client))["available"] is False
    assert (await _get(client))["available"] is False
    assert len(lst.requests) == 1
    clock.t += mod.RETRY_S + 1
    lst.fail = None
    assert (await _get(client))["available"] is True
    assert len(lst.requests) == 2


async def test_the_list_is_kept_for_ten_minutes_and_not_read_a_second_time(client, lst, clock):
    first = await _get(client)
    lst.body = {"format": 1, "packs": [pack("zim", "Zim")]}
    clock.t += mod.KEEP_S - 1
    assert await _get(client) == first
    assert await _get(client, {"X-Dev-User": "other@example.com"}) == first  # one list for everyone
    assert len(lst.requests) == 1
    clock.t += 2
    assert [p["id"] for p in (await _get(client))["packs"]] == ["zim"]
    assert len(lst.requests) == 2


async def test_an_empty_setting_turns_the_list_off_and_nothing_is_read(client, lst, monkeypatch):
    for off in ("", "   "):
        monkeypatch.setattr(settings, "community_packs_url", off)
        assert await _get(client) == {
            "available": False, "stale": False, "packs": [], "removed": [],
            "report_url": "https://github.com/scrutifai/packs/issues/new", "list_url": "https://github.com/scrutifai/packs",
        }
    assert lst.requests == []


async def test_a_changed_address_never_gets_the_other_address_list(lst, monkeypatch):
    assert (await mod.listing())["available"] is True
    monkeypatch.setattr(settings, "community_packs_url", "https://other.example.com/index.json")
    lst.fail = httpx.ConnectError("no route")
    assert (await mod.listing())["available"] is False


async def test_a_redirect_is_followed_only_to_an_address_of_the_same_kind(lst, monkeypatch):
    good = json.dumps({"format": 1, "packs": [pack("ok", "Ok")]})
    seen: list[str] = []

    def moved(to: str):
        def handler(request: httpx.Request) -> httpx.Response:
            seen.append(str(request.url))
            if str(request.url) == URL:
                return httpx.Response(302, headers={"location": to})
            return httpx.Response(200, text=good)

        monkeypatch.setattr(mod, "_client", lambda: httpx.AsyncClient(transport=httpx.MockTransport(handler)))
        mod.forget()
        seen.clear()

    moved("https://cdn.example.com/index.json")
    assert [p["id"] for p in (await mod.listing())["packs"]] == ["ok"]
    assert seen == [URL, "https://cdn.example.com/index.json"]
    moved("/packs/other.json")
    assert (await mod.listing())["available"] is True
    assert seen == [URL, "https://lists.example.com/packs/other.json"]
    for other in ("http://cdn.example.com/index.json", "http://127.0.0.1:8000/hosts", "ftp://cdn.example.com/index.json",
                  "file:///etc/passwd", "https://name:password@cdn.example.com/index.json", ""):
        moved(other)
        assert (await mod.listing())["available"] is False, other
        assert seen == [URL], other
    # a redirect that never ends is given up
    moved(URL)
    assert (await mod.listing())["available"] is False
    assert len(seen) == mod.REDIRECTS + 1


async def test_only_an_https_address_is_asked_or_plain_http_on_this_machine(lst, monkeypatch):
    """The rule the PC has for the same setting (cli/src/community.ts listUrl)."""
    for bad in (
        "file:///etc/passwd", "ftp://lists.example.com/index.json", "lists.example.com/index.json", "https://",
        "http://lists.example.com/index.json", "https://name:password@lists.example.com/index.json", "http://[",
    ):
        monkeypatch.setattr(settings, "community_packs_url", bad)
        assert (await mod.listing())["available"] is False, bad
    assert lst.requests == []
    for good in ("http://127.0.0.1:8123/index.json", "http://localhost:8123/index.json", "http://[::1]:8123/index.json"):
        monkeypatch.setattr(settings, "community_packs_url", good)
        assert (await mod.listing())["available"] is True, good
    assert len(lst.requests) == 3


async def test_not_signed_in_is_refused(client, lst, monkeypatch):
    assert (await client.get("/community-packs")).status_code == 401
    # an agent's token is no sign-in here, as on GET /me
    made = (await client.post("/me/api-tokens", json={}, headers=H)).json()
    monkeypatch.setattr(settings, "dev_auth", False)
    assert (await client.get("/community-packs", headers={"Authorization": f"Bearer {made['token']}"})).status_code == 401
    assert (await client.get("/community-packs", headers=H)).status_code == 401
    assert lst.requests == []


async def test_it_only_reads(client):
    for method in ("post", "put", "delete"):
        assert (await getattr(client, method)("/community-packs", headers=H)).status_code == 405


# ---- stars: how many stars a program's GitHub project has ----------------------------------------------------------


class FakeGitHub:
    """The list's address and GitHub's in one. Keeps the projects GitHub was asked about, in order."""

    def __init__(self, lst: FakeList, stars: dict):
        self.lst = lst
        self.stars = stars  # project -> its stars, minus a status to answer with, an Exception to raise, or a whole body
        self.asked: list[str] = []
        self.requests: list[httpx.Request] = []

    def handler(self, request: httpx.Request) -> httpx.Response:
        if request.url.host != "api.github.com":
            return self.lst.handler(request)
        self.requests.append(request)
        assert request.url.path.startswith("/repos/")
        project = request.url.path[len("/repos/"):]
        self.asked.append(project)
        said = self.stars.get(project, -404)
        if isinstance(said, Exception):
            raise said
        if type(said) is int and said >= 0:
            return httpx.Response(200, json={"full_name": project, "stargazers_count": said, "forks_count": 3})
        if type(said) is int:
            return httpx.Response(-said, json={"message": "no"})
        return httpx.Response(200, content=said)


@pytest.fixture
def hub(monkeypatch, lst):
    fake = FakeGitHub(lst, {"duckdb/duckdb": 38210, "gohugoio/hugo": 81000})
    monkeypatch.setattr(mod, "_client", lambda: httpx.AsyncClient(transport=httpx.MockTransport(fake.handler)))
    lst.body = {
        "format": 1,
        "packs": [
            pack("duckdb", "DuckDB", github="duckdb/duckdb"),
            pack("hugo", "Hugo", github="gohugoio/hugo"),
            pack("taskwarrior", "Taskwarrior"),
        ],
    }
    return fake


async def _settled() -> None:
    """Wait for the round that is asking GitHub, when there is one."""
    if mod._stars.task is not None:
        await asyncio.wait({mod._stars.task})


def _stars_of(out: dict) -> dict:
    return {p["id"]: p["stars"] for p in out["packs"]}


async def test_the_stars_of_each_github_project_are_on_the_first_answer(client, hub):
    out = await _get(client)
    assert _stars_of(out) == {"duckdb": 38210, "hugo": 81000, "taskwarrior": None}
    assert [p["github"] for p in out["packs"]] == ["duckdb/duckdb", "gohugoio/hugo", ""]
    # one request for each project the list names, and none for a program that names no project
    assert hub.asked == ["duckdb/duckdb", "gohugoio/hugo"]
    # GitHub is asked as anybody: no key and no token goes with a request
    for r in hub.requests:
        assert str(r.url).startswith("https://api.github.com/repos/")
        assert "authorization" not in r.headers and "cookie" not in r.headers
        assert r.headers["user-agent"] == "ScrutifAI"
    assert (mod.STARS_KEEP_S, mod.STARS_RETRY_S, mod.STARS_MAX) == (24 * 3600, 3600, 40)


async def test_the_stars_are_asked_once_a_day_and_not_for_each_page(client, hub, clock):
    first = await _get(client)
    for _ in range(3):
        assert await _get(client) == first
    assert len(hub.asked) == 2
    # the list is read again every ten minutes, the stars are not
    clock.t += mod.KEEP_S + 1
    assert _stars_of(await _get(client)) == _stars_of(first)
    assert (len(hub.lst.requests), len(hub.asked)) == (2, 2)
    clock.t += mod.STARS_KEEP_S - mod.KEEP_S - 2
    await _get(client)
    await _settled()
    assert len(hub.asked) == 2
    # after a day they are asked again. The answer does not wait for GitHub: it has the counts from before
    clock.t += 2
    hub.stars["duckdb/duckdb"] = 40000
    assert _stars_of(await _get(client))["duckdb"] == 38210
    await _settled()
    assert hub.asked == ["duckdb/duckdb", "gohugoio/hugo", "duckdb/duckdb", "gohugoio/hugo"]
    assert _stars_of(await _get(client)) == {"duckdb": 40000, "hugo": 81000, "taskwarrior": None}


@pytest.mark.parametrize("said", [-403, -429, -500, -503, httpx.ConnectError("no route"), httpx.ReadTimeout("slow"), OSError("down")])
async def test_when_github_refuses_or_cannot_be_reached_the_page_gets_the_list_without_stars(client, hub, clock, said):
    hub.stars["duckdb/duckdb"] = said
    out = await _get(client)
    assert (out["available"], out["stale"]) == (True, False)
    assert [p["id"] for p in out["packs"]] == ["duckdb", "hugo", "taskwarrior"]
    assert _stars_of(out) == {"duckdb": None, "hugo": None, "taskwarrior": None}
    # the round ended at the refusal, and GitHub is not asked again for an hour, whoever opens the page
    assert hub.asked == ["duckdb/duckdb"]
    clock.t += mod.STARS_RETRY_S - 1
    assert _stars_of(await _get(client, {"X-Dev-User": "other@example.com"})) == {"duckdb": None, "hugo": None, "taskwarrior": None}
    await _settled()
    assert hub.asked == ["duckdb/duckdb"]
    # then it is asked again, and the counts come
    clock.t += 2
    hub.stars["duckdb/duckdb"] = 38210
    await _get(client)
    await _settled()
    assert _stars_of(await _get(client)) == {"duckdb": 38210, "hugo": 81000, "taskwarrior": None}


async def test_a_refusal_keeps_the_counts_that_were_read_before(client, hub, clock):
    assert _stars_of(await _get(client))["duckdb"] == 38210
    clock.t += mod.STARS_KEEP_S + 1
    hub.stars["duckdb/duckdb"] = -403
    await _get(client)
    await _settled()
    assert _stars_of(await _get(client)) == {"duckdb": 38210, "hugo": 81000, "taskwarrior": None}


async def test_a_github_that_does_not_answer_holds_the_page_three_seconds_at_most(lst, monkeypatch):
    async def never(request: httpx.Request) -> httpx.Response:
        if request.url.host == "api.github.com":
            await asyncio.sleep(3600)
        return lst.handler(request)

    monkeypatch.setattr(mod, "_client", lambda: httpx.AsyncClient(transport=httpx.MockTransport(never)))
    monkeypatch.setattr(mod, "STARS_WAIT_S", 0.05)
    lst.body = {"format": 1, "packs": [pack("duckdb", "DuckDB", github="duckdb/duckdb")]}
    out = await asyncio.wait_for(mod.listing(), 2)
    assert (out["available"], _stars_of(out)) == (True, {"duckdb": None})
    assert mod.STARS_WAIT_S < mod.ASK_S
    # the page that comes next does not start a second round while the first still waits
    task = mod._stars.task
    await asyncio.wait_for(mod.listing(), 2)
    assert mod._stars.task is task and not task.done()


async def test_a_project_github_does_not_know_or_an_answer_of_another_shape_is_no_count(hub):
    hub.lst.body = {"format": 1, "packs": [pack(f"p{i}", f"P{i}", github=f"owner/p{i}") for i in range(8)] + [pack("duckdb", "DuckDB", github="duckdb/duckdb")]}
    hub.stars.update({
        "owner/p1": -404, "owner/p2": -301, "owner/p3": b"not json", "owner/p4": b"[1, 2]",
        "owner/p5": json.dumps({"stargazers_count": "many"}).encode(), "owner/p6": json.dumps({"stargazers_count": -1}).encode(),
        "owner/p7": json.dumps({"stargazers_count": True}).encode(),
    })
    await mod.listing()
    await _settled()
    out = await mod.listing()
    # the round goes on past each of them: the last project still gets its count
    assert _stars_of(out) == {"duckdb": 38210, **{f"p{i}": None for i in range(8)}}
    assert len(hub.asked) == 9


async def test_a_project_name_that_is_not_one_is_never_asked_for(hub):
    bad = ["duckdb", "duckdb/duckdb/extra", "../../users", "owner/..", "owner/.", "owner/na me", "https://github.com/duckdb/duckdb", "a/b?x=1", "a/b#c", 7, None, ["a/b"], "o" * 40 + "/x", "-o/x"]
    hub.lst.body = {"format": 1, "packs": [pack(f"p{i}", f"P{i}", github=g) for i, g in enumerate(bad)] + [pack("two", "Two", github="DuckDB/DuckDB"), pack("one", "One", github="duckdb/duckdb")]}
    out = await mod.listing()
    by_id = {p["id"]: p for p in out["packs"]}
    assert [by_id[f"p{i}"]["github"] for i in range(len(bad))] == [""] * len(bad)
    # one project written two ways is asked once, and both programs get its count
    assert hub.asked == ["duckdb/duckdb"]
    assert (by_id["one"]["stars"], by_id["two"]["stars"]) == (38210, 38210)


async def test_one_round_asks_for_forty_projects_at_most(hub, clock):
    hub.lst.body = {"format": 1, "packs": [pack(f"p{i:02}", f"P{i:02}", github=f"owner/p{i:02}") for i in range(45)]}
    hub.stars.update({f"owner/p{i:02}": i for i in range(45)})
    await mod.listing()
    await _settled()
    assert len(hub.asked) == mod.STARS_MAX
    # the rest come with the next page that is opened
    await mod.listing()
    await _settled()
    assert len(hub.asked) == 45
    assert _stars_of(await mod.listing()) == {f"p{i:02}": i for i in range(45)}


async def test_a_list_that_is_turned_off_or_not_reached_asks_github_nothing(hub, monkeypatch):
    hub.lst.fail = httpx.ConnectError("no route")
    assert (await mod.listing())["available"] is False
    monkeypatch.setattr(settings, "community_packs_url", "")
    assert (await mod.listing())["available"] is False
    assert hub.asked == []

