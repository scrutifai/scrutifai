"""Team saving (api/team_continue.py, api/routes/team_continue.py): in the open edition a stopped team starts again with
the same members, run ids, tree and chat, on the files its host kept. The three ways a team stops: the owner's Stop, an
unclean end (its computers gone), and the idle stop. The host hub is the fake of tests/api/test_mcp.py, taught to answer
KeptFiles."""

import json
import uuid
from datetime import datetime, timedelta, timezone

import pytest
from sqlalchemy import select, update

from api import team_continue as tc
from api.main import app
from api.routes.runs import get_hub
from core.hostproto import KeptFiles, Reply, StartRun, StopRun
from core.extensions import ext
from core.settings import settings
from core.storage import get_storage, video_key
from db.models import Host, Run, RunEvent, RunFile, Team, TeamMessage
from tests.api.test_mcp import FakeHub, _settings, _token  # noqa: F401  (fixtures)

OWNER = "a@example.com"
H = {"X-Dev-User": OWNER}


class KeptHub(FakeHub):
    """Answers KeptFiles from `volumes` ({team id: {"shared", "shared_bytes", "homes"}}), and can refuse a StartRun."""

    def __init__(self):
        super().__init__()
        self.volumes: dict = {}
        self.kept_error: str | None = None
        self.refuse_start: set[str] = set()  # run ids whose StartRun the host refuses
        self.refuse_every_start = False
        self.start_error = "no room"  # what the host says when it refuses a StartRun
        self.up = True

    def connected(self, name):
        return self.up

    async def command(self, host_name, msg, timeout=None):
        if isinstance(msg, KeptFiles):
            self.commands.append(msg)
            if self.kept_error:
                return Reply(req_id=msg.req_id, ok=False, error=self.kept_error)
            if msg.action == "remove":
                gone = self.volumes.pop(msg.team_id, None)
                return Reply(req_id=msg.req_id, ok=True, data={"removed": ["x"] if gone else []})
            teams = {k: v for k, v in self.volumes.items() if msg.team_id in (None, k)}
            return Reply(req_id=msg.req_id, ok=True, data={"teams": teams})
        if isinstance(msg, StartRun) and (self.refuse_every_start or msg.run_id in self.refuse_start):
            self.commands.append(msg)
            return Reply(req_id=msg.req_id, ok=False, error=self.start_error)
        return await super().command(host_name, msg, timeout)

    def keep(self, team: dict, *, without: tuple[str, ...] = (), size: int = 1000) -> None:
        homes = {m["run_id"]: size for m in team["members"] if m["label"] not in without}
        self.volumes[team["id"]] = {"shared": True, "shared_bytes": 24, "homes": homes}


@pytest.fixture
def hub():
    fake = KeptHub()
    app.dependency_overrides[get_hub] = lambda: fake
    yield fake
    app.dependency_overrides.pop(get_hub, None)


@pytest.fixture(autouse=True)
def _open_edition(monkeypatch):
    monkeypatch.setattr(settings, "teams_enabled", True)
    monkeypatch.setattr(ext, "loaded", None)  # the one gate: api.teams.open_edition
    monkeypatch.setattr(settings, "max_cpu_runs", 0)
    monkeypatch.setattr(settings, "keep_days", 14)


async def _host(db, slots=8):
    host = (await db.execute(select(Host).where(Host.name == "h1"))).scalar_one_or_none()
    if host is None:
        host = Host(name="h1", token_hash="x", total_slots=slots, gpu_slots=0, online=True)
        db.add(host)
    host.total_slots = slots
    await db.commit()


async def _team(client, db, workers=2):
    await _host(db)
    r = await client.post("/teams", json={"name": "Grants", "workers": workers, "task": "Find grants"}, headers=H)
    assert r.status_code == 201, r.text
    team = r.json()
    await db.execute(update(Run).where(Run.team_id == uuid.UUID(team["id"])).values(
        status="running", started_at=datetime.now(timezone.utc)))
    await db.commit()
    return team


async def _end(db, team, status="rating_pending", reason="user", stopped=True):
    """What a finished stop leaves: every computer ended, and (after the owner's Stop) the team marked stopped."""
    now = datetime.now(timezone.utc)
    await db.execute(update(Run).where(Run.team_id == uuid.UUID(team["id"])).values(
        status=status, ended_at=now, end_reason=reason))
    if stopped:
        await db.execute(update(Team).where(Team.id == uuid.UUID(team["id"])).values(stopped_at=now))
    await db.commit()


async def _again(client, team):
    return await client.post(f"/teams/{team['id']}/start-again", headers=H)


def _code(r) -> str:
    return r.json()["detail"]["code"]


# -- files are kept from the first start ---------------------------------------------------------------------------


async def test_every_member_of_a_new_team_starts_with_a_kept_home(client, db, hub):
    await _team(client, db)
    assert [s.keep_home for s in hub.sent(StartRun)] == [True, True, True]


