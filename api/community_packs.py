"""The community list: programs for the computers that other people made, shown on the Community page of both
editions (api/routes/community_packs.py, web/src/pages/Community.tsx).

The list is one JSON file at `settings.community_packs_url`, by default the public repository scrutifai/packs. The
server reads it, keeps what fits the rules below and hands that to the page. It installs nothing: in the open edition
the user's own PC downloads and checks a program's files itself, and nothing from the list ever reaches a server of
the hosted service.

Everything in the file was written by strangers, so it is read as untrusted text:
- only from an https address (plain http only on this machine itself), at most MAX_BYTES and MAX_PACKS, else the whole
  file is refused;
- a program whose id, name or summary does not fit is left out, and any other text that does not fit is emptied;
- a program's `files` (what the PC downloads) are never passed on to the page;
- a program the list names under `removed` is left out, and the page gets its id and the reason.

A good answer is kept in this process for KEEP_S. When the file cannot be read, the last good answer is given with
`"stale": true`, or `"available": false` when there is none. After a failed read the file is not asked for again for
RETRY_S, so a page that is opened again and again does not make the server ask again and again.

Stars. A program may name the GitHub project it comes from (`"github": "owner/name"`). The page then shows how many
stars that project has on GitHub. The server asks GitHub for each count once a day, STARS_MAX projects a round at
most, apart from the request that gave the list, so a page never waits long for GitHub. A count that is not known is
`"stars": null`, and the page shows none.
"""

import asyncio
import json
import logging
import re
import time
import unicodedata

import httpx

from core.settings import settings

log = logging.getLogger("api.community_packs")

ASK_S = 10  # the whole read, redirects included
MAX_BYTES = 2 * 1024 * 1024
MAX_PACKS = 2000
KEEP_S = 10 * 60
RETRY_S = 15
REDIRECTS = 3
LIST_MAX = 50  # the most `needs` and `apps` one program may name
STARS_API = "https://api.github.com/repos/"
STARS_KEEP_S = 24 * 60 * 60
STARS_RETRY_S = 60 * 60  # after GitHub refused or could not be reached
STARS_MAX = 40  # GitHub answers 60 requests an hour from one address that does not sign in
STARS_WAIT_S = 3  # how long the first answer of this process waits for the first counts
REPORT_URL = "https://github.com/scrutifai/packs/issues/new"
LIST_URL = "https://github.com/scrutifai/packs"

_ID = re.compile(r"[a-z0-9][a-z0-9-]{0,39}")
_VERSION = re.compile(r"[A-Za-z0-9][A-Za-z0-9._+~:-]{0,39}")
_AUTHOR = re.compile(r"[A-Za-z0-9][A-Za-z0-9-]{0,38}")  # a GitHub login
_PROJECT = re.compile(r"[A-Za-z0-9][A-Za-z0-9-]{0,38}/[A-Za-z0-9_.-]{1,100}")  # a GitHub project: owner/name
_MOVED = (301, 302, 303, 307, 308)
_THIS_MACHINE = ("127.0.0.1", "localhost", "::1")


class _Refused(Exception):
    """The list could not be used. The text is for the log: it never holds a part of the file."""


def _now() -> float:
    return time.monotonic()


class _Kept:
    """What this process remembers of the list at one address."""

    def __init__(self) -> None:
        self.url = ""
        self.good: dict | None = None
        self.good_at = 0.0
        self.failed_at: float | None = None
        self.lock = asyncio.Lock()  # one read at a time: requests that come meanwhile wait for its answer


class _Stars:
    """What this process remembers of the stars of the GitHub projects the list names."""

    def __init__(self) -> None:
        # project in small letters -> (its stars, or None when GitHub knows no such project; when that was read)
        self.counts: dict[str, tuple[int | None, float]] = {}
        self.failed_at: float | None = None
        self.task: asyncio.Task | None = None  # the round that is asking GitHub now


_kept = _Kept()
_stars = _Stars()


def forget() -> None:
    """Start with nothing remembered (a changed address, and each test)."""
    global _kept, _stars
    if _stars.task is not None and not _stars.task.done():
        _stars.task.cancel()
    _kept = _Kept()
    _stars = _Stars()


def _client() -> httpx.AsyncClient:
    """The client that reads the list. Tests put a fake transport here: no test reads the internet."""
    return httpx.AsyncClient(timeout=ASK_S, follow_redirects=False)


def _plain(c: str) -> bool:
    """A character of one line of text, by the rule the PC has (cli/src/community.ts `plain`): no control character,
    no line break, and none of the unseen marks, some of which turn the reading direction so that a name shows as
    another name."""
    kind = unicodedata.category(c)
    return kind[0] != "C" and kind not in ("Zl", "Zp")


