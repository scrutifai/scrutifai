"""Runs `reap_once` every 30 s. In 1a it runs inside the API
process (lifespan task) because the hub lives there."""

import asyncio
import logging
from datetime import datetime, timezone

from worker.reaper import reap_once, stop_idle_teams

log = logging.getLogger("worker.main")

INTERVAL_SECONDS = 30


async def _teams(db, hub, now: datetime) -> None:
    """Team saving (api/team_continue.py, the open edition): before the reaper looks at single computers, a team whose
    computers are all gone is marked stopped. Then a team that has been stopped for longer than the keep days loses its
    kept files. Never raises."""
    try:
        from api import team_continue  # imports the API's modules

        done = await team_continue.sweep(db, hub, now)
        if done:
            log.info("teams: %s", done)
        ended = await team_continue.expire(db, hub, now)  # kept files end after SCRUTIFAI_KEEP_DAYS
        if ended:
            log.info("teams whose kept files ended: %s", ended)
    except Exception:  # noqa: BLE001
        log.exception("team sweep failed")
        await db.rollback()


async def _idle_teams(db, hub, now: datetime) -> None:
    """The idle stop (worker/reaper.py `stop_idle_teams`, both editions): a team in which nothing happened for
    SCRUTIFAI_IDLE_MINUTES is stopped as a whole. Never raises."""
    try:
        done = await stop_idle_teams(db, hub, now)
        if done:
            log.info("idle teams stopped: %s", done)
    except Exception:  # noqa: BLE001
        log.exception("idle team stop failed")
        await db.rollback()


async def reaper_loop(session_factory, hub, interval: float = INTERVAL_SECONDS) -> None:
    """Sweep forever with a fresh session per sweep. Survives exceptions, stops on cancellation."""
    while True:
        now = datetime.now(timezone.utc)
        try:
            async with session_factory() as db:
                await _teams(db, hub, now)
                await _idle_teams(db, hub, now)
                done = await reap_once(db, hub, now)
            if done:
                log.info("reaped %d run(s): %s", len(done), done)
        except asyncio.CancelledError:
            raise
        except Exception:  # noqa: BLE001
            log.exception("reaper sweep failed")
        await asyncio.sleep(interval)