async def test_with_an_add_on_nothing_is_kept_and_the_routes_are_not_there(client, db, hub, monkeypatch):
    team = await _team(client, db)
    monkeypatch.setattr(ext, "loaded", "hosted")
    hub.commands.clear()
    other = await client.post("/teams", json={"name": "Two", "workers": 0}, headers=H)
    assert other.status_code == 201
    assert [s.keep_home for s in hub.sent(StartRun)] == [False]
    assert (await _again(client, team)).status_code == 404
    assert (await client.get(f"/teams/{team['id']}/kept", headers=H)).status_code == 404
    assert (await client.get("/kept-teams", headers=H)).status_code == 404
    assert (await client.delete(f"/teams/{team['id']}", headers=H)).status_code == 404


# -- start again ------------------------------------------------------------------------------------------------


async def test_a_stopped_team_starts_again_with_the_same_members_tree_and_chat(client, db, hub):
    team = await _team(client, db)
    tid = uuid.UUID(team["id"])
    db.add(TeamMessage(team_id=tid, sender="Lead", to_label=None, text="Plan: W1 AARP", files=[], mentions=["W1"]))
    await db.commit()
    assert (await client.post(f"/teams/{team['id']}/messages", json={"text": "go on"}, headers=H)).status_code == 200
    await _end(db, team)
    hub.keep(team)
    hub.commands.clear()

    r = await _again(client, team)
    assert r.status_code == 200, r.text
    out = r.json()
    assert [(m["label"], m["run_id"], m["status"]) for m in out["members"]] == [
        (m["label"], m["run_id"], "starting") for m in team["members"]
    ]
    starts = hub.sent(StartRun)
    assert [s.run_id for s in starts] == [m["run_id"] for m in team["members"]]  # the Lead first, the same run ids
    assert all(s.keep_home and s.team_id == team["id"] for s in starts)
    assert [s.team_lead for s in starts] == [True, False, False]

    feed = (await client.get(f"/teams/{team['id']}", headers=H)).json()
    assert feed["stopped_at"] is None
    assert [(m["label"], m["role"], m["run_id"]) for m in feed["members"]] == [
        (m["label"], m["role"], m["run_id"]) for m in team["members"]
    ]
    texts = [m["text"] for m in feed["messages"]]
    assert texts[:3] == ["Task: Find grants", "Plan: W1 AARP", "go on"]  # everything from before
    assert texts[-1] == tc.STARTED_LINE and feed["messages"][-1]["system"] is True
    for m in team["members"]:
        notes = (await db.execute(select(RunEvent).where(
            RunEvent.run_id == uuid.UUID(m["run_id"]), RunEvent.kind == "user_message"))).scalars().all()
        assert notes[-1].payload == {"text": tc.AGENT_NOTE, "system": True}, m["label"]


async def test_a_started_again_computer_is_a_fresh_start_of_the_same_run(client, db, hub):
    team = await _team(client, db, workers=0)
    await db.execute(update(Run).where(Run.team_id == uuid.UUID(team["id"])).values(
        team_agent_state="started", agent_busy=True, error="x"))
    await _end(db, team, status="failed", reason="host_lost")
    hub.keep(team)
    assert (await _again(client, team)).status_code == 200
    run = (await db.execute(select(Run).where(Run.team_id == uuid.UUID(team["id"])).execution_options(
        populate_existing=True))).scalar_one()
    assert (run.status, run.ended_at, run.end_reason, run.error) == ("starting", None, None, None)
    assert (run.team_agent_state, run.agent_busy) == (None, False)
    assert run.last_activity_at is not None  # the idle clock starts again


async def test_a_running_team_is_not_started_again(client, db, hub):
    team = await _team(client, db)
    hub.keep(team)
    r = await _again(client, team)
    assert r.status_code == 409 and _code(r) == "running"


async def test_a_team_that_is_still_saving_waits(client, db, hub):
    team = await _team(client, db)
    await _end(db, team)
    lead = uuid.UUID(team["members"][0]["run_id"])
    await db.execute(update(Run).where(Run.id == lead).values(status="finishing", ended_at=None))
    await db.commit()
    hub.keep(team)
    r = await _again(client, team)
    assert r.status_code == 409 and _code(r) == "saving"
    assert hub.sent(StartRun)[3:] == []


async def test_a_team_from_before_team_saving_has_no_kept_files(client, db, hub):
    team = await _team(client, db)
    await _end(db, team)
    r = await _again(client, team)
    assert r.status_code == 409 and _code(r) == "not_kept"
    assert "before" in r.json()["detail"]["message"]


async def test_missing_files_are_named(client, db, hub):
    team = await _team(client, db)
    await _end(db, team)
    hub.keep(team, without=("W2",))
    r = await _again(client, team)
    assert r.status_code == 409 and _code(r) == "files_missing"
    assert r.json()["detail"]["labels"] == ["W2"] and "W2" in r.json()["detail"]["message"]