def _text(value, most: int) -> str | None:
    """`value` as one line of at most `most` characters, or None when it is not that: not a text, too long, or with
    a character that is not plain."""
    if not isinstance(value, str):
        return None
    value = value.strip()
    if len(value) > most or not all(_plain(c) for c in value):
        return None
    return value


def _fits(value, rule: re.Pattern) -> str:
    return value if isinstance(value, str) and rule.fullmatch(value) else ""


def _project(value) -> str:
    """`owner/name` of a GitHub project as the list wrote it, or "" when it is not one."""
    if not isinstance(value, str) or not _PROJECT.fullmatch(value):
        return ""
    return "" if value.split("/", 1)[1] in (".", "..") else value


def _pack(entry) -> dict | None:
    """One program as the page gets it, or None for an entry that is left out."""
    if not isinstance(entry, dict):
        return None
    pack_id = _fits(entry.get("id"), _ID)
    name = _text(entry.get("name"), 60)
    summary = _text(entry.get("summary"), 200)
    if not pack_id or not name or not summary:
        return None
    size = entry.get("size_mb")
    needs = entry.get("needs")
    apps = entry.get("apps")
    return {
        "id": pack_id,
        "name": name,
        "summary": summary,
        "category": _text(entry.get("category"), 60) or "",
        "version": _fits(entry.get("version"), _VERSION),
        "size_mb": size if type(size) is int and 0 <= size <= 500_000 else 0,
        "licence": _text(entry.get("licence"), 80) or "",
        "source": _text(entry.get("source"), 120) or "",
        "author": _fits(entry.get("author"), _AUTHOR),
        "github": _project(entry.get("github")),
        "tested": entry.get("tested") is True,
        "needs": list(dict.fromkeys(n for n in needs if _fits(n, _ID)))[:LIST_MAX] if isinstance(needs, list) else [],
        "apps": [a for a in (_text(x, 60) for x in apps) if a][:LIST_MAX] if isinstance(apps, list) else [],
        "removed": False,
    }


def clean(body: bytes) -> dict:
    """The answer for the page from the bytes of the list file. Raises _Refused when the file is not a list."""
    if len(body) > MAX_BYTES:
        raise _Refused("the list is too big")
    try:
        data = json.loads(body.decode("utf-8"))
    except (ValueError, RecursionError):
        raise _Refused("the list is not JSON") from None
    if not isinstance(data, dict) or type(data.get("format")) is not int or data["format"] != 1:
        raise _Refused("the list is not format 1")
    entries = data.get("packs")
    gone = data.get("removed", [])
    if not isinstance(entries, list) or not isinstance(gone, list):
        raise _Refused("the list has no programs")
    if len(entries) > MAX_PACKS or len(gone) > MAX_PACKS:
        raise _Refused("the list has too many programs")
    removed: dict[str, str] = {}
    for entry in gone:
        pack_id = _fits(entry.get("id"), _ID) if isinstance(entry, dict) else ""
        if pack_id and pack_id not in removed:
            removed[pack_id] = _text(entry.get("reason"), 200) or ""
    packs: dict[str, dict] = {}
    for entry in entries:
        pack = _pack(entry)
        if pack is not None and pack["id"] not in removed and pack["id"] not in packs:
            packs[pack["id"]] = pack
    # By category, then name. Programs with no category come last, where the page shows them as "Other".
    ordered = sorted(packs.values(), key=lambda p: (not p["category"], p["category"].casefold(), p["name"].casefold(), p["id"]))
    return _answer(True, packs=ordered, removed=[{"id": i, "reason": why} for i, why in removed.items()])


def _answer(available: bool, *, stale: bool = False, packs=(), removed=()) -> dict:
    return {
        "available": available, "stale": stale, "packs": list(packs), "removed": list(removed),
        "report_url": REPORT_URL, "list_url": LIST_URL,
    }


def _usable(url: httpx.URL) -> bool:
    """An address the list may be read from, by the rule the PC has (cli/src/community.ts `listUrl`): https, or plain
    http on this machine itself (a developer's own copy of the list). Never one with a name and password in it."""
    if not url.host or url.userinfo:
        return False
    return url.scheme == "https" or (url.scheme == "http" and url.host in _THIS_MACHINE)


