"""Reaper: max duration, idle, host lost and stuck runs, with a fake hub. The loop itself is not started."""

import asyncio
import uuid
from types import SimpleNamespace
from datetime import datetime, timedelta, timezone

import pytest
from sqlalchemy import func, select

from api.hosts import HostNotConnected
from core.hostproto import Reply, StopRun
from core.settings import settings
from db.models import Host, Job, Run, RunEvent
from worker.main import reaper_loop
from worker.reaper import reap_once

NOW = datetime(2026, 11, 3, 12, 0, tzinfo=timezone.utc)


@pytest.fixture(autouse=True)
def _lifetime(monkeypatch):
    # The hosted service's lifetime. The default is none (tests/core/test_open_limits.py).
    monkeypatch.setattr(settings, "external_max_run_minutes", 240)


class FakeHub:
    def __init__(self):
        self.commands = []
        self.fail = None

    async def command(self, host_name, msg):
        self.commands.append((host_name, msg))
        if self.fail is not None:
            raise self.fail
        return Reply(req_id=msg.req_id, ok=True)


async def make_run(db, status="running", online=True, last_seen=None, **kw):
    host = Host(name=f"h-{uuid.uuid4().hex[:6]}", token_hash="x", total_slots=2, online=online, last_seen=last_seen or NOW)
    db.add(host)
    await db.flush()
    defaults = dict(
        id=uuid.uuid4(),
        status=status,
        host_id=host.id,
        started_at=NOW - timedelta(minutes=5),
        last_activity_at=NOW - timedelta(minutes=1),
        status_changed_at=NOW - timedelta(minutes=1),
    )
    defaults.update(kw)
    run = Run(**defaults)
    db.add(run)
    await db.commit()
    return SimpleNamespace(id=run.id)  # the reaper's rollbacks expire ORM instances


async def reload(db, run):
    return (await db.execute(select(Run).where(Run.id == run.id).execution_options(populate_existing=True))).scalar_one()


async def status_events(db, run):
    rows = (await db.execute(select(RunEvent).where(RunEvent.run_id == run.id, RunEvent.kind == "status"))).scalars().all()
    return [e.payload for e in rows]


async def test_max_duration_stops(db):
    hub = FakeHub()
    old = await make_run(db, started_at=NOW - timedelta(minutes=settings.external_max_run_minutes + 1))
    ctl = await make_run(db, status="user_control", started_at=NOW - timedelta(minutes=settings.external_max_run_minutes + 1), agent_busy=True)
    fresh = await make_run(db, agent_busy=True)
    done = await reap_once(db, hub, NOW)
    assert sorted(done, key=str) == sorted([(old.id, "max_duration"), (ctl.id, "max_duration")], key=str)
    for r in (old, ctl):
        r = await reload(db, r)
        assert r.status == "finishing" and r.end_reason is None
    assert (await reload(db, fresh)).status == "running"
    assert {m.run_id for _, m in hub.commands} == {str(old.id), str(ctl.id)}
    assert all(isinstance(m, StopRun) and m.reason == "max_duration" for _, m in hub.commands)
    assert await status_events(db, old) == [{"status": "finishing", "reason": "max_duration"}]


async def test_idle_stops_only_when_agent_not_busy(db):
    hub = FakeHub()
    stale = NOW - timedelta(minutes=settings.idle_minutes + 1)
    idle = await make_run(db, last_activity_at=stale)
    busy = await make_run(db, last_activity_at=stale, agent_busy=True)
    done = await reap_once(db, hub, NOW)
    assert done == [(idle.id, "idle")]
    assert (await reload(db, idle)).status == "finishing"
    assert (await reload(db, busy)).status == "running"
    assert [m.reason for _, m in hub.commands] == ["idle"]


async def test_user_control_never_idle_stopped(db):
    hub = FakeHub()
    run = await make_run(db, status="user_control", last_activity_at=NOW - timedelta(minutes=60))
    assert await reap_once(db, hub, NOW) == []
    assert (await reload(db, run)).status == "user_control"
    assert hub.commands == []


async def test_host_lost_fails(db):
    hub = FakeHub()
    gone = await make_run(db, online=False, last_seen=NOW - timedelta(seconds=settings.host_lost_seconds + 1))
    blip = await make_run(db, online=False, last_seen=NOW - timedelta(seconds=10))
    # ws-l: a host that lost its internet for two minutes keeps its runs (it re-Hellos them when it is back)
    drop = await make_run(db, online=False, last_seen=NOW - timedelta(seconds=120))
    done = await reap_once(db, hub, NOW)
    assert done == [(gone.id, "host_lost")]
    r = await reload(db, gone)
    assert r.status == "failed" and r.end_reason == "host_lost" and r.ended_at is not None
    assert (await reload(db, blip)).status == "running"
    assert (await reload(db, drop)).status == "running"
    assert settings.host_lost_seconds == 300
    assert hub.commands == []
    assert await status_events(db, gone) == [{"status": "failed", "reason": "host_lost"}]