async def test_not_enough_free_computers_starts_none(client, db, hub):
    team = await _team(client, db)
    await _end(db, team)
    hub.keep(team)
    await _host(db, slots=2)
    hub.commands.clear()
    r = await _again(client, team)
    assert r.status_code == 409 and _code(r) == "no_room"
    d = r.json()["detail"]
    assert (d["needed"], d["free"]) == (3, 2)
    assert "3" in d["message"] and "2" in d["message"]
    assert hub.sent(StartRun) == []  # never half a team


async def test_a_team_bigger_than_this_pc_runs_at_once_says_so_in_the_team_codes_words(client, db, hub, monkeypatch):
    from api import teams as team_api

    team = await _team(client, db)
    await _end(db, team)
    hub.keep(team)
    monkeypatch.setattr(settings, "max_cpu_runs", 2)  # the owner lowered the computers at once since
    hub.commands.clear()
    r = await _again(client, team)
    assert r.status_code == 409 and _code(r) == "pc_full"
    d = r.json()["detail"]
    assert (d["needed"], d["pc"]) == (3, 2)
    why = team_api.pc_full(0, 3)
    assert d["message"] == why[0].upper() + why[1:] + "."
    assert hub.sent(StartRun) == []
    got = (await client.get(f"/teams/{team['id']}/kept", headers=H)).json()
    assert (got["kept"], got["can_start"], got["why"], got["pc"]) == (True, False, "pc_full", 2)


async def test_a_team_with_group_leads_starts_again_whole_each_lead_before_its_members(client, db, hub):
    """The experimental third level (api/teams.py): the tree is walked by `lead_of`, so a group Lead (L1·G1) and its
    workers (L1·G1·W1) come back too, every Lead before the members under it. Database rows are enough."""
    from api import teams as team_api

    team = await _team(client, db, workers=1)
    tid = uuid.UUID(team["id"])
    lead = await db.get(Run, uuid.UUID(team["members"][0]["run_id"]))
    now = datetime.now(timezone.utc)
    extra = ["L1·G1·W2", "L1·G1", "L1·W1", "L1·G1·W1", "L1", "L2", "L1·G2", "L2·G1·W1", "L2·G1"]  # made out of order
    for label in extra:
        role = "worker" if team_api.lead_level(label) is None else team_api.SUBLEAD
        db.add(Run(user_id=lead.user_id, task_text=lead.task_text, status="running", config=dict(lead.config or {}),
                   host_id=lead.host_id, started_at=now, team_id=tid, team_role=role, team_label=label))
    await db.commit()
    feed = (await client.get(f"/teams/{team['id']}", headers=H)).json()
    assert len(feed["members"]) == 11
    await _host(db, slots=12)
    await _end(db, {"id": team["id"]})
    hub.keep({"id": team["id"], "members": feed["members"]})
    hub.commands.clear()

    r = await _again(client, team)
    assert r.status_code == 200, r.text
    by_id = {m["run_id"]: m["label"] for m in feed["members"]}
    order = [by_id[s.run_id] for s in hub.sent(StartRun)]
    assert order == ["Lead", "W1", "L1", "L2", "L1·W1", "L1·G1", "L1·G2", "L2·G1", "L1·G1·W1", "L1·G1·W2", "L2·G1·W1"]
    for i, label in enumerate(order):  # each member after the Lead it answers to, whatever the depth
        above = team_api.lead_of(label)
        assert above is None or order.index(above) < i, label
    assert [tc.level(x) for x in ("Lead", "W1", "L1", "L1·W1", "L1·G1", "L1·G1·W1", "nobody")] == [0, 1, 1, 2, 2, 3, tc.BELOW]
    assert [s.team_lead for s in hub.sent(StartRun)] == [True] + [False] * 10
    after = (await client.get(f"/teams/{team['id']}", headers=H)).json()
    assert after["stopped_at"] is None
    assert [(m["label"], m["role"], m["run_id"]) for m in after["members"]] == [
        (m["label"], m["role"], m["run_id"]) for m in feed["members"]
    ]
    assert {m["status"] for m in after["members"]} == {"starting"}


async def test_other_computers_count_against_the_room(client, db, hub):
    team = await _team(client, db)
    await _end(db, team)
    hub.keep(team)
    await _team(client, db, workers=1)  # two more computers, running
    await _host(db, slots=4)
    r = await _again(client, team)
    assert r.status_code == 409 and (r.json()["detail"]["needed"], r.json()["detail"]["free"]) == (3, 2)


async def test_the_host_not_answering_is_said_plainly(client, db, hub):
    team = await _team(client, db)
    await _end(db, team)
    hub.keep(team)
    hub.up = False
    r = await _again(client, team)
    assert r.status_code == 503 and _code(r) == "host_away"
    assert "Docker" in r.json()["detail"]["message"]


