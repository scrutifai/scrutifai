"""api/site.py: the server image serves the built web app and the API on one address."""

import httpx
import pytest
from fastapi import FastAPI, WebSocket

from api.site import WebApp

HTML = {"accept": "text/html,application/xhtml+xml,*/*;q=0.8"}
JSON = {"accept": "application/json"}


@pytest.fixture
def dist(tmp_path):
    d = tmp_path / "dist"
    (d / "assets").mkdir(parents=True)
    (d / "index.html").write_text("<html>the app</html>", encoding="utf-8")
    (d / "assets" / "app-abc123.js").write_text("console.log(1)", encoding="utf-8")
    (d / "favicon.svg").write_text("<svg/>", encoding="utf-8")
    (tmp_path / "secret.txt").write_text("outside the web folder", encoding="utf-8")
    return d


@pytest.fixture
def site(dist):
    api = FastAPI()

    @api.api_route("/{path:path}", methods=["GET", "POST"])
    async def anything(path: str):
        return {"api": "/" + path}

    @api.websocket("/runs/{run_id}/ws")
    async def ws(websocket: WebSocket, run_id: str):
        await websocket.accept()
        await websocket.send_text("api " + run_id)
        await websocket.close()

    return WebApp(api, dist)


@pytest.fixture
async def http(site):
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=site), base_url="http://test") as c:
        yield c


async def test_the_start_page_is_the_app_for_any_client(http):
    r = await http.get("/")
    assert r.status_code == 200
    assert "the app" in r.text
    assert r.headers["content-type"].startswith("text/html")
    assert r.headers["cache-control"] == "no-cache"


@pytest.mark.parametrize("path", ["/teams/123", "/runs/abc", "/connect", "/files", "/me"])
async def test_a_page_load_gets_the_app(http, path):
    r = await http.get(path, headers=HTML)
    assert r.status_code == 200
    assert "the app" in r.text
    assert r.headers["cache-control"] == "no-cache"


@pytest.mark.parametrize("path", ["/teams", "/runs/abc", "/me"])
async def test_an_api_call_on_a_page_path_reaches_the_api(http, path):
    r = await http.get(path, headers=JSON)
    assert r.json() == {"api": path}


async def test_a_post_reaches_the_api_even_when_it_accepts_html(http):
    r = await http.post("/teams", headers=HTML)
    assert r.json() == {"api": "/teams"}


async def test_a_signed_file_link_reaches_the_api(http):
    r = await http.get("/files/9/report.pdf?uid=1&exp=2&sig=abc", headers=HTML)
    assert r.json() == {"api": "/files/9/report.pdf"}


@pytest.mark.parametrize("path", [
    "/auth/local?code=abc", "/oauth/authorize", "/.well-known/oauth-authorization-server", "/mcp", "/v1/computers",
    "/hosts/local/ws", "/local/requests/1", "/health",
])
async def test_api_only_addresses_reach_the_api_from_a_browser(http, path):
    r = await http.get(path, headers=HTML)
    assert r.json() == {"api": path.split("?")[0]}


async def test_a_built_file_is_served_and_kept_by_the_browser(http):
    r = await http.get("/assets/app-abc123.js")
    assert r.status_code == 200
    assert r.text == "console.log(1)"
    assert "javascript" in r.headers["content-type"]
    assert r.headers["cache-control"] == "public, max-age=31536000, immutable"


async def test_a_file_next_to_the_page_is_served(http):
    r = await http.get("/favicon.svg", headers=HTML)
    assert r.text == "<svg/>"
    assert "cache-control" not in r.headers or "immutable" not in r.headers["cache-control"]


async def test_a_missing_built_file_is_not_answered_with_the_page(http):
    r = await http.get("/assets/gone-999.js", headers=HTML)
    assert r.json() == {"api": "/assets/gone-999.js"}


@pytest.mark.parametrize("path", [
    "/assets/../../secret.txt", "/assets/%2e%2e/%2e%2e/secret.txt", "/..%2fsecret.txt",
    "/assets/..%5c..%5csecret.txt", "/assets%5c..%5c..%5csecret.txt", "/..%5csecret.txt",
])
async def test_nothing_outside_the_web_folder_is_served(http, path):
    r = await http.get(path)
    assert "outside the web folder" not in r.text


async def test_a_link_in_the_web_folder_that_points_out_of_it_is_not_served(http, dist, tmp_path):
    try:
        (dist / "link.txt").symlink_to(tmp_path / "secret.txt")
    except OSError:
        pytest.skip("this system does not let the test make a symlink")
    r = await http.get("/link.txt")
    assert "outside the web folder" not in r.text
    assert r.json() == {"api": "/link.txt"}


