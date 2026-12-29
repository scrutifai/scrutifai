"""Abuse limits for free computers (core/abuse.py, ws-h): who may start one, what it may be, how many, how long, the
a full-hosts answer, and the abuse log."""

import asyncio
import logging
import uuid
from datetime import datetime, timedelta, timezone

import pytest
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from api import auth
from api.routes import mcp as mcp_mod
from api.routes import runs as runs_api
from worker.reaper import _run_minutes as run_minutes
from core.hostproto import StartRun
from core.settings import settings
from db.models import Host, Run, Team, User
from tests.api.test_mcp import _host, _run, _settings, _token, call, hub, rpc, text_of  # noqa: F401

ADMIN = {"X-Dev-User": "admin@example.com"}


@pytest.fixture(autouse=True)
def _abuse_settings(monkeypatch):
    monkeypatch.setattr(settings, "teams_enabled", True)


# -- who -------------------------------------------------------------------------------------------


# -- what ------------------------------------------------------------------------------------------


async def test_no_free_gpu_computer(client, db, hub, monkeypatch):
    monkeypatch.setattr(settings, "external_gpu", False)  # the hosted value
    _, headers = await _token(db)
    await _host(db)
    res = await call(client, headers, "start_computer", {"hardware": "gpu"})
    assert res["isError"] and "CPU computers" in text_of(res)
    assert hub.sent(StartRun) == []
    assert (await client.post("/v1/computers", json={"hardware": "gpu"}, headers=headers)).status_code == 400


async def test_a_gpu_computer_on_a_machine_with_no_gpu_is_refused_in_plain_words(client, db, hub, monkeypatch):
    monkeypatch.setattr(settings, "external_gpu", True)  # the open default
    _, headers = await _token(db)
    host = await _host(db)
    await db.execute(update(Host).where(Host.id == host.id).values(gpu_slots=0))
    await db.commit()
    res = await call(client, headers, "start_computer", {"hardware": "gpu"})
    assert res["isError"] and "GPU is not available right now" in text_of(res)
    assert hub.sent(StartRun) == []
    assert (await db.execute(select(Run))).scalars().all() == []
    assert (await db.execute(select(Team))).scalars().all() == []  # no empty team is left behind


async def test_a_gpu_computer_starts_on_a_machine_with_a_gpu(client, db, hub, monkeypatch):
    monkeypatch.setattr(settings, "external_gpu", True)
    _, headers = await _token(db)
    await _host(db)  # one GPU slot
    res = await call(client, headers, "start_computer", {"hardware": "gpu"})
    assert not res.get("isError"), text_of(res)
    [start] = hub.sent(StartRun)
    assert start.config["hardware"] == "gpu"


async def test_start_carries_the_caps(client, db, hub, monkeypatch):
    monkeypatch.setattr(settings, "external_cpus", 1.5)
    monkeypatch.setattr(settings, "external_memory", "2g")
    monkeypatch.setattr(settings, "external_pids", 512)
    _, headers = await _token(db)
    await _host(db)
    assert not (await call(client, headers, "start_computer")).get("isError")
    start = hub.sent(StartRun)[0]
    assert (start.cpus, start.memory, start.pids_limit) == (1.5, "2g", 512)


# -- how many --------------------------------------------------------------------------------------


# -- full hosts --------------------------------------------------------------------------------------


async def test_full_hosts_queue_says_so(client, db, hub):
    _, headers = await _token(db)  # no host at all: nothing free
    res = await call(client, headers, "start_computer")
    assert not res.get("isError") and "All computers are busy right now" in text_of(res)


async def test_full_hosts_refuse(client, db, hub, monkeypatch):
    monkeypatch.setattr(settings, "external_when_full", "refuse")
    user, headers = await _token(db)
    res = await call(client, headers, "start_computer")
    assert res["isError"] and "all computers are busy" in text_of(res)
    r = await client.post("/v1/computers", json={}, headers=headers)
    assert r.status_code == 503 and r.headers.get("retry-after")
    assert (await db.execute(select(Run).where(Run.user_id == user.id))).scalars().all() == []
    assert (await db.execute(select(Team).where(Team.user_id == user.id))).scalars().all() == []


# -- how long ----------------------------------------------------------------------------------------


def test_lifetime_of_a_free_computer(monkeypatch):
    monkeypatch.setattr(settings, "external_max_run_minutes", 90)
    assert run_minutes(Run(config={"harness": "external"}, max_minutes=None)) == 90
    assert run_minutes(Run(config={"harness": "external"}, max_minutes=30)) == 30


def test_idle_stop_is_off_unless_set():
    # The open edition's default; the hosted service turns it on (deploy/cloud/install.sh).
    assert settings.external_idle_stop is False and (settings.idle_warn_minutes, settings.idle_minutes) == (30, 60)


# -- kill switch -------------------------------------------------------------------------------------


# -- the abuse log -----------------------------------------------------------------------------------


# -- the member header (security review) ------------------------------------------------------------


async def test_made_up_member_headers_share_the_token_bucket(client, db, hub, monkeypatch):
    _, headers = await _token(db)
    monkeypatch.setattr(mcp_mod, "RATE_PER_MIN", 3)
    codes = []
    for _ in range(6):
        h = {**headers, "X-ScrutifAI-Member": str(uuid.uuid4())}
        codes.append((await client.post("/mcp", json=rpc("ping"), headers=h)).status_code)
    assert codes == [200, 200, 200, 429, 429, 429]
    assert len(mcp_mod._calls) == 1


def test_idle_rate_buckets_are_dropped(monkeypatch):
    monkeypatch.setattr(mcp_mod, "RATE_KEYS_MAX", 5)
    mcp_mod._calls.clear()
    for i in range(10):
        mcp_mod._rate_ok(f"k{i}", 0.0)
    assert mcp_mod._rate_ok("new", 120.0)
    assert len(mcp_mod._calls) <= 6


# -- the admin's per-user live limit -----------------------------------------------------------------


