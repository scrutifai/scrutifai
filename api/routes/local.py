"""The host helper's requests (contract C3). Open edition only: with an add-on loaded every route here is a 404.

The server runs in Docker and cannot touch the user's PC. The helper (cli/src/helper.ts, the `scrutifai up` window)
does that part: it installs agent tools, starts a team's agents and signs in to ScrutifAI's servers. The web app asks,
the helper claims, does the work and reports.

- `POST /local/requests` {kind, payload} -> {id}. The signed-in owner (never a `scr_` token: agents hold one).
- `GET /local/requests/{id}` -> {id, kind, status: queued|running|done|failed, message, result}. The asker only.
- `POST /local/requests/{id}/stop` -> the same view. The asker only, and only for a kind in STOPPABLE (Open folder's
  copy): a request that waits or runs ends as failed with ASKER_STOPPED, and the helper's next call for it is a 409.
- `GET /local/team-limits` -> {pc, plain, deep}: how big a team may be on this PC, for the Start a team form.
- `POST /local/helper/claim` -> {id, kind, payload}, the oldest queued request, or 204.
- `POST /local/helper/{id}/progress` {message}: a line for the page while the request runs.
- `POST /local/helper/{id}/beat`: "still working". The helper sends it every 20 s for each request it works on.
- `POST /local/helper/{id}/done` {ok, message, result?}: the end.
- `POST /local/helper/{id}/token` -> {token}: a `scr_` token of the asker for the agents of a `start_team` request,
  or for the one AI tool a `connect_tool` request names (contract C5). The tool's token is named after the tool, and
  the one made before under that name is ended first, so a second press never leaves two.
- `GET /local/helper/{id}/files?after=` -> a page of the files an `open_folder` request copies into a normal folder of
  the PC, each with a signed link to its bytes (api/team_folder.py). Only while the helper works on that request. The
  team and the scope are the request's own, and the team must be the asker's.
The helper routes take `Authorization: Bearer <SCRUTIFAI_LOCAL_TOKEN>` (`api.local_auth.local_helper`: a token of
32 characters or more, compared in constant time). The Host and Origin rules of api/local_auth.py hold here as for
every route: the server answers only under this PC's own names, and a request with the owner's cookie must come from
the app's own pages.

    POST /local/helper/token          200 {token}: a `scr_` token of this PC's owner, for the command-line tool on
                                      this PC (its `team`, `worker` and `stop` commands). Each call ends the one
                                      made before, so they do not pile up.

progress, beat and done answer 200 {"ok": true}.

The server keeps no list of kinds: the helper knows them (cli/src/helper.ts `registerKind`).

No request waits for ever. A queued one nobody claims fails after QUEUE_TTL. A running one fails when the helper gave
no sign of life (claim, progress, beat) for RUNNING_TTL: its window was closed or the PC restarted. If the helper was
only away (the PC slept, the API restarted), its next beat, progress or done brings that request back. Finished rows
are deleted after KEEP_FINISHED.

API keys (spec A4): a key typed in the app is taken out of the payload before the row is written and held in this
process's memory (`SECRETS`) until the helper claims the request, at most SECRET_TTL seconds (a timer drops it). It is
never in the database and never sent back to the web app. The row only keeps the mark `has_key`. When the key is gone
at the claim (the API was restarted in between), the request fails with KEY_LOST and the helper never sees it. This
needs the API to run as one process, which the open install does.
"""

import asyncio
import json
import time
import uuid
from datetime import datetime, timedelta, timezone
from typing import Any

import pydantic
from fastapi import APIRouter, Depends, HTTPException, Response
from sqlalchemy import delete, func, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from api import local_auth, team_folder
from api import teams as team_api
from api.auth import LOCAL_IDENTITY, account_user, user_for_email
from api.local_auth import local_helper
from core import apitokens
from core.settings import settings
from db.models import LocalRequest, User
from db.session import get_db