async def test_a_computer_that_cannot_start_stops_the_others_and_the_team_stays_stopped(client, db, hub):
    team = await _team(client, db)
    await _end(db, team)
    hub.keep(team)
    hub.refuse_start = {team["members"][1]["run_id"]}  # W1
    hub.commands.clear()
    r = await _again(client, team)
    assert r.status_code == 503 and _code(r) == "start_failed"
    assert "W1" in r.json()["detail"]["message"]
    assert [s.run_id for s in hub.sent(StopRun)] == [team["members"][0]["run_id"]]  # the Lead, which had started
    feed = (await client.get(f"/teams/{team['id']}", headers=H)).json()
    assert feed["stopped_at"] is not None
    assert all(m["status"] in ("failed", "rating_pending") for m in feed["members"])


async def test_another_user_cannot_start_it(client, db, hub):
    team = await _team(client, db)
    await _end(db, team)
    hub.keep(team)
    r = await client.post(f"/teams/{team['id']}/start-again", headers={"X-Dev-User": "b@example.com"})
    assert r.status_code == 404


async def test_a_token_may_start_it_like_it_may_stop_it(client, db, hub):
    team = await _team(client, db)
    await _end(db, team)
    hub.keep(team)
    _user, headers = await _token(db, OWNER)
    assert (await client.post(f"/teams/{team['id']}/start-again", headers=headers)).status_code == 200


async def test_the_last_recording_is_kept_when_a_computer_starts_again(client, db, hub):
    team = await _team(client, db, workers=0)
    rid = team["members"][0]["run_id"]

    async def body():
        yield b"OLDVIDEO"

    await get_storage().put(video_key(rid), body())
    db.add(RunFile(run_id=uuid.UUID(rid), kind="video", path="video.mp4", size_bytes=8))
    await db.commit()
    await _end(db, team)
    hub.keep(team)
    assert (await _again(client, team)).status_code == 200
    got = (await client.get(f"/teams/{team['id']}/recordings", headers=H)).json()
    assert [(x["label"], x["n"], x["size"]) for x in got["recordings"]] == [("Lead", 1, 8)]
    r = await client.get(got["recordings"][0]["url"])
    assert r.status_code == 200 and r.content == b"OLDVIDEO"
    assert r.headers["content-type"] == "video/mp4" and r.headers["accept-ranges"] == "bytes"
    # The page's player seeks with Range requests, and the same link with download=1 saves it as a named file.
    part = await client.get(got["recordings"][0]["url"], headers={"Range": "bytes=3-5"})
    assert part.status_code == 206 and part.content == b"VID" and part.headers["content-range"] == "bytes 3-5/8"
    saved = await client.get(got["recordings"][0]["url"] + "&download=1")
    assert saved.headers["content-disposition"].startswith('attachment; filename="Grants - Lead - screen recording 1.mp4"')
    # The team page's own recording of the member (GET /teams/{id}, api/teams.py `feed`) is the last stop's only: a
    # running computer shows its screen, and the kept one is not counted as its last.
    feed = (await client.get(f"/teams/{team['id']}", headers=H)).json()
    assert feed["members"][0]["recording"] is None

    # A stop that leaves no new recording (the PC crashed): the one already kept is not kept a second time.
    await _end(db, team, status="failed", reason="computer_lost")
    assert (await _again(client, team)).status_code == 200
    got = (await client.get(f"/teams/{team['id']}/recordings", headers=H)).json()
    assert [(x["label"], x["n"]) for x in got["recordings"]] == [("Lead", 1)]
    # After that unclean stop the member has no last recording, and the earlier one is still listed.
    await _end(db, team, status="failed", reason="computer_lost")
    feed = (await client.get(f"/teams/{team['id']}", headers=H)).json()
    assert feed["members"][0]["recording"] is None
    got = (await client.get(f"/teams/{team['id']}/recordings", headers=H)).json()
    assert [(x["label"], x["n"]) for x in got["recordings"]] == [("Lead", 1)]
    assert (await _again(client, team)).status_code == 200
    # The next clean stop saves a new recording: it is kept as the second, in order.
    async def newer():
        yield b"NEWERVIDEO"

    await get_storage().put(video_key(rid), newer())
    db.add(RunFile(run_id=uuid.UUID(rid), kind="video", path="video.mp4", size_bytes=10))
    await db.commit()
    await _end(db, team)
    assert (await _again(client, team)).status_code == 200
    got = (await client.get(f"/teams/{team['id']}/recordings", headers=H)).json()
    assert [(x["label"], x["n"], x["size"]) for x in got["recordings"]] == [("Lead", 1, 8), ("Lead", 2, 10)]


# -- the three stops ------------------------------------------------------------------------------------------------


async def test_a_team_whose_computers_are_gone_shows_as_stopped(client, db, hub):
    team = await _team(client, db)
    await _end(db, team, status="failed", reason="host_lost", stopped=False)  # the PC crashed: no clean stop
    feed = (await client.get(f"/teams/{team['id']}", headers=H)).json()
    assert feed["stopped_at"] is not None
    assert feed["messages"][-1]["text"] == tc.LOST_LINE and feed["messages"][-1]["system"] is True
    hub.keep(team)
    assert (await _again(client, team)).status_code == 200


