"""Agent team routes (prototype only: `settings.teams_enabled`; the logic is in api/teams.py, the designs in
docs/superpowers/specs/2026-12-19-agent-team-design.md and ...-agent-team-v2-design.md, the shapes in the shared
contracts of docs/superpowers/plans/2026-12-19-ship-agent-computers.md).

Sign-in: the web app's normal sign-in everywhere. Routes marked "token" also take `Authorization: Bearer scr_...` (the
CLI launcher, scripts). Accepting a proposal never takes a token: every agent of a team holds the owner's token, and
Start workers must be a person's press. The owner's #team post takes no token either: it speaks as the owner.

- `POST /teams` (token) makes the team and starts its Lead (workers 0..3 up front, default 0: Lead first). `repos`
  names the GitHub repositories each computer of the team gets (api/github.py, whose own routes are in
  api/routes/github.py). `files` names paths in the owner's Files that the Lead's computer starts with.
- `GET /teams` (token) the user's teams. `GET /teams/{id}` (token) the team page's feed.
- `POST /teams/{id}/messages` the owner writing in #team. A private message to one member is the run's own
  `POST /runs/{run_id}/messages`.
- `POST /teams/{id}/proposals/{pid}/accept` the owner's Start workers.
- `PATCH /teams/{id}/members/{label}` the owner's job title for a member (`{"job": "QA tester"}`; null or empty takes
  it away). Like accept, never a token: the owner names the members, an agent names them only by proposing them.
- `PUT /teams/{id}/setup` the owner's Set-up panel: the layout, its models and the auto start switch
  (api/team_autostart.py). Like accept, never a token: agents hold the owner's token and must not widen their team.
- `PUT /teams/{id}/away` the owner's Stepping away and I'm back (`{"away": true}`, api.teams.set_away). Never a token:
  an agent must not decide that the owner's answers are not needed.
- `PUT /teams/{id}/subagents` the owner's Subagents switch (`{"on": true}`, api.teams.set_subagents). Never a token.
- `POST /teams/{id}/agents` (token) the launcher's report on a member's agent.
- `GET /teams/{id}/files`, `GET /teams/{id}/files/download` the Files panel.
- `GET /teams/{id}/results` the team's results (the Lead's `deliver`, else /home/agent/team/final), `GET
  /teams/{id}/outputs?label=` one computer's saved files, `POST /teams/{id}/links` a signed link to a file or a zip.
  Signed links (or the sign-in) open `GET /teams/{id}/zip/{scope}` (streamed), `GET /teams/{id}/get/{label}/{path}`,
  `GET /teams/{id}/copy/{label}/{path}` (a live computer's Save files now copy) and `GET /teams/{id}/thumbs/{label}/{path}`
  (api/team_results.py). `POST /teams/{id}/links` kind "recording" gives the link to a stopped computer's screen
  recording, `GET /teams/{id}/recording/{label}`: the team page's player uses it, and `?download=1` saves it as a file.
- `POST /teams/{id}/save-now` the signed-in owner's Save files now: a copy of each running computer's files, so zips
  download while the team is live (api.teams.save_now). A single big file needs no press: its download makes a copy of
  that one file when there is no current one (api.teams.download_file).
- `POST /teams/{id}/stop` (token) stops the workers first, then the Lead, whose stop keeps the shared folder.
"""

import typing

import pydantic
from fastapi import APIRouter, Depends, HTTPException, Request
from sqlalchemy.ext.asyncio import AsyncSession

from api import team_autostart, team_results
from api import teams as team_api
from api.auth import account_user, current_user
from api.file_links import file_user
from api.auth_tokens import token_user_and_row
from api.routes.runs import get_hub
from core import apitokens, start_route
from db.models import Team, User
from db.session import get_db

router = APIRouter()


class ModelIn(pydantic.BaseModel):
    id: str = pydantic.Field(min_length=1, max_length=80)
    name: str = pydantic.Field(min_length=1, max_length=80)
    harness: str = pydantic.Field(min_length=1, max_length=40)