# A request nobody claims for this long fails: the helper window is not open. It also stops an old press from
# starting a team hours later.
QUEUE_TTL = timedelta(seconds=120)
NOT_OPEN = "ScrutifAI's window on this PC is not open. Start ScrutifAI again, keep its window open, then try again."
# A running request whose helper gave no sign of life for this long fails. The helper sends one every 20 s.
RUNNING_TTL = timedelta(seconds=90)
STOPPED = (
    "ScrutifAI's window on this PC stopped answering before this was done. Check that the window is open, then try again."
)
KEY_LOST = "The key did not reach this PC. Type the key again."
KEEP_FINISHED = timedelta(days=1)  # finished rows are deleted after this
SECRET_TTL = QUEUE_TTL.total_seconds() + 10  # seconds a key may wait in memory for the helper
HAS_KEY = "has_key"  # the row's mark that a key was typed (the key itself is never in the row)
PAYLOAD_MAX = 16_000  # characters of JSON
RESULT_MAX = 64_000
MESSAGE_MAX = 2000
SECRET_KEYS = ("apiKey",)  # payload fields that never reach the database
AGENT_TOKEN_NAME = "Agents on this PC"
HELPER_TOKEN_NAME = "This PC"  # the command-line tool's own token, as the Connect page lists it
TEAM_KIND = "start_team"
CONNECT_KIND = "connect_tool"
CONTINUE_KIND = "continue_team"  # team saving: the agents of a team that was started again (api/team_continue.py)
TOKEN_KINDS = (TEAM_KIND, CONTINUE_KIND, CONNECT_KIND)  # the kinds whose helper work needs the asker's token
FOLDER_KIND = team_folder.KIND  # Open folder: a team's saved files copied into a normal folder of the PC
STOPPABLE = (FOLDER_KIND,)  # the kinds the asker may stop (the page's Stop button while the files are copied)
ASKER_STOPPED = "Stopped."  # not STOPPED: a request its asker stopped never comes back
# The owner's own AI tools the command-line tool can add ScrutifAI to (cli/src/connect/targets.ts TARGETS, kept equal
# by a test): payload `target` -> the tool's name. The tool's token is named by `connect_token_name`.
CONNECT_TOOL_NAMES = {
    "claude-code": "Claude Code",
    "claude-desktop": "Claude Desktop",
    "codex": "Codex",
    "gemini": "Gemini CLI",
    "cursor": "Cursor",
    "vscode": "VS Code",
    "windsurf": "Windsurf",
    "opencode": "opencode",
    "grok": "Grok Build",
    "muse": "Muse Code",
}
UNKNOWN_TOOL = "ScrutifAI does not know that tool."
# The end of the name of a token made here for a tool, as the Connect page lists it: "Codex (added by ScrutifAI)".
# No other path gives a token such a name by itself: a token typed on the Connect page is named by the user, and a
# tool's own sign-in is named by the tool ("Codex"). The name is all there is to tell the route's own tokens by (the
# token table has no field for who made a token), so a token the user typed under exactly this name is ended like
# one of the route's own. SECURITY.md says so.
ADDED_BY = " (added by ScrutifAI)"


def connect_token_name(target: str) -> str:
    return CONNECT_TOOL_NAMES[target] + ADDED_BY


# request id -> (when it was put here, the secret payload fields). Emptied on claim and on expiry.
SECRETS: dict[uuid.UUID, tuple[float, dict[str, Any]]] = {}
# request id -> (when it was put here, the id of the token made for that `connect_tool` request). Only the id, never
# the token. From the token call until the request is finished (`done`, or the first read of a finished one), at most
# MADE_TTL seconds. `done` keeps this token and ends the older ones of its name. When the API was started again in
# between, the id is gone and `done` ends none.
MADE: dict[uuid.UUID, tuple[float, uuid.UUID]] = {}
MADE_TTL = 3600.0


def _open_only() -> None:
    if settings.addon is not None:
        raise HTTPException(404, "Not Found")


router = APIRouter(dependencies=[Depends(_open_only)])


class RequestIn(pydantic.BaseModel):
    kind: str = pydantic.Field(pattern=r"^[a-z][a-z0-9_]{0,39}$")
    payload: dict[str, Any] = pydantic.Field(default_factory=dict)

    @pydantic.field_validator("payload")
    @classmethod
    def _small(cls, v: dict) -> dict:
        if len(json.dumps(v)) > PAYLOAD_MAX:
            raise ValueError("the payload is too big")
        return v


class ProgressIn(pydantic.BaseModel):
    message: str = pydantic.Field(max_length=MESSAGE_MAX)