async def test_the_sweep_marks_it_stopped_too_and_says_so_once(client, db, hub):
    team = await _team(client, db)
    await _end(db, team, status="failed", reason="computer_lost", stopped=False)
    now = datetime.now(timezone.utc)
    assert await tc.sweep(db, hub, now) == [(uuid.UUID(team["id"]), "lost")]
    assert await tc.sweep(db, hub, now) == []
    row = await db.get(Team, uuid.UUID(team["id"]), populate_existing=True)
    assert row.stopped_at is not None
    lines = (await db.execute(select(TeamMessage.text).where(TeamMessage.team_id == row.id))).scalars().all()
    assert lines.count(tc.LOST_LINE) == 1


async def test_a_team_with_a_computer_still_running_is_left_alone(client, db, hub):
    team = await _team(client, db)
    w1 = uuid.UUID(team["members"][1]["run_id"])
    await db.execute(update(Run).where(Run.id == w1).values(status="failed", ended_at=datetime.now(timezone.utc)))
    await db.commit()
    assert await tc.sweep(db, hub, datetime.now(timezone.utc)) == []
    assert (await client.get(f"/teams/{team['id']}", headers=H)).json()["stopped_at"] is None


async def test_an_idle_team_is_stopped_whole_and_can_start_again(client, db, hub, monkeypatch):
    from worker.reaper import stop_idle_teams

    monkeypatch.setattr(settings, "external_idle_stop", True)
    monkeypatch.setattr(settings, "idle_minutes", 15)
    team = await _team(client, db)
    now = datetime.now(timezone.utc)
    await db.execute(update(Run).where(Run.team_id == uuid.UUID(team["id"])).values(
        last_activity_at=now - timedelta(minutes=20), agent_busy=False))
    await db.commit()
    hub.commands.clear()
    assert await tc.sweep(db, hub, now) == []  # the sweep only marks lost teams: the reaper stops idle ones
    assert await stop_idle_teams(db, hub, now) == [uuid.UUID(team["id"])]
    ids = [m["run_id"] for m in team["members"]]
    assert [s.run_id for s in hub.sent(StopRun)] == [ids[1], ids[2], ids[0]]  # the workers first, then the Lead
    feed = (await client.get(f"/teams/{team['id']}", headers=H)).json()
    assert feed["stopped_at"] is not None
    assert feed["messages"][-1]["text"] == tc.IDLE_LINE.format(n=15)
    await _end(db, team, reason="user")
    hub.keep(team)
    assert (await _again(client, team)).status_code == 200


async def test_a_team_whose_lead_is_at_work_is_not_idle(client, db, hub, monkeypatch):
    monkeypatch.setattr(settings, "external_idle_stop", True)
    team = await _team(client, db)
    now = datetime.now(timezone.utc)
    await db.execute(update(Run).where(Run.team_id == uuid.UUID(team["id"])).values(
        last_activity_at=now - timedelta(minutes=20)))
    await db.execute(update(Run).where(Run.id == uuid.UUID(team["members"][0]["run_id"])).values(last_activity_at=now))
    await db.commit()
    assert await tc.sweep(db, hub, now) == []


async def test_without_the_idle_setting_no_team_is_stopped_for_being_idle(client, db, hub):
    team = await _team(client, db)
    now = datetime.now(timezone.utc)
    await db.execute(update(Run).where(Run.team_id == uuid.UUID(team["id"])).values(
        last_activity_at=now - timedelta(days=2)))
    await db.commit()
    assert await tc.sweep(db, hub, now) == []


# -- what a stopped team holds, and deleting it ------------------------------------------------------------------------


async def test_kept_says_how_much_disk_a_stopped_team_holds(client, db, hub):
    team = await _team(client, db)
    await _end(db, team)
    hub.keep(team, size=1000)
    got = (await client.get(f"/teams/{team['id']}/kept", headers=H)).json()
    until = got.pop("kept_until")
    assert got == {"kept": True, "bytes": 3024, "can_start": True, "why": None, "message": None, "needed": 3, "free": 8,
                   "pc": None, "days_left": 14, "kept_days": None}
    assert datetime.fromisoformat(until) - datetime.now(timezone.utc) < timedelta(days=14)
    got = (await client.get("/kept-teams", headers=H)).json()
    assert got == {"teams": {team["id"]: {"kept": True, "bytes": 3024, "can_start": True, "why": None, "days_left": 14,
                                          "kept_days": None}}}


async def test_kept_says_why_a_team_cannot_start(client, db, hub):
    team = await _team(client, db)
    await _end(db, team)
    got = (await client.get(f"/teams/{team['id']}/kept", headers=H)).json()
    assert (got["kept"], got["can_start"], got["why"], got["bytes"]) == (False, False, "not_kept", None)
    assert (await client.get("/kept-teams", headers=H)).json()["teams"][team["id"]]["why"] == "not_kept"