class TeamIn(pydantic.BaseModel):
    name: str = pydantic.Field(default="Team", min_length=1, max_length=80)
    workers: int = pydantic.Field(default=0, ge=0, le=team_api.GROUP_MAX)
    models: list[ModelIn] | None = pydantic.Field(default=None, max_length=20)
    task: str | None = pydantic.Field(default=None, max_length=8000)
    lead_model: str | None = pydantic.Field(default=None, max_length=80)  # the model the launcher runs the Lead with
    gpu: pydantic.StrictBool = False  # W1 of the workers up front gets a GPU when one is free
    # The shape the owner asks for (L3): {"sub_leads", "workers_each", "lead_workers": 0..3, "gpu": bool}, and
    # optionally the set-up's "models" (allowed ids) (docs/superpowers/specs/2026-12-21-team-autostart-design.md)
    layout: dict | None = None
    auto_start: pydantic.StrictBool | None = None  # proposals that fit the layout start at once; default on with a layout
    # The GitHub repositories each computer of the team gets, ["owner/name", ...], at most 5 (the open edition):
    # checked by api.github.clean_repos, in plain words
    repos: typing.Any = None
    subagents: pydantic.StrictBool = False  # the owner's Subagents switch (api.teams.set_subagents)
    # Paths in the owner's Files that the Lead's computer starts with, in /home/agent/files: checked by
    # api.teams.start_files, in plain words
    files: typing.Any = None


class SetupIn(pydantic.BaseModel):
    layout: dict | None = None
    auto_start: pydantic.StrictBool


class AddIn(pydantic.BaseModel):
    count: pydantic.StrictInt = pydantic.Field(ge=1, le=team_api.LEAD_WORKERS_MAX + team_api.GROUP_MAX)
    note: str | None = pydantic.Field(default=None, max_length=team_api.ADD_NOTE_MAX)  # what they are for


class AwayIn(pydantic.BaseModel):
    away: pydantic.StrictBool


class SubagentsIn(pydantic.BaseModel):
    on: pydantic.StrictBool


class TeamPostIn(pydantic.BaseModel):
    text: str = pydantic.Field(min_length=1, max_length=4000)
    channel: str | None = pydantic.Field(default=None, max_length=10)  # "#team" (the default) or a sub-Lead's "#L1"
    voice: bool = False  # said in voice mode: the replies are read aloud, so the agents are asked to keep them short


class MemberIn(pydantic.BaseModel):
    job: typing.Any  # a job title, or null or empty text for none: checked by api.teams.clean_job, in plain words


class AcceptIn(pydantic.BaseModel):
    gpu: dict[str, pydantic.StrictBool] | None = pydantic.Field(default=None, max_length=20)  # the owner's GPU switches


class LinkIn(pydantic.BaseModel):
    kind: str = pydantic.Field(max_length=10)  # file | zip | recording
    label: str | None = pydantic.Field(default=None, max_length=20)  # a file's or a recording's computer
    path: str | None = pydantic.Field(default=None, max_length=1000)  # a computer path
    rel: str | None = pydantic.Field(default=None, max_length=1000)  # a path among a computer's saved files
    scope: str | None = pydantic.Field(default=None, max_length=1000)  # a zip: all | results | <label>[/<folder>]


class HelperIn(pydantic.BaseModel):
    n: int = pydantic.Field(ge=1, le=8)  # the subagent's number on its agent's card
    text: str = pydantic.Field(max_length=2000)  # what it does, as its agent described it


class AgentIn(pydantic.BaseModel):
    label: str = pydantic.Field(min_length=1, max_length=20)
    state: str
    detail: str | None = pydantic.Field(default=None, max_length=2000)
    activity: str | None = None  # "thinking": the agent's log moved (the launcher's heartbeat)
    model: ModelIn | None = None  # with "started": the model the agent really runs with (its tag shows it)
    # The agent's running subagents, for the squares on its card (api/agent_helpers.py). None: nothing said about them.
    helpers: list[HelperIn] | None = pydantic.Field(default=None, max_length=8)


def _bearer_token(request: Request) -> str:
    header = request.headers.get("authorization", "")
    return header[7:].strip() if header.lower().startswith("bearer ") else ""


async def token_or_account_user(request: Request, db: AsyncSession = Depends(get_db)) -> User:
    """A `scr_` token's user (personal, CLI or OAuth: `api.auth_tokens`), or the signed-in account (as
    `account_user`). A bad or expired `scr_` token is a 401."""
    if _bearer_token(request).startswith(apitokens.PREFIX):
        user, _row = await token_user_and_row(request, db)
        return user
    return await account_user(await current_user(request, db))


async def signed_in_owner(request: Request, db: AsyncSession = Depends(get_db)) -> User:
    """The signed-in account only: a `scr_` token is refused (401), since agents hold the owner's token."""
    if _bearer_token(request).startswith(apitokens.PREFIX):
        raise HTTPException(401, "only the signed-in owner can do this, not a token")
    return await account_user(await current_user(request, db))