class DoneIn(pydantic.BaseModel):
    ok: bool
    message: str = pydantic.Field(default="", max_length=MESSAGE_MAX)
    result: dict[str, Any] | list[Any] | None = None

    @pydantic.field_validator("result")
    @classmethod
    def _small(cls, v):
        if v is not None and len(json.dumps(v)) > RESULT_MAX:
            raise ValueError("the result is too big")
        return v


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _uuid(value: str) -> uuid.UUID:
    try:
        return uuid.UUID(value)
    except ValueError:
        raise HTTPException(404, "no such request") from None


def _forget_old_secrets() -> None:
    cutoff = time.monotonic() - QUEUE_TTL.total_seconds()
    for rid in [rid for rid, (put, _) in SECRETS.items() if put < cutoff]:
        SECRETS.pop(rid, None)
    cutoff = time.monotonic() - MADE_TTL
    for rid in [rid for rid, (put, _) in MADE.items() if put < cutoff]:
        MADE.pop(rid, None)


def _keep_secret(rid: uuid.UUID, secret: dict[str, Any]) -> None:
    """Hold a typed key for the helper, and drop it on a timer: no later call is needed to forget it."""
    SECRETS[rid] = (time.monotonic(), secret)
    asyncio.get_running_loop().call_later(SECRET_TTL, SECRETS.pop, rid, None)


async def _expire(db: AsyncSession) -> None:
    """Fail the queued requests nobody claimed in time, and the running ones whose helper stopped answering."""
    now = _now()
    await db.execute(
        update(LocalRequest)
        .where(LocalRequest.status == "queued", LocalRequest.created_at < now - QUEUE_TTL)
        .values(status="failed", message=NOT_OPEN, finished_at=now)
    )
    await db.execute(
        update(LocalRequest)
        .where(
            LocalRequest.status == "running",
            func.coalesce(LocalRequest.heartbeat_at, LocalRequest.claimed_at, LocalRequest.created_at) < now - RUNNING_TTL,
        )
        .values(status="failed", message=STOPPED, finished_at=now)
    )
    await db.commit()
    _forget_old_secrets()


def _view(row: LocalRequest) -> dict:
    return {"id": str(row.id), "kind": row.kind, "status": row.status, "message": row.message or "", "result": row.result}


async def _running(db: AsyncSession, request_id: str, alive: bool = False) -> LocalRequest:
    """The request the helper is working on: 404 when there is none, 409 when it is not running.

    `alive`: this call is a sign of life from the helper (beat, progress, done). A request that was failed only for
    silence comes back with it: the PC slept or the API was restarted for longer than RUNNING_TTL, and the helper
    is still at work on a long install or sign-in. A request that ended any other way stays ended."""
    row = await db.get(LocalRequest, _uuid(request_id), populate_existing=True)
    if row is None:
        raise HTTPException(404, "no such request")
    if alive and row.status == "failed" and row.message == STOPPED:
        row.status, row.message, row.finished_at = "running", "", None
    if row.status != "running":
        raise HTTPException(409, f"the request is {row.status}, not running")
    return row


@router.post("/local/requests", status_code=201)
async def ask(body: RequestIn, user: User = Depends(account_user), db: AsyncSession = Depends(get_db)):
    payload = {k: v for k, v in body.payload.items() if k not in SECRET_KEYS and k != HAS_KEY}
    secret = {k: v for k, v in body.payload.items() if k in SECRET_KEYS}
    if secret:
        payload[HAS_KEY] = True
    row = LocalRequest(id=uuid.uuid4(), user_id=user.id, kind=body.kind, payload=payload)
    # Finished rows are of no use after a day (every visit to Home or Connect adds one).
    await db.execute(
        delete(LocalRequest).where(
            LocalRequest.status.in_(("done", "failed")), LocalRequest.finished_at < _now() - KEEP_FINISHED
        )
    )
    db.add(row)
    if secret:
        _keep_secret(row.id, secret)  # before the commit: the row can be claimed the moment it is there
    try:
        await db.commit()
    except Exception:
        SECRETS.pop(row.id, None)
        raise
    _forget_old_secrets()
    return {"id": str(row.id)}


@router.get("/local/team-limits")
async def team_limits(user: User = Depends(account_user), db: AsyncSession = Depends(get_db)):
    """How big a team may be on this PC, for the Start a team form: {"pc": the computers this PC runs at once (null:
    not set), "plain": the most for a team with a Lead, sub-Leads and workers, "deep": the most with the experimental
    group Leads} (api.teams.limits)."""
    return await team_api.limits(db, user)


