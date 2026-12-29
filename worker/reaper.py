"""Reaper: ends runs that hit the max duration, go idle, lose their host, or get stuck.

The idle stop takes a team as a whole (`stop_idle_teams`, owner 2026-12-28): a member of a team is never stopped alone
for being idle, so a computer that waits while a teammate works stays up. `_decide` still says "idle" for one run by
its own clock, which is the rule for a computer with no team.

All comparisons use the `now` argument (timezone-aware UTC), never the database clock.
Each run is handled in its own transaction: load FOR UPDATE, re-check, transition, record the event
(which commits and releases the lock), then send StopRun. A failure on one run never stops the sweep.
"""

import logging
import uuid
from datetime import datetime, timedelta

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from api.events import record_event
from core.extensions import emit_computer_ended
from core.sessions.lifecycle import LIVE, Status, transition
from core.sessions.stop import send_stop
from core.slots.harness.external import is_external
from core.settings import settings
from db.models import Host, Run, Team

log = logging.getLogger("worker.reaper")


def _run_minutes(run: Run) -> int:
    """How long the run may work, 0 for no limit: its own `max_minutes`, else `settings.external_max_run_minutes`
    (0 in the open edition; the hosted service sets a lifetime)."""
    return run.max_minutes or settings.external_max_run_minutes


STUCK_MINUTES = 10
_LIVE_VALUES = [s.value for s in LIVE]


def _decide(run: Run, host: Host | None, now: datetime) -> str | None:
    """The reason to end this run, or None. Order: host_lost, stuck, max_duration, idle.
    A run in `credit_hold` or `saving` ends only by host_lost here."""
    if host is not None and not host.online:
        if host.last_seen is None or host.last_seen < now - timedelta(seconds=settings.host_lost_seconds):
            return "host_lost"
    if run.status in (Status.credit_hold.value, Status.saving.value):
        return None
    if run.status in (Status.starting.value, Status.finishing.value):
        if run.status_changed_at < now - timedelta(minutes=STUCK_MINUTES):
            return "stuck"
        return None
    if run.status in (Status.running.value, Status.user_control.value):
        minutes = _run_minutes(run)
        if minutes and run.started_at is not None and run.started_at < now - timedelta(minutes=minutes):
            return "max_duration"
    if run.status == Status.running.value and not run.agent_busy:
        if not settings.external_idle_stop and is_external(run.config):
            return None  # the owner ends it (Stop job), or max_duration
        last = run.last_activity_at or run.started_at or run.status_changed_at
        if last < now - timedelta(minutes=settings.idle_minutes):
            return "idle"
    return None


async def _reap_run(db: AsyncSession, hub, run_id: uuid.UUID, now: datetime) -> tuple[uuid.UUID, str] | None:
    run = (
        await db.execute(select(Run).where(Run.id == run_id).with_for_update().execution_options(populate_existing=True))
    ).scalar_one_or_none()
    if run is None or run.status not in _LIVE_VALUES:
        await db.rollback()
        return None
    host = await db.get(Host, run.host_id, populate_existing=True) if run.host_id is not None else None
    action = _decide(run, host, now)
    if action == "idle" and run.team_id is not None:
        action = None  # its team is stopped as a whole (`stop_idle_teams`), never one member alone
    if action is None:
        await db.rollback()
        return None
    host_name = host.name if host is not None else None
    if action == "host_lost":
        first_end = run.ended_at is None
        transition(run, Status.failed, reason="host_lost")
        if first_end:
            await emit_computer_ended(db, run)  # before record_event: that commits, and the hook's rows go with it
        await record_event(db, run, "status", {"status": "failed", "reason": "host_lost"})
        return run_id, action
    if action == "stuck":
        first_end = run.ended_at is None
        transition(run, Status.failed, reason="stuck")
        if first_end:
            await emit_computer_ended(db, run)  # before record_event: that commits, and the hook's rows go with it
        await record_event(db, run, "status", {"status": "failed", "reason": "stuck"})
        await send_stop(hub, host_name, run_id, "stuck")
        return run_id, action
    transition(run, Status.finishing, reason=action)
    await record_event(db, run, "status", {"status": "finishing", "reason": action})
    await send_stop(hub, host_name, run_id, action)
    return run_id, action


async def reap_once(db: AsyncSession, hub, now: datetime) -> list[tuple[uuid.UUID, str]]:
    ids = (await db.execute(select(Run.id).where(Run.status.in_(_LIVE_VALUES)))).scalars().all()
    await db.rollback()
    done: list[tuple[uuid.UUID, str]] = []
    for run_id in ids:
        try:
            result = await _reap_run(db, hub, run_id, now)
        except Exception:  # noqa: BLE001
            log.exception("run %s: reaper failed", run_id)
            await db.rollback()
            continue
        if result is not None:
            done.append(result)
    return done


async def stop_idle_teams(db: AsyncSession, hub, now: datetime) -> list[uuid.UUID]:
    """Stop each team in which nothing happened for `settings.idle_minutes`, as a whole: the workers first, then the
    Lead (api.teams.stop_team), each computer with the reason "idle", and one line in the team's chat saying why. The
    team's clock is api.teams.idle_clock: the newest call on any of its running computers, and no clock at all while
    one of them is at work. Only with `settings.external_idle_stop` on. A failure on one team never stops the pass.
    Returns the teams it stopped."""
    if not settings.external_idle_stop:
        return []
    from api import team_continue  # imports the API's modules, and this one
    from api import teams as team_api

    rows = (
        await db.execute(
            select(Run).where(Run.team_id.is_not(None), Run.status.in_(_LIVE_VALUES)).execution_options(populate_existing=True)
        )
    ).scalars().all()
    by_team: dict[uuid.UUID, list[Run]] = {}
    for run in rows:
        by_team.setdefault(run.team_id, []).append(run)
    limit = now - timedelta(minutes=settings.idle_minutes)
    due = [tid for tid, runs in by_team.items() if (since := team_api.idle_clock(runs)) is not None and since < limit]
    await db.rollback()
    done: list[uuid.UUID] = []
    for team_id in due:
        try:
            team = await db.get(Team, team_id, populate_existing=True)
            if team is None or team.stopped_at is not None:
                await db.rollback()
                continue
            user_id = team.user_id
            await db.commit()
            await team_api.stop_team(db, hub, user_id, team_id, reason="idle")
            # The open edition keeps a stopped team's files for Start again (api/team_continue.py), and says so.
            line = team_continue.IDLE_LINE if team_api.open_edition() else team_api.IDLE_LINE
            team_api.add_system_line(db, team_id, line.format(n=settings.idle_minutes))
            await db.commit()
            done.append(team_id)
        except Exception:  # noqa: BLE001
            log.exception("team %s: idle stop failed", team_id)
            await db.rollback()
    return done