@router.post("/teams", status_code=201)
async def create_team_route(
    body: TeamIn, request: Request, user: User = Depends(token_or_account_user), db: AsyncSession = Depends(get_db),
    hub=Depends(get_hub),
):
    # The first computer's route (core/start_route.py): the CLI signs in with a scr_ token, the prototype's team
    # launcher with a web sign-in.
    by_token = _bearer_token(request).startswith(apitokens.PREFIX)
    with start_route.route(start_route.CLI if by_token else start_route.TEAM):
        return await create_team(body=body, user=user, db=db, hub=hub)


async def create_team(body: TeamIn, user: User, db: AsyncSession, hub):
    """Start a team. Also called by /v1/teams (api/routes/v1.py)."""
    models = [m.model_dump() for m in body.models] if body.models is not None else None
    return await team_api.create_team(
        db, hub, user.id, name=body.name, workers=body.workers, models=models, task=body.task, lead_model=body.lead_model,
        gpu=body.gpu, layout=body.layout, auto_start=body.auto_start, repos=body.repos, subagents=body.subagents,
        files=body.files,
    )


@router.get("/teams")
async def list_teams(user: User = Depends(token_or_account_user), db: AsyncSession = Depends(get_db)):
    return await team_api.list_teams(db, user.id)


@router.get("/teams/{team_id}")
async def get_team(
    team_id: str, user: User = Depends(token_or_account_user), db: AsyncSession = Depends(get_db), hub=Depends(get_hub),
):
    team = await team_api.own_team(db, user, team_id)
    from api import team_continue  # imports api.teams

    await team_continue.settle(db, team)  # the open edition: a team whose computers are all gone shows as stopped
    # A computer that ended without a clean stop: its files are saved now if they can be. Nothing for any other team.
    tid = team.id
    await team_api.settle_lost(db, hub, team)
    team = await db.get(Team, tid, populate_existing=True)
    out = await team_api.feed(db, team)
    await db.commit()
    return out


@router.post("/teams/{team_id}/messages")
async def post_to_team(
    team_id: str, body: TeamPostIn, user: User = Depends(account_user), db: AsyncSession = Depends(get_db)
):
    team = await team_api.own_team(db, user, team_id)
    return await team_api.post_owner_message(db, team, body.text, body.channel, voice=body.voice)


@router.post("/teams/{team_id}/still-here")
async def team_still_here(team_id: str, user: User = Depends(account_user), db: AsyncSession = Depends(get_db)):
    """The owner's answer to "Are you still there?" on the team page: the team's idle clock starts again."""
    team = await team_api.own_team(db, user, team_id)
    return await team_api.still_here(db, team)


@router.put("/teams/{team_id}/away")
async def team_away(
    team_id: str, body: AwayIn, user: User = Depends(signed_in_owner), db: AsyncSession = Depends(get_db)
):
    """The owner leaves the computer (the team asks now and waits for nobody), or is back."""
    team = await team_api.own_team(db, user, team_id)
    return await team_api.set_away(db, team, body.away)


@router.put("/teams/{team_id}/subagents")
async def team_subagents(
    team_id: str, body: SubagentsIn, user: User = Depends(signed_in_owner), db: AsyncSession = Depends(get_db)
):
    """The owner's Subagents switch: each Claude Code member that starts from now may start up to 2 subagents."""
    team = await team_api.own_team(db, user, team_id)
    return await team_api.set_subagents(db, team, body.on)


@router.post("/teams/{team_id}/computers")
async def add_computers(
    team_id: str, body: AddIn, user: User = Depends(signed_in_owner), db: AsyncSession = Depends(get_db)
):
    """The owner's Add computers while the team works: the Lead's next proposal of at most `count` starts at once."""
    team = await team_api.own_team(db, user, team_id)
    return await team_api.add_computers(db, team, body.count, body.note)


@router.post("/teams/{team_id}/proposals/{proposal_id}/accept")
async def accept_proposal(
    team_id: str, proposal_id: str, body: AcceptIn | None = None, user: User = Depends(signed_in_owner),
    db: AsyncSession = Depends(get_db), hub=Depends(get_hub),
):
    team = await team_api.own_team(db, user, team_id)
    return await team_api.accept_proposal(db, hub, user.id, team.id, proposal_id, gpu=body.gpu if body else None)


@router.patch("/teams/{team_id}/members/{label}")
async def set_member(
    team_id: str, label: str, body: MemberIn, user: User = Depends(signed_in_owner), db: AsyncSession = Depends(get_db)
):
    team = await team_api.own_team(db, user, team_id)
    return await team_api.set_job(db, team, label, body.job)