@router.get("/local/requests/{request_id}")
async def read(request_id: str, user: User = Depends(account_user), db: AsyncSession = Depends(get_db)):
    rid = _uuid(request_id)
    await _expire(db)
    row = await db.get(LocalRequest, rid, populate_existing=True)
    if row is None or row.user_id != user.id:
        raise HTTPException(404, "no such request")
    if row.status in ("failed", "done"):
        SECRETS.pop(row.id, None)
        MADE.pop(row.id, None)
    return _view(row)


@router.post("/local/requests/{request_id}/stop")
async def stop(request_id: str, user: User = Depends(account_user), db: AsyncSession = Depends(get_db)):
    """The asker stops a request that waits or runs (the page's Stop while files are copied, and a press nobody on
    the PC took up). The helper learns it from its next call for the request: a 409. A finished request stays as it
    ended."""
    row = await db.get(LocalRequest, _uuid(request_id), with_for_update=True, populate_existing=True)
    if row is None or row.user_id != user.id:
        await db.rollback()
        raise HTTPException(404, "no such request")
    if row.kind not in STOPPABLE:
        await db.rollback()
        raise HTTPException(409, "this request cannot be stopped")
    if row.status in ("queued", "running"):
        row.status, row.message, row.finished_at = "failed", ASKER_STOPPED, _now()
    view = _view(row)
    await db.commit()
    return view


@router.post("/local/helper/claim")
async def claim(_: None = Depends(local_helper), db: AsyncSession = Depends(get_db)):
    await _expire(db)
    while True:
        row = (
            await db.execute(
                select(LocalRequest)
                .where(LocalRequest.status == "queued")
                .order_by(LocalRequest.created_at, LocalRequest.id)
                .limit(1)
                .with_for_update(skip_locked=True)
                .execution_options(populate_existing=True)
            )
        ).scalar_one_or_none()
        if row is None:
            await db.rollback()
            return Response(status_code=204)
        now = _now()
        payload = {k: v for k, v in (row.payload or {}).items() if k != HAS_KEY}
        secret = SECRETS.get(row.id, (0.0, {}))[1]
        if (row.payload or {}).get(HAS_KEY) and not secret:
            # The key typed for this request is gone (the API was restarted). Without it the helper would carry on
            # with an older saved key and say "ready": fail it and serve the next request.
            row.status, row.message, row.finished_at = "failed", KEY_LOST, now
            await db.commit()
            continue
        row.status = "running"
        row.claimed_at = now
        row.heartbeat_at = now
        out = {"id": str(row.id), "kind": row.kind, "payload": {**payload, **secret}}
        await db.commit()
        SECRETS.pop(row.id, None)  # handed over once, after the claim is safely written
        return out


@router.post("/local/helper/token")
async def helper_token(_: None = Depends(local_helper), db: AsyncSession = Depends(get_db)):
    """A `scr_` token of this PC's owner for the command-line tool on this PC, so its `team`, `worker` and `stop`
    commands work with no sign-in step. The owner is the one the sign-in link makes (made here when the link was not
    opened yet). The token made by the call before is ended first. The helper keeps the token in the user's own
    folder (~/.scrutifai/config.json)."""
    owner = await user_for_email(db, local_auth.LOCAL_OWNER_EMAIL)
    if not LOCAL_IDENTITY.may_sign_in(owner):
        raise HTTPException(403, "this account is closed")
    for old in await apitokens.list_for(db, owner.id):
        if old.name == HELPER_TOKEN_NAME:
            await apitokens.revoke(db, owner.id, old.id)
    try:
        _row, token = await apitokens.create(db, owner, HELPER_TOKEN_NAME)
    except apitokens.TooManyTokens:
        raise HTTPException(
            409, f"You have {apitokens.MAX_LIVE} tokens. Revoke one on the Connect page, then try again."
        ) from None
    return {"token": token}


@router.post("/local/helper/{request_id}/progress")
async def progress(
    request_id: str, body: ProgressIn, _: None = Depends(local_helper), db: AsyncSession = Depends(get_db)
):
    row = await _running(db, request_id, alive=True)
    row.message = body.message
    row.heartbeat_at = _now()
    await db.commit()
    return {"ok": True}