async def test_the_page_file_asked_by_its_name_is_the_page_not_a_kept_file(http):
    r = await http.get("/index.html", headers=HTML)
    assert "the app" in r.text
    assert r.headers["cache-control"] == "no-cache"
    r = await http.get("/index.html", headers=JSON)
    assert r.json() == {"api": "/index.html"}


@pytest.mark.parametrize("path, headers", [("/", {}), ("/teams/1", HTML), ("/authorize", HTML)])
async def test_a_head_request_for_a_page_gets_the_pages_headers(http, path, headers):
    r = await http.head(path, headers=headers)
    assert r.status_code == 200
    assert r.headers["content-type"].startswith("text/html")
    assert r.headers["cache-control"] == "no-cache"
    assert r.content == b""
    if path == "/authorize":
        assert r.headers["x-frame-options"] == "DENY"


async def test_a_head_request_for_an_api_address_reaches_the_api(http):
    r = await http.head("/teams", headers=JSON)
    assert r.status_code == 405  # the test API has no HEAD: it was the API that answered


@pytest.mark.parametrize("path", ["/authorize", "/device"])
async def test_the_sign_in_pages_never_load_in_a_frame(http, path):
    r = await http.get(path + "?user_code=AB", headers=HTML)
    assert "the app" in r.text
    assert r.headers["x-frame-options"] == "DENY"
    assert r.headers["content-security-policy"] == "frame-ancestors 'none'"


async def test_other_pages_carry_no_frame_header(http):
    r = await http.get("/teams/1", headers=HTML)
    assert "x-frame-options" not in r.headers


def test_websockets_reach_the_api(site):
    from starlette.testclient import TestClient

    with TestClient(site) as tc, tc.websocket_connect("/runs/7/ws") as ws:
        assert ws.receive_text() == "api 7"


async def test_without_a_built_web_app_everything_reaches_the_api(tmp_path):
    api = FastAPI()

    @api.get("/{path:path}")
    async def anything(path: str):
        return {"api": "/" + path}

    site = WebApp(api, tmp_path / "missing")
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=site), base_url="http://test") as c:
        r = await c.get("/teams/1", headers=HTML)
    assert r.json() == {"api": "/teams/1"}


async def test_the_site_app_refuses_a_foreign_host_for_web_files_too(tmp_path):
    """The app the server image runs (api.site.app) applies the open edition's Host rule before the web files."""
    from api import local_auth, site

    assert isinstance(site.app, local_auth.LocalHostsOnly) and isinstance(site.app.app, WebApp)

    (tmp_path / "index.html").write_text("<html>the app</html>", encoding="utf-8")
    guarded = local_auth.LocalHostsOnly(WebApp(FastAPI(), tmp_path))
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=guarded), base_url="http://evil.example:8000") as c:
        refused = await c.get("/", headers={"accept": "text/html"})
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=guarded), base_url="http://127.0.0.1:8000") as c:
        served = await c.get("/", headers={"accept": "text/html"})
    assert refused.status_code == 400 and "the app" not in refused.text
    assert served.status_code == 200 and "the app" in served.text


async def test_every_page_and_built_file_lets_the_voice_listener_use_several_threads(http, dist):
    """The listener of voice mode runs in the browser, and browsers give several threads only to a page and a worker
    script that carry these two headers."""
    (dist / "voice-files").mkdir()
    (dist / "voice-files" / "tinyasr.wasm").write_bytes(b"\0asm")
    for path, headers in (("/", HTML), ("/teams/1", HTML), ("/assets/app-abc123.js", {}), ("/voice-files/tinyasr.wasm", {})):
        r = await http.get(path, headers=headers)
        assert r.headers["cross-origin-opener-policy"] == "same-origin", path
        assert r.headers["cross-origin-embedder-policy"] == "credentialless", path


async def test_voice_files_are_checked_on_every_visit(http, dist):
    # Their names stay the same when a new version replaces them, so a browser must not mix old and new ones.
    (dist / "voice-files").mkdir()
    (dist / "voice-files" / "tinyasr.wasm").write_bytes(b"\0asm")
    (dist / "voice-files" / "model.tzf.gz").write_bytes(b"\x1f\x8b")
    r = await http.get("/voice-files/tinyasr.wasm")
    assert (r.headers["cache-control"], r.headers["content-type"]) == ("no-cache", "application/wasm")
    r = await http.head("/voice-files/model.tzf.gz")
    assert r.status_code == 200
    assert "content-encoding" not in r.headers  # the app unpacks it
