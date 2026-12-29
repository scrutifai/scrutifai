import asyncio
import contextlib

from fastapi import FastAPI

from api import hosts, local_auth
from api.routes import files, me, runs
from core.extensions import ext, load_addon
from core.settings import settings
from db.session import SessionLocal
from worker.main import reaper_loop

from api.routes import api_tokens, local, local_signin, mcp, teams
from api.routes import community_packs as community_packs_routes
from api.routes import github as github_routes
from api.routes import team_continue as team_continue_routes
from api.routes import oauth as oauth_routes
from api.routes import v1


@contextlib.asynccontextmanager
async def lifespan(app: FastAPI):
    async with SessionLocal() as db:
        await hosts.mark_all_offline(db)
        if ext.loaded is None:
            await local_auth.end_what_an_old_secret_made(db)  # the open edition: a changed local token ends every API token
    tasks = []
    if settings.reaper_enabled:
        tasks.append(asyncio.create_task(reaper_loop(SessionLocal, hosts.hub)))
    if settings.queue_enabled:
        tasks.append(asyncio.create_task(runs.queue_loop(SessionLocal, hosts.hub)))
    try:
        yield
    finally:
        for task in tasks:
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await task


load_addon(settings.addon)
if ext.loaded is None:
    local_auth.check_start()  # the open edition: a local token that is too short stops the start

app = FastAPI(title="ScrutifAI platform", lifespan=lifespan)
# Open edition only: the server answers under the PC's own names and the install's own addresses, nothing else.
app.add_middleware(local_auth.LocalHostsOnly)
app.include_router(hosts.router)
app.include_router(api_tokens.router)
app.include_router(mcp.router)
app.include_router(oauth_routes.router)
app.include_router(teams.router)
app.include_router(team_continue_routes.router)
app.include_router(github_routes.router)
app.include_router(v1.router)
app.include_router(runs.router)
app.include_router(files.router)
app.include_router(me.router)
app.include_router(community_packs_routes.router)
app.include_router(local_signin.router)
app.include_router(local.router)
for _router in ext.routers:
    app.include_router(_router)


@app.get("/health")
async def health() -> dict:
    return {"ok": True}
