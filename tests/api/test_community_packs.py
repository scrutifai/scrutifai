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
        "author": "some-github-login", "tested": False, "needs": [], "apps": ["Taskwarrior"], "removed": False,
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
        "licence": "", "source": "", "author": "", "tested": False, "needs": ["ok", "zim"], "apps": ["Odd", "Odd too"], "removed": False,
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