async def _read(url: str) -> bytes:
    """The bytes of the file at `url`, MAX_BYTES at most. A redirect is followed REDIRECTS times and only to an address
    of the same kind (https stays https). Raises _Refused, or what httpx raises when the address cannot be reached."""
    first = httpx.URL(url)
    if not _usable(first):
        raise _Refused("the address is not an https address")
    at = first
    async with _client() as client:
        for _ in range(REDIRECTS + 1):
            async with client.stream("GET", at, headers={"Accept": "application/json", "User-Agent": "ScrutifAI"}) as r:
                if r.status_code in _MOVED:
                    to = r.headers.get("location")
                    at = at.join(to) if to else None
                    if at is None or at.scheme != first.scheme or not _usable(at):
                        raise _Refused("a redirect to another kind of address")
                    continue
                if r.status_code != 200:
                    raise _Refused(f"status {r.status_code}")
                said = r.headers.get("content-length", "")
                if said.isdigit() and int(said) > MAX_BYTES:
                    raise _Refused("the list is too big")
                body = bytearray()
                async for part in r.aiter_bytes():
                    body += part
                    if len(body) > MAX_BYTES:
                        raise _Refused("the list is too big")
                return bytes(body)
    raise _Refused("too many redirects")


def _fresh(kept: _Kept) -> dict | None:
    return kept.good if kept.good is not None and _now() - kept.good_at < KEEP_S else None


def _last(kept: _Kept) -> dict:
    """What to say when the list cannot be read now."""
    return {**kept.good, "stale": True} if kept.good is not None else _answer(False)


async def _listing() -> dict:
    """The list as it was read, without the stars."""
    url = settings.community_packs_url.strip()
    if not url:
        return _answer(False)  # the list is turned off
    if _kept.url != url:
        forget()
        _kept.url = url
    kept = _kept
    if (good := _fresh(kept)) is not None:
        return good
    async with kept.lock:
        if (good := _fresh(kept)) is not None:  # another request read it while this one waited
            return good
        if kept.failed_at is not None and _now() - kept.failed_at < RETRY_S:
            return _last(kept)
        try:
            async with asyncio.timeout(ASK_S):
                good = clean(await _read(url))
        except (_Refused, httpx.HTTPError, httpx.InvalidURL, OSError, TimeoutError) as e:
            # Never the file's own words in the log: only why it was not used.
            log.warning("the community list was not read: %s", e if isinstance(e, _Refused) else type(e).__name__)
            kept.failed_at = _now()
            return _last(kept)
        kept.good, kept.good_at, kept.failed_at = good, _now(), None
        return good


def _stale_projects(stars: _Stars, packs: list[dict]) -> list[str]:
    """The projects of the list whose stars are not known or were read more than a day ago, each once."""
    now = _now()
    out: list[str] = []
    for p in packs:
        project = p["github"].lower()
        had = stars.counts.get(project)
        if project and project not in out and (had is None or now - had[1] >= STARS_KEEP_S):
            out.append(project)
    return out


async def _ask_stars(stars: _Stars, projects: list[str]) -> None:
    """One round: ask GitHub for the stars of each project, STARS_MAX at most. A project GitHub does not know (it was
    renamed or deleted), or whose answer has no count, is remembered as having no count. When GitHub refuses (too many requests) or cannot be
    reached, the round ends and no other starts for STARS_RETRY_S. A count that was read before is kept."""
    try:
        async with _client() as client:
            for project in projects[:STARS_MAX]:
                async with asyncio.timeout(ASK_S):
                    r = await client.get(STARS_API + project, headers={"Accept": "application/vnd.github+json", "User-Agent": "ScrutifAI"})
                if r.status_code in (403, 429) or r.status_code >= 500:
                    raise _Refused(f"status {r.status_code}")
                count = None
                if r.status_code == 200 and len(r.content) <= MAX_BYTES:
                    try:
                        data = r.json()
                    except ValueError:
                        data = None
                    count = data.get("stargazers_count") if isinstance(data, dict) else None
                stars.counts[project] = (count if type(count) is int and 0 <= count <= 100_000_000 else None, _now())
    except (_Refused, httpx.HTTPError, httpx.InvalidURL, OSError, TimeoutError) as e:
        log.warning("the stars were not read: %s", e if isinstance(e, _Refused) else type(e).__name__)
        stars.failed_at = _now()


async def listing() -> dict:
    """The answer of GET /community-packs: the list, and for each program the stars of its GitHub project when they
    are known."""
    answer = await _listing()
    stars = _stars
    packs = answer["packs"]
    idle = stars.task is None or stars.task.done()
    rested = stars.failed_at is None or _now() - stars.failed_at >= STARS_RETRY_S
    if idle and rested and (projects := _stale_projects(stars, packs)):
        first = not stars.counts
        stars.task = asyncio.create_task(_ask_stars(stars, projects))
        if first:  # so the page has the counts the first time it is opened after a start
            await asyncio.wait({stars.task}, timeout=STARS_WAIT_S)
    known = {project: count for project, (count, _) in stars.counts.items()}
    return {**answer, "packs": [{**p, "stars": known.get(p["github"].lower()) if p["github"] else None} for p in packs]}