@router.post("/local/helper/{request_id}/beat")
async def beat(request_id: str, _: None = Depends(local_helper), db: AsyncSession = Depends(get_db)):
    """The helper is still working on this request. 409 when the request has ended."""
    row = await _running(db, request_id, alive=True)
    row.heartbeat_at = _now()
    await db.commit()
    return {"ok": True}


@router.post("/local/helper/{request_id}/done")
async def done(request_id: str, body: DoneIn, _: None = Depends(local_helper), db: AsyncSession = Depends(get_db)):
    row = await _running(db, request_id, alive=True)
    row.heartbeat_at = _now()
    row.status = "done" if body.ok else "failed"
    row.message = body.message
    row.result = body.result
    row.finished_at = _now()
    kind, user_id, target = row.kind, row.user_id, (row.payload or {}).get("target")
    made = MADE.pop(row.id, None)
    await db.commit()
    # ScrutifAI is in the tool now, with the token made for this request. The older tokens of that name are ended
    # here and not when the new one was made: had the write on the PC failed, the tool would still hold the old one.
    # Kept: this request's own token (by its id, not by its date), and the tokens of requests that are still in work
    # (a second Add of the same tool: the helper writes that token next). A request that made no token ends none.
    if body.ok and made is not None and kind == CONNECT_KIND and isinstance(target, str) and target in CONNECT_TOOL_NAMES:
        name = connect_token_name(target)
        keep = {made[1]} | {token_id for _put, token_id in MADE.values()}
        old = [t.id for t in await apitokens.list_for(db, user_id) if t.name == name and t.id not in keep]
        for token_id in old:
            await apitokens.revoke(db, user_id, token_id)
    return {"ok": True}


@router.get("/local/helper/{request_id}/files")
async def folder_files(
    request_id: str, after: str | None = None, _: None = Depends(local_helper), db: AsyncSession = Depends(get_db)
):
    """A page of the files an `open_folder` request copies (api.team_folder.listing). Only while the helper works on
    the request. The team and the scope come from the request the owner's page made, never from this call, and the
    team must be the asker's own."""
    row = await _running(db, request_id)
    if row.kind != FOLDER_KIND:
        raise HTTPException(409, "this request copies no files")
    payload = row.payload or {}
    user = await db.get(User, row.user_id)
    if user is None:
        raise HTTPException(404, "no such request")
    row.heartbeat_at = _now()  # a long list is a sign of life too
    team_id, scope = payload.get("team"), payload.get("scope")
    await db.commit()
    team = await team_api.own_team(db, user, team_id)
    return await team_folder.listing(db, team, user.id, scope, after)


@router.post("/local/helper/{request_id}/token")
async def agent_token(request_id: str, _: None = Depends(local_helper), db: AsyncSession = Depends(get_db)):
    """A `scr_` token of the asker. Only while the helper works on the request.

    `start_team` and `continue_team`: for the agents the helper starts on the PC (the launcher signs in to /teams and
    /mcp with it). The helper keeps it in the user's own folder.
    `connect_tool`: for the one AI tool the request names (payload `target`, one of CONNECT_TOOL_NAMES). The helper
    writes it into that tool's own settings. Its name is `connect_token_name`. Nothing is ended here: the tokens
    made before under that name are ended when the helper says the tool holds the new one (`done`). Which token
    this request made is remembered for that (`MADE`)."""
    row = await _running(db, request_id)
    if row.kind not in TOKEN_KINDS:
        raise HTTPException(409, "this request needs no token")
    name = AGENT_TOKEN_NAME
    rid, for_tool = row.id, row.kind == CONNECT_KIND
    if row.kind == CONNECT_KIND:
        target = (row.payload or {}).get("target")
        if not isinstance(target, str) or target not in CONNECT_TOOL_NAMES:
            raise HTTPException(409, UNKNOWN_TOOL)
        name = connect_token_name(target)
    user = await db.get(User, row.user_id)
    try:
        made, token = await apitokens.create(db, user, name)
    except apitokens.TooManyTokens:
        raise HTTPException(
            409, f"You have {apitokens.MAX_LIVE} tokens. Revoke one on the Connect page, then try again."
        ) from None
    if for_tool:
        MADE[rid] = (time.monotonic(), made.id)
    return {"token": token}