async def test_deleting_a_team_removes_its_kept_files_and_the_team(client, db, hub):
    team = await _team(client, db)
    rid = team["members"][0]["run_id"]

    async def body():
        yield b"x"

    await get_storage().put(video_key(rid), body())
    db.add(RunFile(run_id=uuid.UUID(rid), kind="video", path="video.mp4", size_bytes=1))
    await db.commit()
    await client.post(f"/teams/{team['id']}/messages", json={"text": "hello"}, headers=H)
    await _end(db, team)
    hub.keep(team)
    hub.commands.clear()
    r = await client.delete(f"/teams/{team['id']}", headers=H)
    assert r.status_code == 200, r.text
    assert [(m.action, m.team_id) for m in hub.sent(KeptFiles)] == [("remove", team["id"])]
    assert hub.volumes == {}
    assert (await client.get(f"/teams/{team['id']}", headers=H)).status_code == 404
    assert (await db.execute(select(Run).where(Run.team_id == uuid.UUID(team["id"])))).scalars().all() == []
    assert await get_storage().list(f"runs/{rid}/") == []
    assert (await client.get("/teams", headers=H)).json() == []


async def test_a_running_team_is_not_deleted(client, db, hub):
    team = await _team(client, db)
    r = await client.delete(f"/teams/{team['id']}", headers=H)
    assert r.status_code == 409 and _code(r) == "running"


async def test_a_team_is_not_deleted_while_its_files_cannot_be_removed(client, db, hub):
    team = await _team(client, db)
    await _end(db, team)
    hub.keep(team)
    hub.up = False
    r = await client.delete(f"/teams/{team['id']}", headers=H)
    assert r.status_code == 503 and _code(r) == "host_away"
    assert (await client.get(f"/teams/{team['id']}", headers=H)).status_code == 200


async def test_only_the_signed_in_owner_deletes_a_team(client, db, hub):
    team = await _team(client, db)
    await _end(db, team)
    _user, headers = await _token(db, OWNER)
    assert (await client.delete(f"/teams/{team['id']}", headers=headers)).status_code == 401
    assert (await client.delete(f"/teams/{team['id']}", headers={"X-Dev-User": "b@example.com"})).status_code == 404


# -- the agent connection (MCP) ----------------------------------------------------------------------------------------


async def test_an_agent_can_start_its_owners_stopped_team_again(client, db, hub):
    from tests.api.test_mcp import call, rpc, text_of

    team = await _team(client, db)
    await _end(db, team)
    hub.keep(team)
    _user, headers = await _token(db, OWNER)
    names = {t["name"] for t in (await client.post("/mcp", json=rpc("tools/list"), headers=headers)).json()["result"]["tools"]}
    assert "start_team_again" in names
    res = await call(client, headers, "start_team_again", {"team_id": team["id"]})
    assert not res.get("isError"), res
    out = json.loads(text_of(res))
    assert out["team_id"] == team["id"] and out["watch_url"].endswith(f"/teams/{team['id']}")
    assert [(m["label"], m["run_id"]) for m in out["members"]] == [(m["label"], m["run_id"]) for m in team["members"]]
    assert "not kept" in out["note"]
    assert (await client.get(f"/teams/{team['id']}", headers=H)).json()["stopped_at"] is None

    # A refusal is said in plain words, and a team member's own agent cannot ask.
    res = await call(client, headers, "start_team_again", {"team_id": team["id"]})
    assert res["isError"] and tc.MESSAGES["running"] in text_of(res)
    member = {**headers, "X-ScrutifAI-Member": team["members"][1]["run_id"]}
    assert (await call(client, member, "start_team_again", {"team_id": team["id"]}))["isError"]


async def test_the_hosted_agent_connection_has_no_start_again(client, db, hub, monkeypatch):
    from tests.api.test_mcp import call, rpc

    team = await _team(client, db)
    await _end(db, team)
    monkeypatch.setattr(ext, "loaded", "hosted")
    _user, headers = await _token(db, OWNER)
    names = {t["name"] for t in (await client.post("/mcp", json=rpc("tools/list"), headers=headers)).json()["result"]["tools"]}
    assert "start_team_again" not in names
    assert (await call(client, headers, "start_team_again", {"team_id": team["id"]}))["isError"]
    assert not hub.sent(StartRun)[3:]  # nothing was started again


# -- round 2: kept files do not pile up ------------------------------------------------------------------------------


async def _stopped_for(db, team, **ago) -> None:
    """Change when the team stopped: the clock of the kept files is the team's last stop."""
    await db.execute(update(Team).where(Team.id == uuid.UUID(team["id"])).values(
        stopped_at=datetime.now(timezone.utc) - timedelta(**ago)))
    await db.commit()


def _removes(hub) -> list[str]:
    return [m.team_id for m in hub.sent(KeptFiles) if m.action == "remove"]


