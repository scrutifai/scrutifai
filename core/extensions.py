"""Extension points. The open edition runs with the defaults here. An add-on (a module named by
`settings.addon` with `install(ext)`) fills them in. See docs/superpowers/plans/2026-12-20-open-w1-boundary.md."""

import importlib
import logging
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any, Protocol

from fastapi import APIRouter

log = logging.getLogger(__name__)


class Identity(Protocol):
    """Who is signed in. The core asks `ext.identity or api.auth.LOCAL_IDENTITY`.

    `user_for_request` and `user_for_websocket` return the signed-in User or None (not signed in). A request may
    raise an HTTPException of its own (403 closed account, 503 sign-in down). `may_sign_in` is for sign-ins that
    do not pass through a request (API tokens, OAuth). `is_admin` says whether the user has admin rights.

    Two more methods are optional (api/auth.py asks for them by name): `admit(user)` raises an HTTPException for a
    user who may not come in by an API token or a signed file link, and `queue_owner_ids()` returns a subquery of
    the user ids whose waiting computers may start, or None for everyone."""

    async def user_for_request(self, request: Any, db: Any) -> Any: ...

    async def user_for_websocket(self, websocket: Any, db: Any) -> Any: ...

    def may_sign_in(self, user: Any) -> bool: ...

    def is_admin(self, user: Any) -> bool: ...


class ComputerEvents(Protocol):
    """Hears the account and computer events. Every hook runs in its own savepoint on the caller's session: one that
    raises is rolled back, logged and skipped, and never stops the account or the computer. A hook does not commit.

    `account_created(db, user_id)`: the user row was made. `computer_started(db, run, via, queued)`: a run row was
    made, `via` is the start route (`core.start_route`), `queued` says no host had a free slot. `computer_ended(db,
    run)`: the run first reached `rating_pending`, `done` or `failed`.

    One more hook is optional (a listener without it is skipped): `computer_flagged(db, run, flag, **details)`, the
    host agent flagged the computer (`flag` is `cpu_flag`: at its CPU cap with a still screen and no activity)."""

    async def account_created(self, db: Any, user_id: Any) -> None: ...

    async def computer_started(self, db: Any, run: Any, via: str, queued: bool) -> None: ...

    async def computer_ended(self, db: Any, run: Any) -> None: ...


class StartPolicy(Protocol):
    """May this user start a computer or a team, and how big may a team be. Every method may raise an
    HTTPException, which the caller gets as it is. `check_computer` runs under the start lock, so two parallel
    starts cannot both take the last place. `live_limit` is the most computers the user may have at once, None
    for no limit of its own (the machine's slots and `settings.team_max_seats` still apply).

    A policy may also have `add_room(db, user, room) -> dict`. It is asked for by name (`team_add_room` below), so a
    policy without it keeps working: its own say on Add computers for a running team. `room` is the team's answer
    {"most", "why": {"code", "max"}} (api/teams.py `add_room`). It returns that, or a lower "most" with its own "why",
    which may carry "text": the sentence the person reads in place of the core's. The open edition has none."""

    async def check_computer(self, db: Any, user: Any, config: dict, now: Any) -> None: ...

    async def check_team(self, db: Any, user_id: Any, now: Any) -> None: ...

    async def live_limit(self, db: Any, user: Any) -> int | None: ...


class OpenStarts:
    """The open edition: no limit per user."""

    async def check_computer(self, db: Any, user: Any, config: dict, now: Any) -> None:
        return None

    async def check_team(self, db: Any, user_id: Any, now: Any) -> None:
        return None

    async def live_limit(self, db: Any, user: Any) -> int | None:
        return None


class StoragePolicy(Protocol):
    """How much a user may store (their files plus their runs' outputs). Both methods return None for no limit.
    `remaining` is `quota - used`, never below 0, with `freed` taken off used first (the old size of a file being
    replaced)."""

    async def quota_bytes(self, db: Any, user_id: Any) -> int | None: ...

    async def remaining(self, db: Any, user_id: Any, *, freed: int = 0) -> int | None: ...


class NoQuota:
    """The open edition: no storage limit per user."""

    async def quota_bytes(self, db: Any, user_id: Any) -> int | None:
        return None

    async def remaining(self, db: Any, user_id: Any, *, freed: int = 0) -> int | None:
        return None


@dataclass
class Extensions:
    routers: list[APIRouter] = field(default_factory=list)
    identity: Identity | None = None
    events: list[ComputerEvents] = field(default_factory=list)
    starts: StartPolicy = field(default_factory=OpenStarts)
    storage: StoragePolicy = field(default_factory=NoQuota)
    # Functions `user -> dict` whose result is merged into GET /me.
    me_fields: list[Callable[[Any], dict]] = field(default_factory=list)
    loaded: str | None = None


ext = Extensions()


def load_addon(name: str | None, target: Extensions | None = None) -> None:
    """Import the add-on `name` and let it install itself into `target` (default `ext`), once.

    `None` is the open edition (a no-op, also when an add-on is already loaded). An empty name (SCRUTIFAI_ADDON set
    but empty) and a missing add-on module fail loudly. An add-on whose own imports fail raises that error
    unchanged."""
    target = ext if target is None else target
    if name is None:
        return
    if not name.strip():
        raise RuntimeError("SCRUTIFAI_ADDON is empty: unset it for the open edition")
    if target.loaded == name:
        return
    if target.loaded is not None:
        raise RuntimeError(f"add-on {target.loaded!r} is already loaded, cannot load {name!r}")
    try:
        module = importlib.import_module(name)
    except ModuleNotFoundError as e:
        if e.name == name.split(".")[0]:
            raise RuntimeError(f"add-on {name!r} not found") from e
        raise
    module.install(target)
    target.loaded = name


async def _emit(db: Any, name: str, *args: Any, **kwargs: Any) -> None:
    for hook in list(ext.events):
        try:
            async with db.begin_nested():
                await getattr(hook, name)(db, *args, **kwargs)
        except Exception:
            log.exception("%s hook %s failed", name, type(hook).__name__)


async def emit_account_created(db: Any, user_id: Any) -> None:
    await _emit(db, "account_created", user_id)


async def emit_computer_started(db: Any, run: Any, via: str, queued: bool) -> None:
    await _emit(db, "computer_started", run, via, queued)


async def emit_computer_ended(db: Any, run: Any) -> None:
    await _emit(db, "computer_ended", run)


async def emit_computer_flagged(db: Any, run: Any, flag: str, **details: Any) -> None:
    for hook in list(ext.events):
        if getattr(hook, "computer_flagged", None) is None:
            continue
        try:
            async with db.begin_nested():
                await hook.computer_flagged(db, run, flag, **details)
        except Exception:
            log.exception("computer_flagged hook %s failed", type(hook).__name__)


async def team_add_room(db: Any, user: Any, room: dict) -> dict:
    """The start policy's own say on Add computers for a running team (`StartPolicy`), or `room` as it is when the
    policy has no `add_room`."""
    ask = getattr(ext.starts, "add_room", None)
    return await ask(db, user, room) if ask is not None else room
