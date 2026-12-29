"""The server image's app (deploy/open/Dockerfile.server): the API and the built web app on one address.

`uvicorn api.site:app` serves `SCRUTIFAI_WEB_DIST` (default web/dist) in front of `api.main.app`, by the rules the
hosted front door has (deploy/cloud/Caddyfile) and the dev server has (web/addonPath.ts `page`):
- `/` and every page load (a GET or HEAD that accepts HTML) get the app's index.html. Page addresses are plain paths that
  share names with the API (/runs/123), and the app's router reads the path;
- a file of the built app (/assets/..., /favicon.svg) is served as it is;
- everything else reaches the API: calls that ask for JSON, websockets, signed file links (`sig=`), and the addresses
  that are never pages (API_ONLY), also when a browser opens them.
Without a built web app (no index.html) everything reaches the API.
"""

import os
from pathlib import Path
from urllib.parse import parse_qs

from starlette.responses import FileResponse

from api import local_auth
from api.main import app as api_app

# Never a page, also when a browser asks for HTML: the local sign-in link (/auth/local), OAuth for MCP clients and
# the CLI, the MCP endpoint, the REST API, the host agents' API, the host helper's requests and the health check.
API_ONLY = ("/auth/", "/oauth/", "/.well-known/", "/mcp", "/v1/", "/hosts/", "/local/", "/health")
# The sign-in pages for MCP clients and the CLI never load inside another site's frame (clickjacking).
NO_FRAME = ("/authorize", "/device")
NO_FRAME_HEADERS = {"Content-Security-Policy": "frame-ancestors 'none'", "X-Frame-Options": "DENY"}
# Browsers check the page on every visit. Script and style names change with their content, so those are kept.
PAGE_CACHE = "no-cache"
ASSET_CACHE = "public, max-age=31536000, immutable"
# Voice mode listens in the browser (web/src/listener), and a browser gives several threads only to a page and a worker
# script that carry these two. Pictures from other sites still load, without cookies.
THREADS = {"Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "credentialless"}


def _api_only(path: str) -> bool:
    return any(path == p.rstrip("/") or path.startswith(p if p.endswith("/") else p + "/") for p in API_ONLY)


class WebApp:
    """ASGI: the built web app in `dist` in front of `api`."""

    def __init__(self, api, dist: Path):
        self.api = api
        self.dist = Path(dist).resolve()
        self.index = self.dist / "index.html"

    def _file(self, path: str) -> Path | None:
        """The built file this path names, or None. Never a file outside the web folder."""
        parts = path.split("/")
        if "\\" in path or "\x00" in path or ".." in parts or not parts[-1]:
            return None
        f = (self.dist / path.lstrip("/")).resolve()
        if not f.is_relative_to(self.dist) or f == self.index or not f.is_file():
            return None
        return f

    def _page(self, scope) -> bool:
        path = scope["path"]
        if path == "/":
            return True
        if _api_only(path) or path.startswith("/assets/"):
            return False
        headers = dict(scope.get("headers") or [])
        if "text/html" not in headers.get(b"accept", b"").decode("latin-1"):
            return False
        return "sig" not in parse_qs(scope.get("query_string", b"").decode("latin-1"), keep_blank_values=True)

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http" or scope["method"] not in ("GET", "HEAD") or not self.index.is_file():
            return await self.api(scope, receive, send)
        path = scope["path"]
        if not _api_only(path):
            f = self._file(path)
            if f is not None:
                headers = dict(THREADS)
                if path.startswith("/assets/"):
                    headers["Cache-Control"] = ASSET_CACHE
                elif path.startswith("/voice-files/"):  # a new version keeps the name
                    headers["Cache-Control"] = PAGE_CACHE
                return await FileResponse(f, headers=headers)(scope, receive, send)
        if self._page(scope):  # GET or HEAD: a HEAD gets the page's headers
            headers = {"Cache-Control": PAGE_CACHE, **THREADS, **(NO_FRAME_HEADERS if path in NO_FRAME else {})}
            return await FileResponse(self.index, media_type="text/html", headers=headers)(scope, receive, send)
        return await self.api(scope, receive, send)


# The Host rule of the open edition (api.local_auth.LocalHostsOnly) also covers the built web files: a page on
# another site that points its own name at this PC gets nothing at all, not even the app's files.
app = local_auth.LocalHostsOnly(WebApp(api_app, Path(os.environ.get("SCRUTIFAI_WEB_DIST") or "web/dist")))