@router.put("/teams/{team_id}/setup")
async def save_setup(
    team_id: str, body: SetupIn, user: User = Depends(signed_in_owner), db: AsyncSession = Depends(get_db),
    hub=Depends(get_hub),
):
    team = await team_api.own_team(db, user, team_id)
    return await team_autostart.save_setup(db, hub, team, body.layout, body.auto_start)


@router.post("/teams/{team_id}/agents")
async def report_agent(
    team_id: str, body: AgentIn, user: User = Depends(token_or_account_user), db: AsyncSession = Depends(get_db)
):
    team = await team_api.own_team(db, user, team_id)
    return await team_api.set_agent_state(
        db, team, body.label, body.state, body.detail, body.activity, model=body.model.model_dump() if body.model else None,
        helpers=[h.model_dump() for h in body.helpers] if body.helpers is not None else None,
    )


@router.get("/teams/{team_id}/files")
async def team_files(
    team_id: str, user: User = Depends(account_user), db: AsyncSession = Depends(get_db), hub=Depends(get_hub)
):
    team = await team_api.own_team(db, user, team_id)
    return await team_api.list_files(db, hub, team)


@router.get("/teams/{team_id}/files/download")
async def team_file_download(
    request: Request, team_id: str, label: str, path: str, user: User = Depends(account_user),
    db: AsyncSession = Depends(get_db), hub=Depends(get_hub),
):
    team = await team_api.own_team(db, user, team_id)
    return await team_api.download_file(request, db, hub, team, label, path)


@router.get("/teams/{team_id}/results")
async def team_results_list(
    team_id: str, user: User = Depends(account_user), db: AsyncSession = Depends(get_db), hub=Depends(get_hub)
):
    team = await team_api.own_team(db, user, team_id)
    return await team_results.results(db, hub, team, user.id)


@router.get("/teams/{team_id}/outputs")
async def team_outputs(team_id: str, label: str, user: User = Depends(account_user), db: AsyncSession = Depends(get_db)):
    team = await team_api.own_team(db, user, team_id)
    return await team_results.outputs(db, team, label)


@router.post("/teams/{team_id}/links")
async def team_link(team_id: str, body: LinkIn, user: User = Depends(account_user), db: AsyncSession = Depends(get_db)):
    team = await team_api.own_team(db, user, team_id)
    return await team_results.link(db, team, user.id, body.kind, body.label, body.path, body.rel, body.scope)


@router.get("/teams/{team_id}/zip/{scope:path}")
async def team_zip(team_id: str, scope: str, hidden: bool = False, user: User = Depends(file_user), db: AsyncSession = Depends(get_db)):
    team = await team_api.own_team(db, user, team_id)
    return await team_results.zip_response(db, team, scope, hidden)


@router.get("/teams/{team_id}/get/{label}/{path:path}")
async def team_get_file(
    request: Request, team_id: str, label: str, path: str, user: User = Depends(file_user),
    db: AsyncSession = Depends(get_db), hub=Depends(get_hub),
):
    team = await team_api.own_team(db, user, team_id)
    return await team_results.get_file(request, db, hub, team, label, path)


@router.get("/teams/{team_id}/copy/{label}/{path:path}")
async def team_copy_file(
    request: Request, team_id: str, label: str, path: str, user: User = Depends(file_user), db: AsyncSession = Depends(get_db)
):
    team = await team_api.own_team(db, user, team_id)
    return await team_results.copy_file(request, db, team, label, path)


@router.get("/teams/{team_id}/recording/{label}")
async def team_recording(
    request: Request, team_id: str, label: str, download: bool = False, user: User = Depends(file_user),
    db: AsyncSession = Depends(get_db),
):
    team = await team_api.own_team(db, user, team_id)
    return await team_results.recording(request, db, team, label, download)


@router.post("/teams/{team_id}/save-now")
async def team_save_now(
    team_id: str, user: User = Depends(signed_in_owner), db: AsyncSession = Depends(get_db), hub=Depends(get_hub)
):
    team = await team_api.own_team(db, user, team_id)
    return await team_api.save_now(db, hub, team)


@router.get("/teams/{team_id}/thumbs/{label}/{path:path}")
async def team_thumb(team_id: str, label: str, path: str, user: User = Depends(file_user), db: AsyncSession = Depends(get_db)):
    team = await team_api.own_team(db, user, team_id)
    return await team_results.thumb(db, team, label, path)


@router.post("/teams/{team_id}/stop")
async def stop_team(
    team_id: str, user: User = Depends(token_or_account_user), db: AsyncSession = Depends(get_db), hub=Depends(get_hub)
):
    team = await team_api.own_team(db, user, team_id)
    return await team_api.stop_team(db, hub, user.id, team.id)