async def test_stuck_starting_fails(db):
    hub = FakeHub()
    stuck = await make_run(db, status="starting", status_changed_at=NOW - timedelta(minutes=11), started_at=None)
    fin = await make_run(db, status="finishing", status_changed_at=NOW - timedelta(minutes=11))
    ok = await make_run(db, status="starting", status_changed_at=NOW - timedelta(minutes=9), started_at=None)
    done = await reap_once(db, hub, NOW)
    assert sorted(done, key=str) == sorted([(stuck.id, "stuck"), (fin.id, "stuck")], key=str)
    for r in (stuck, fin):
        r = await reload(db, r)
        assert r.status == "failed" and r.end_reason == "stuck"
    assert (await reload(db, ok)).status == "starting"
    assert len(hub.commands) == 2 and all(m.reason == "stuck" for _, m in hub.commands)


async def test_failed_stop_command_leaves_finishing(db):
    hub = FakeHub()
    hub.fail = HostNotConnected("gone")
    run = await make_run(db, started_at=NOW - timedelta(minutes=settings.external_max_run_minutes + 1))
    assert await reap_once(db, hub, NOW) == [(run.id, "max_duration")]
    assert (await reload(db, run)).status == "finishing"


async def test_one_failure_does_not_stop_sweep(db):
    hub = FakeHub()
    bad = await make_run(db, status="running", started_at=NOW - timedelta(minutes=settings.external_max_run_minutes + 1))
    good = await make_run(db, started_at=NOW - timedelta(minutes=settings.external_max_run_minutes + 1))
    bad_id = bad.id
    orig = hub.command

    async def command(name, msg):
        if msg.run_id == str(bad_id):
            raise RuntimeError("boom")
        return await orig(name, msg)

    hub.command = command
    done = await reap_once(db, hub, NOW)
    assert {d[0] for d in done} == {bad.id, good.id}


async def test_loop_survives_errors_and_cancels():
    calls = []

    class Boom:
        async def __aenter__(self):
            calls.append(1)
            raise RuntimeError("db down")

        async def __aexit__(self, *a):
            return False

    task = asyncio.create_task(reaper_loop(lambda: Boom(), FakeHub(), interval=0.01))
    await asyncio.sleep(0.1)
    assert not task.done() and len(calls) >= 2
    task.cancel()
    try:
        await task
    except asyncio.CancelledError:
        pass
    assert task.cancelled()


LOCKED = {"locked": True}


async def test_unlocked_run_left_alone_at_61_seconds(db):
    hub = FakeHub()
    run = await make_run(db, last_activity_at=NOW - timedelta(seconds=61))
    assert await reap_once(db, hub, NOW) == []
    assert (await reload(db, run)).status == "running"


async def test_reaper_leaves_held_runs(db):
    hub = FakeHub()
    quiet = NOW - timedelta(minutes=30)
    long_ago = NOW - timedelta(minutes=settings.external_max_run_minutes + 1)
    held = await make_run(db, status="credit_hold", last_activity_at=quiet, status_changed_at=quiet, started_at=long_ago)
    saving = await make_run(db, status="saving", last_activity_at=quiet, status_changed_at=quiet, config=LOCKED)
    lost = await make_run(
        db, status="credit_hold", online=False, last_seen=NOW - timedelta(seconds=settings.host_lost_seconds + 1)
    )
    done = await reap_once(db, hub, NOW)
    assert done == [(lost.id, "host_lost")]
    assert (await reload(db, held)).status == "credit_hold"
    assert (await reload(db, saving)).status == "saving"
    assert (await reload(db, lost)).status == "failed"
    assert hub.commands == []


async def _external_run(db, **kw):
    return await make_run(db, config={"harness": "external"}, **kw)


async def test_a_quiet_computer_is_only_stopped_by_idle_or_max_duration(db, monkeypatch):
    monkeypatch.setattr(settings, "external_idle_stop", True)
    await _external_run(
        db,
        last_activity_at=NOW - timedelta(minutes=settings.idle_minutes - 1),
        agent_finished_at=NOW - timedelta(hours=1),
    )
    assert await reap_once(db, FakeHub(), NOW) == []
    assert await db.scalar(select(func.count()).select_from(Job)) == 0