async def test_kept_files_end_by_themselves_after_the_keep_days(client, db, hub):
    team = await _team(client, db)
    tid = uuid.UUID(team["id"])
    await _end(db, team)
    hub.keep(team)
    now = datetime.now(timezone.utc)
    await _stopped_for(db, team, days=13, hours=1)  # the last day
    hub.commands.clear()
    assert await tc.expire(db, hub, now) == [] and _removes(hub) == []
    got = (await client.get(f"/teams/{team['id']}/kept", headers=H)).json()
    assert (got["kept"], got["can_start"], got["days_left"], got["kept_days"]) == (True, True, 1, None)
    assert (await client.get("/kept-teams", headers=H)).json()["teams"][team["id"]]["days_left"] == 1

    await _stopped_for(db, team, days=14, minutes=1)
    hub.commands.clear()
    assert await tc.expire(db, hub, now) == [tid]
    assert _removes(hub) == [team["id"]] and team["id"] not in hub.volumes
    # Only the kept volumes went: the team, its members and its chat are there, with one line saying what happened.
    feed = (await client.get(f"/teams/{team['id']}", headers=H)).json()
    assert len(feed["members"]) == 3
    assert feed["messages"][0]["text"] == "Task: Find grants"
    assert feed["messages"][-1]["text"] == tc.ENDED_LINE.format(n="14 days") and feed["messages"][-1]["system"] is True
    got = (await client.get(f"/teams/{team['id']}/kept", headers=H)).json()
    assert (got["kept"], got["can_start"], got["why"], got["kept_days"], got["days_left"]) == (False, False, "not_kept", 14, None)
    assert "14 days" in got["message"]
    assert (await client.get("/kept-teams", headers=H)).json()["teams"][team["id"]]["kept_days"] == 14
    r = await _again(client, team)
    assert r.status_code == 409 and _code(r) == "not_kept" and r.json()["detail"]["kept_days"] == 14
    # Done once: the next passes ask the host nothing.
    hub.commands.clear()
    assert await tc.expire(db, hub, now) == [] and hub.sent(KeptFiles) == []


async def test_keep_days_zero_keeps_files_until_the_team_is_deleted(client, db, hub, monkeypatch):
    monkeypatch.setattr(settings, "keep_days", 0)
    team = await _team(client, db)
    await _end(db, team)
    hub.keep(team)
    await _stopped_for(db, team, days=400)
    hub.commands.clear()
    assert await tc.expire(db, hub, datetime.now(timezone.utc)) == [] and hub.sent(KeptFiles) == []
    got = (await client.get(f"/teams/{team['id']}/kept", headers=H)).json()
    assert (got["kept"], got["can_start"], got["days_left"], got["kept_until"]) == (True, True, None, None)


async def test_the_days_count_from_the_last_stop_and_a_running_team_loses_nothing(client, db, hub):
    team = await _team(client, db)
    await _end(db, team)
    hub.keep(team)
    await _stopped_for(db, team, days=13)
    assert (await _again(client, team)).status_code == 200  # started again on day 13: the old stop no longer counts
    now = datetime.now(timezone.utc)
    hub.commands.clear()
    assert await tc.expire(db, hub, now + timedelta(days=30)) == [] and _removes(hub) == []
    await _end(db, team)  # stopped now: the days start again
    assert await tc.expire(db, hub, now + timedelta(days=13)) == [] and _removes(hub) == []
    assert await tc.expire(db, hub, now + timedelta(days=15)) == [uuid.UUID(team["id"])]


async def test_a_team_with_a_computer_still_saving_keeps_its_files(client, db, hub):
    team = await _team(client, db)
    await _end(db, team)
    hub.keep(team)
    await _stopped_for(db, team, days=20)
    await db.execute(update(Run).where(Run.id == uuid.UUID(team["members"][1]["run_id"])).values(status="saving"))
    await db.commit()
    hub.commands.clear()
    assert await tc.expire(db, hub, datetime.now(timezone.utc)) == [] and _removes(hub) == []


async def test_files_wait_while_the_host_is_away_and_go_when_it_is_back(client, db, hub):
    team = await _team(client, db)
    await _end(db, team)
    hub.keep(team)
    await _stopped_for(db, team, days=20)
    now = datetime.now(timezone.utc)
    hub.up = False
    assert await tc.expire(db, hub, now) == [] and team["id"] in hub.volumes
    hub.up = True
    hub.kept_error = "a computer of this team still uses its files"
    assert await tc.expire(db, hub, now) == [] and team["id"] in hub.volumes
    hub.kept_error = None
    assert await tc.expire(db, hub, now) == [uuid.UUID(team["id"])]


async def test_a_team_that_never_kept_files_is_asked_once_and_gets_no_line(client, db, hub):
    team = await _team(client, db)
    await _end(db, team)  # nothing kept on the host: a team from before team saving
    await _stopped_for(db, team, days=20)
    now = datetime.now(timezone.utc)
    hub.commands.clear()
    assert await tc.expire(db, hub, now) == [] and _removes(hub) == [team["id"]]
    hub.commands.clear()
    assert await tc.expire(db, hub, now) == [] and hub.sent(KeptFiles) == []
    feed = (await client.get(f"/teams/{team['id']}", headers=H)).json()
    assert all("days" not in m["text"] for m in feed["messages"])
    got = (await client.get(f"/teams/{team['id']}/kept", headers=H)).json()
    assert (got["why"], got["kept_days"]) == ("not_kept", None) and got["message"] == tc.NOT_KEPT


async def test_nothing_ends_by_itself_with_an_add_on(client, db, hub, monkeypatch):
    team = await _team(client, db)
    await _end(db, team)
    hub.keep(team)
    await _stopped_for(db, team, days=20)
    monkeypatch.setattr(ext, "loaded", "hosted")
    hub.commands.clear()
    assert await tc.expire(db, hub, datetime.now(timezone.utc)) == [] and hub.sent(KeptFiles) == []


# -- round 2: a nearly full disk ---------------------------------------------------------------------------------------

GB = 1024 ** 3
LOW = f"disk_low {int(3.2 * GB)} {5 * GB}"  # what the host answers a StartRun with (host_agent/main.py)


def test_the_hosts_disk_refusal_is_read_and_anything_else_is_not():
    assert tc.disk_low(LOW) == {"free_gb": 3.2, "min_gb": 5.0}
    words = tc.disk_words(LOW)
    assert "3.2 GB" in words and "5 GB" in words and "delete stopped teams" in words.lower()
    assert words.count(".") == 2 and words.endswith(".")  # one sentence (the other full stop is in 3.2)
    for other in (None, "", "no room", "disk_low", "disk_low x y", "disk_low 1 2 3"):
        assert tc.disk_low(other) is None and tc.disk_words(other) is None


async def test_start_again_with_a_nearly_full_disk_starts_nothing_and_says_so(client, db, hub):
    team = await _team(client, db)
    await _end(db, team)
    hub.keep(team)
    hub.refuse_every_start, hub.start_error = True, LOW
    hub.commands.clear()
    r = await _again(client, team)
    assert r.status_code == 409 and _code(r) == "disk_low", r.text
    d = r.json()["detail"]
    assert (d["free_gb"], d["min_gb"]) == (3.2, 5.0) and d["message"] == tc.disk_words(LOW)
    assert len(hub.sent(StartRun)) == 1  # the first refusal ends it: never half a team
    assert (await client.get(f"/teams/{team['id']}", headers=H)).json()["stopped_at"] is not None


async def test_a_first_start_with_a_nearly_full_disk_says_the_same_sentence(client, db, hub):
    await _host(db)
    hub.refuse_every_start, hub.start_error = True, LOW
    r = await client.post("/teams", json={"name": "Full", "workers": 0}, headers=H)
    assert r.status_code == 503 and tc.disk_words(LOW) in r.json()["detail"], r.text
    hub.start_error = "no room"  # any other refusal reads as before
    r = await client.post("/teams", json={"name": "Full", "workers": 0}, headers=H)
    assert r.status_code == 503 and "the host could not start this run" in r.json()["detail"]


# -- round 2: the idle stop never takes one member of a team ---------------------------------------------------------


async def test_the_reaper_never_stops_one_idle_member_of_a_team_alone(client, db, hub, monkeypatch):
    from worker.reaper import reap_once, stop_idle_teams

    monkeypatch.setattr(settings, "external_idle_stop", True)
    monkeypatch.setattr(settings, "idle_minutes", 15)
    team = await _team(client, db)
    solo = await _team(client, db, workers=0)
    now = datetime.now(timezone.utc)
    w1 = uuid.UUID(team["members"][1]["run_id"])
    await db.execute(update(Run).where(Run.id == w1).values(last_activity_at=now - timedelta(minutes=20), agent_busy=False))
    await db.commit()
    hub.commands.clear()
    assert await reap_once(db, hub, now) == [] and hub.sent(StopRun) == []
    assert await stop_idle_teams(db, hub, now) == []  # its teammates are at work: the team stays

    # With an add-on (the hosted service) the rule is the same: the idle member is left alone.
    monkeypatch.setattr(ext, "loaded", "hosted")
    assert await reap_once(db, hub, now) == [] and await stop_idle_teams(db, hub, now) == []
    assert hub.sent(StopRun) == []
    monkeypatch.setattr(ext, "loaded", None)

    # A computer that is its own team of one is stopped as a team, with the same clock.
    one = uuid.UUID(solo["members"][0]["run_id"])
    await db.execute(update(Run).where(Run.id == one).values(last_activity_at=now - timedelta(minutes=20), agent_busy=False))
    await db.commit()
    assert await reap_once(db, hub, now) == []
    assert await stop_idle_teams(db, hub, now) == [uuid.UUID(solo["id"])]
    assert [(s.run_id, s.reason) for s in hub.sent(StopRun)] == [(str(one), "idle")]
