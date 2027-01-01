"""The files of a team member whose computer ended without a clean stop (the PC or Docker was closed, its host
restarted), and files saved under a cleaned name (api/teams.py lost_states, use_copy, settle_lost, saved_names;
api/team_continue.py save_kept; api/team_results.py). Its stop saved nothing, so: in the open edition its host is asked
once to save its files from its kept folder; where there is none, or that fails, its last Save files now copy becomes
its saved files; and the feed says which it is. The host hub is the fake of tests/api/test_mcp.py, taught SaveKept."""

import io
import uuid
import zipfile
from datetime import datetime, timedelta, timezone

import pytest
from sqlalchemy import select, update

from api import team_continue as tc
from api import teams as teams_mod
from api.hosts import HostError
from api.main import app
from api.routes.runs import get_hub
from core.extensions import ext
from core.hostproto import Reply, SaveKept
from core.settings import settings
from core.storage import get_storage, output_key
from db.models import Run, RunEvent, RunFile, Team
from tests.api.test_mcp import FakeHub, _settings, hub  # noqa: F401  (fixtures)
from tests.api.test_team_save_now import _copy, _event, _ids, _output
from tests.api.test_teams_v2 import H, _feed, _new, _running, _teams_on, _use  # noqa: F401

pytestmark = pytest.mark.usefixtures("_teams_on")


class LostHub(FakeHub):
    """A host that is asked for kept files: `kept` is what it answers ("ok", a refusal's words, or "silent")."""

    def __init__(self, kept="ok"):
        super().__init__()
        self.kept = kept
        self.up = True

    def connected(self, name):
        return self.up

    async def command(self, host_name, msg, timeout=None):
        if isinstance(msg, SaveKept):
            self.commands.append(msg)
            if self.kept == "silent":
                raise HostError("no reply")
            return Reply(req_id=msg.req_id, ok=self.kept == "ok", error=None if self.kept == "ok" else self.kept)
        return await super().command(host_name, msg, timeout)


@pytest.fixture(autouse=True)
def _own_hub():
    yield
    app.dependency_overrides.pop(get_hub, None)  # what `_use` set


@pytest.fixture
def open_edition(monkeypatch):
    monkeypatch.setattr(ext, "loaded", None)
    monkeypatch.setattr(settings, "max_cpu_runs", 0)
    monkeypatch.setattr(settings, "keep_days", 14)


@pytest.fixture
def servers(monkeypatch):
    """Our servers: an add-on is loaded, so no home folder is kept."""
    monkeypatch.setattr(ext, "loaded", "hosted")


async def _lost(db, team, labels=None, reason="host_lost", stopped=True, ago=60):
    """What an unclean end leaves: the computers failed with no file saved, and (the open edition's sweep, or the
    owner's Stop) the team marked stopped."""
    ended = datetime.now(timezone.utc) - timedelta(seconds=ago)
    tid = uuid.UUID(team["id"])
    q = update(Run).where(Run.team_id == tid)
    if labels is not None:
        q = q.where(Run.team_label.in_(labels))
    await db.execute(q.values(status="failed", ended_at=ended, end_reason=reason))
    if stopped:
        await db.execute(update(Team).where(Team.id == tid).values(stopped_at=ended))
    await db.commit()
    return ended


async def _deliver(db, team, *paths, label="Lead"):
    items = [{"label": label, "path": p, "note": None, "size": 1} for p in paths]
    await db.execute(update(Team).where(Team.id == uuid.UUID(team["id"])).values(deliverables=items))
    await db.commit()


async def _rows(db, run_id, kind):
    q = select(RunFile.path).where(RunFile.run_id == run_id, RunFile.kind == kind).order_by(RunFile.path)
    return list((await db.execute(q)).scalars())


async def _events(db, run_id, *kinds):
    q = select(RunEvent.kind, RunEvent.payload).where(RunEvent.run_id == run_id, RunEvent.kind.in_(kinds))
    return [(k, p) for k, p in await db.execute(q.order_by(RunEvent.id))]


async def _results(client, team):
    r = await client.get(f"/teams/{team['id']}/results", headers=H)
    assert r.status_code == 200, r.text
    return r.json()


async def _outputs(client, team, label):
    r = await client.get(f"/teams/{team['id']}/outputs", params={"label": label}, headers=H)
    assert r.status_code == 200, r.text
    return r.json()


async def _zip_link(client, team, scope):
    r = await client.post(f"/teams/{team['id']}/links", json={"kind": "zip", "scope": scope}, headers=H)
    assert r.status_code == 200, r.text
    return await client.get(r.json()["url"])


async def _zip(client, team, scope):
    r = await _zip_link(client, team, scope)
    assert r.status_code == 200, r.text
    return zipfile.ZipFile(io.BytesIO(r.content))


def _by(feed):
    return {m["label"]: m for m in feed["members"]}


async def _team_with_a_copy(client, db):
    """A running team whose Lead pressed nothing but whose owner pressed Save files now a while ago."""
    team = await _new(client, db, workers=1)
    await _running(db, team["id"])
    ids = _ids(team)
    await _copy(db, ids["Lead"], "report.md", b"REPORT")
    await _copy(db, ids["Lead"], "team/final/car.png", b"CAR")
    await _event(db, ids["Lead"], "files_saved", {"files": 2, "bytes": 9, "skipped": 0, "stopped": False})
    await _deliver(db, team, "/home/agent/output/report.md")
    return team, ids


# -- the cause ---------------------------------------------------------------------------------------


async def test_the_cause_a_lost_computer_has_no_outputs_and_its_copy_is_never_read(client, db, hub, servers, monkeypatch):
    """What 0.3.6 did, shown by leaving the new step out: the copy is on disk, and nothing offers it."""
    team, ids = await _team_with_a_copy(client, db)
    await _lost(db, team)
    with monkeypatch.context() as m:
        async def nothing(*a, **kw):
            return None

        m.setattr(teams_mod, "settle_lost", nothing)
        assert teams_mod.files_kind(await db.get(Team, uuid.UUID(team["id"])), await db.get(Run, ids["Lead"])) == "output"
        assert await _rows(db, ids["Lead"], "output") == []  # the stop never ran, so nothing was uploaded
        assert await _rows(db, ids["Lead"], "live_copy") == ["report.md", "team/final/car.png"]
        assert _by(await _feed(client, team["id"]))["Lead"]["files"] == {"count": 0, "bytes": 0}
        [f] = (await _results(client, team))["files"]
        assert f["missing"] is True and f["url"] is None
        assert (await _outputs(client, team, "Lead"))["files"] == []
        r = await _zip_link(client, team, "all")
        assert r.status_code == 404 and r.json()["detail"] == "no saved files here"
    # With the step: the same state, and the copy is offered.
    feed = _by(await _feed(client, team["id"]))
    assert feed["Lead"]["files"] == {"count": 2, "bytes": 9} and feed["Lead"]["lost"]["state"] == "copy"
    [f] = (await _results(client, team))["files"]
    assert f["missing"] is False and (await client.get(f["url"])).content == b"REPORT"
    z = await _zip(client, team, "all")
    assert sorted(z.namelist()) == ["Lead/report.md", "Lead/team/final/car.png"] and z.read("Lead/team/final/car.png") == b"CAR"


# -- our servers, and any computer with no kept folder: the copy ------------------------------------


async def test_the_copy_becomes_the_saved_files_and_the_feed_says_from_when(client, db, hub, servers):
    team, ids = await _team_with_a_copy(client, db)
    made = (await db.execute(
        select(RunFile.created_at).where(RunFile.run_id == ids["Lead"], RunFile.kind == "live_copy").order_by(RunFile.created_at.desc())
    )).scalars().first()
    await _lost(db, team)
    feed = _by(await _feed(client, team["id"]))
    assert feed["Lead"]["lost"] == {"state": "copy", "ts": made.isoformat()} and feed["Lead"]["saving"] is False
    assert feed["W1"]["lost"] == {"state": "none", "ts": None}  # it had no copy: nothing of it is saved
    assert hub.sent(SaveKept) == []  # nothing is kept on our servers, so no host is asked
    assert await _rows(db, ids["Lead"], "output") == ["report.md", "team/final/car.png"]
    assert await _rows(db, ids["Lead"], "live_copy") == []
    storage = get_storage()
    assert await storage.list(f"runs/{ids['Lead']}/live-copy/") == []
    assert b"".join([c async for c in storage.open(output_key(str(ids["Lead"]), "report.md"))]) == b"REPORT"
    [(_, used)] = await _events(db, ids["Lead"], "copy_used")
    assert used == {"ts": made.isoformat(), "files": 2, "bytes": 9, "renamed": {}}
    await _feed(client, team["id"])  # the next reads change nothing
    await _results(client, team)
    assert len(await _events(db, ids["Lead"], "copy_used")) == 1
    assert [f["path"] for f in (await _outputs(client, team, "Lead"))["files"]] == ["report.md", "team/final/car.png"]


async def test_with_no_copy_nothing_is_saved_and_the_feed_says_so(client, db, hub, servers):
    team = await _new(client, db, workers=1)
    await _running(db, team["id"])
    ids = _ids(team)
    await _deliver(db, team, "/home/agent/output/report.md")
    await _lost(db, team, reason="computer_lost")
    feed = _by(await _feed(client, team["id"]))
    assert feed["Lead"]["lost"] == {"state": "none", "ts": None} and feed["Lead"]["saving"] is False
    body = await _results(client, team)
    assert body["saving"] is False and body["files"][0]["missing"] is True and body["zip_url"] is None
    assert await _events(db, ids["Lead"], "copy_used", "kept_saving", "kept_saved") == []
    assert await teams_mod.use_copy(db, await db.get(Run, ids["Lead"])) is False


async def test_a_clean_stop_and_a_running_computer_are_not_lost(client, db, hub, servers):
    team, ids = await _team_with_a_copy(client, db)
    assert _by(await _feed(client, team["id"]))["Lead"]["lost"] is None
    assert await teams_mod.use_copy(db, await db.get(Run, ids["Lead"])) is False  # live: its copy stays a copy
    assert await _rows(db, ids["Lead"], "live_copy") == ["report.md", "team/final/car.png"]
    now = datetime.now(timezone.utc)
    await db.execute(update(Run).where(Run.team_id == uuid.UUID(team["id"])).values(status="done", ended_at=now, end_reason="user"))
    await db.execute(update(Team).where(Team.id == uuid.UUID(team["id"])).values(stopped_at=now))
    await db.commit()
    assert _by(await _feed(client, team["id"]))["Lead"]["lost"] is None
    assert await _rows(db, ids["Lead"], "output") == []  # a clean stop's copy is never used


async def test_the_copy_keeps_the_outputs_of_an_earlier_stop_and_its_cleaned_names(client, db, hub, servers):
    team = await _new(client, db)
    await _running(db, team["id"])
    lead = _ids(team)["Lead"]
    await _output(db, lead, "old.txt", b"from the first stop")
    await _output(db, lead, "report.md", b"old")
    await _copy(db, lead, "report.md", b"NEWER")
    await _copy(db, lead, "shot 10_22.png", b"PNG")
    await _event(db, lead, "files_saved", {"files": 2, "bytes": 8, "skipped": 0, "renamed": {"shot 10:22.png": "shot 10_22.png"}})
    await _lost(db, team)
    assert await teams_mod.use_copy(db, await db.get(Run, lead)) is True
    rows = {p: s for p, s in await db.execute(select(RunFile.path, RunFile.size_bytes).where(RunFile.run_id == lead, RunFile.kind == "output"))}
    assert rows == {"old.txt": 19, "report.md": 5, "shot 10_22.png": 3}
    [(_, used)] = await _events(db, lead, "copy_used")
    assert used["renamed"] == {"shot 10:22.png": "shot 10_22.png"} and used["files"] == 2
    assert await teams_mod.use_copy(db, await db.get(Run, lead)) is False  # once
    assert (await teams_mod.saved_names(db, [lead]))[lead] == {"shot 10:22.png": "shot 10_22.png"}


async def test_the_owners_stop_keeps_the_copy_of_a_computer_that_was_lost_before(client, db, hub, servers):
    team = await _new(client, db, workers=1)
    await _running(db, team["id"])
    ids = _ids(team)
    await _copy(db, ids["Lead"], "lead.txt", b"L")
    await _copy(db, ids["W1"], "w1.txt", b"W")
    await _lost(db, team, labels=["W1"], stopped=False)
    r = await client.post(f"/teams/{team['id']}/stop", headers=H)
    assert r.status_code == 200, r.text
    assert await _rows(db, ids["Lead"], "live_copy") == []  # its stop saves its outputs
    feed = _by(await _feed(client, team["id"]))
    assert feed["W1"]["lost"]["state"] == "copy" and await _rows(db, ids["W1"], "output") == ["w1.txt"]


# -- the open edition: the kept folder first ---------------------------------------------------------


async def test_the_host_is_asked_once_for_the_kept_folder_and_the_page_waits(client, db, open_edition):
    hub = _use(LostHub())
    team, ids = await _team_with_a_copy(client, db)
    await _lost(db, team)
    feed = _by(await _feed(client, team["id"]))
    asked = {m.run_id: m for m in hub.sent(SaveKept)}
    assert set(asked) == {str(ids["Lead"]), str(ids["W1"])}
    assert asked[str(ids["Lead"])].team_lead is True and asked[str(ids["W1"])].team_lead is False
    assert asked[str(ids["Lead"])].team_id == team["id"]
    assert feed["Lead"]["lost"]["state"] == "saving" and feed["Lead"]["saving"] is True and feed["W1"]["saving"] is True
    body = await _results(client, team)
    assert body["saving"] is True and body["files"] == []
    await _feed(client, team["id"])
    assert len(hub.sent(SaveKept)) == 2  # not asked again
    assert await _rows(db, ids["Lead"], "live_copy") == ["report.md", "team/final/car.png"]  # the copy is not used meanwhile
    # The host uploads the files and says it is done (host_agent/main.py _save_kept).
    await _output(db, ids["Lead"], "report.md", b"THE LAST WORDS")
    await _event(db, ids["Lead"], "kept_saved", {"files": 1, "bytes": 14, "skipped": 0, "renamed": {}})
    await _event(db, ids["W1"], "kept_saved", {"files": 0, "bytes": 0, "skipped": 0, "renamed": {}})
    feed = _by(await _feed(client, team["id"]))
    assert feed["Lead"]["lost"]["state"] == "kept" and feed["Lead"]["saving"] is False
    assert feed["Lead"]["files"] == {"count": 1, "bytes": 14} and feed["W1"]["lost"]["state"] == "kept"
    [f] = (await _results(client, team))["files"]
    assert (await client.get(f["url"])).content == b"THE LAST WORDS"  # the newer files, not the older copy
    assert await _events(db, ids["Lead"], "copy_used") == []


async def test_a_host_with_no_kept_folder_for_it_gives_the_copy_at_once(client, db, open_edition):
    hub = _use(LostHub("not kept"))
    team, ids = await _team_with_a_copy(client, db)
    await _lost(db, team)
    feed = _by(await _feed(client, team["id"]))
    assert feed["Lead"]["lost"]["state"] == "copy" and feed["W1"]["lost"]["state"] == "none"
    assert [(k, p.get("error")) for k, p in await _events(db, ids["W1"], "kept_saving", "kept_saved")] == [("kept_saved", "not kept")]
    await _feed(client, team["id"])
    assert len(hub.sent(SaveKept)) == 2  # asked once each


async def test_a_host_from_before_this_gives_the_copy(client, db, open_edition):
    _use(LostHub("bad message"))
    team, ids = await _team_with_a_copy(client, db)
    await _lost(db, team)
    assert _by(await _feed(client, team["id"]))["Lead"]["lost"]["state"] == "copy"


async def test_a_host_that_is_away_is_asked_again_at_the_next_read(client, db, open_edition):
    hub = _use(LostHub("silent"))
    team, ids = await _team_with_a_copy(client, db)
    await _lost(db, team)
    assert _by(await _feed(client, team["id"]))["Lead"]["lost"] == {"state": "none", "ts": None}
    hub.kept, hub.up = "ok", False  # not connected: not even asked
    n = len(hub.sent(SaveKept))
    await _feed(client, team["id"])
    assert len(hub.sent(SaveKept)) == n and await _events(db, ids["Lead"], "kept_saving", "kept_saved", "copy_used") == []
    assert await _rows(db, ids["Lead"], "live_copy") == ["report.md", "team/final/car.png"]
    hub.up = True
    assert _by(await _feed(client, team["id"]))["Lead"]["lost"]["state"] == "saving"


async def test_a_computer_still_on_its_host_is_asked_again_later(client, db, open_edition):
    _use(LostHub("this computer is still on its host"))
    team, ids = await _team_with_a_copy(client, db)
    await _lost(db, team)
    assert _by(await _feed(client, team["id"]))["Lead"]["lost"]["state"] == "none"
    assert await _events(db, ids["Lead"], "kept_saving", "kept_saved", "copy_used") == []


async def test_a_kept_save_that_failed_or_never_answered_gives_the_copy(client, db, open_edition):
    hub = _use(LostHub())
    team, ids = await _team_with_a_copy(client, db)
    ended = await _lost(db, team, ago=2 * 3600)
    await _event(db, ids["Lead"], "kept_saving", {}, ts=ended + timedelta(minutes=1))  # 30 minutes with no answer
    await _event(db, ids["W1"], "kept_saving", {}, ts=datetime.now(timezone.utc))
    await _event(db, ids["W1"], "kept_saved", {"error": "RuntimeError: docker went away"})
    await _copy(db, ids["W1"], "w1.txt", b"W")
    feed = _by(await _feed(client, team["id"]))
    assert feed["Lead"]["lost"]["state"] == "copy" and feed["W1"]["lost"]["state"] == "copy"
    assert hub.sent(SaveKept) == []  # each was asked before


async def test_what_an_earlier_end_left_does_not_count_after_a_start_again(client, db, open_edition):
    hub = _use(LostHub())
    team, ids = await _team_with_a_copy(client, db)
    before = datetime.now(timezone.utc) - timedelta(hours=3)
    await _event(db, ids["Lead"], "kept_saved", {"files": 1, "bytes": 1, "skipped": 0, "renamed": {}}, ts=before)
    await _lost(db, team, labels=["Lead"], stopped=False, ago=60)
    runs = await teams_mod.members(db, uuid.UUID(team["id"]))
    assert (await teams_mod.lost_states(db, runs))[ids["Lead"]] == {"state": "none", "ts": None, "asked": False}
    await db.rollback()
    assert _by(await _feed(client, team["id"]))["Lead"]["lost"]["state"] == "saving"  # a member of a live team too
    assert [m.run_id for m in hub.sent(SaveKept)] == [str(ids["Lead"])]


async def test_a_save_that_was_done_before_the_answer_came_is_not_marked_as_going(client, db, open_edition):
    """The host's `kept_saved` can be in before the server has written down that it asked."""

    class Quick(LostHub):
        async def command(self, host_name, msg, timeout=None):
            if isinstance(msg, SaveKept):
                await _event_elsewhere(msg.run_id)
            return await super().command(host_name, msg, timeout)

    async def _event_elsewhere(run_id):
        from sqlalchemy.ext.asyncio import create_async_engine

        engine = create_async_engine(settings.test_database_url)
        async with engine.begin() as conn:
            await conn.execute(RunEvent.__table__.insert().values(
                run_id=uuid.UUID(run_id), kind="kept_saved", payload={"files": 0, "bytes": 0, "skipped": 0, "renamed": {}}))
        await engine.dispose()

    _use(Quick())
    team, ids = await _team_with_a_copy(client, db)
    await _lost(db, team)
    feed = _by(await _feed(client, team["id"]))
    assert feed["Lead"]["lost"]["state"] == "kept" and feed["Lead"]["saving"] is False
    assert await _events(db, ids["Lead"], "kept_saving") == []


async def test_the_sweep_marks_a_lost_team_stopped_and_asks_for_its_kept_files(client, db, open_edition):
    hub = _use(LostHub())
    team, ids = await _team_with_a_copy(client, db)
    await _lost(db, team, stopped=False)
    done = await tc.sweep(db, hub, datetime.now(timezone.utc))
    assert (uuid.UUID(team["id"]), "lost") in done
    assert {m.run_id for m in hub.sent(SaveKept)} == {str(ids["Lead"]), str(ids["W1"])}
    assert [k for k, _ in await _events(db, ids["Lead"], "kept_saving")] == ["kept_saving"]


async def test_settling_never_raises_and_does_nothing_without_a_hub(client, db, hub, open_edition):
    team, ids = await _team_with_a_copy(client, db)
    await _lost(db, team)
    t = await db.get(Team, uuid.UUID(team["id"]))
    await teams_mod.settle_lost(db, None, t)
    assert await _events(db, ids["Lead"], "kept_saving", "kept_saved", "copy_used") == []

    class Broken(LostHub):
        def connected(self, name):
            raise RuntimeError("hub broke")

    await teams_mod.settle_lost(db, Broken(), await db.get(Team, uuid.UUID(team["id"]), populate_existing=True))
    assert _by(await _feed(client, team["id"]))["Lead"]["lost"] is not None  # the page still loads


# -- files saved under a cleaned name -----------------------------------------------------------------


async def test_a_result_with_a_sign_windows_cannot_keep_is_found_under_its_saved_name(client, db, hub, servers):
    team = await _new(client, db)
    await _running(db, team["id"])
    lead = _ids(team)["Lead"]
    await _deliver(
        db, team, "/home/agent/output/Screenshot 10:22:33.png", "/home/agent/output/a:b.txt", "/home/agent/team/final/q?.txt",
        "/home/agent/output/gone*.txt",
    )
    now = datetime.now(timezone.utc)
    await db.execute(update(Run).where(Run.id == lead).values(status="done", ended_at=now, end_reason="user"))
    await db.execute(update(Team).where(Team.id == uuid.UUID(team["id"])).values(stopped_at=now))
    await db.commit()
    await _output(db, lead, "Screenshot 10_22_33.png", b"PNG")
    await _output(db, lead, "a_b.txt", b"the other file")
    await _output(db, lead, "a_b (2).txt", b"colon")
    await _output(db, lead, "team/final/q_.txt", b"Q")
    # What the stop said (host_agent/supervisor.py _send_renamed): only names that are not the plain cleaned one need it.
    await _event(db, lead, "files_renamed", {"renamed": {
        "Screenshot 10:22:33.png": "Screenshot 10_22_33.png", "a:b.txt": "a_b (2).txt", "team/final/q?.txt": "team/final/q_.txt",
    }})
    files = (await _results(client, team))["files"]
    assert [(f["path"], f["name"], f["missing"]) for f in files] == [
        ("/home/agent/output/Screenshot 10:22:33.png", "Screenshot 10_22_33.png", False),
        ("/home/agent/output/a:b.txt", "a_b (2).txt", False),
        ("/home/agent/team/final/q?.txt", "q_.txt", False),
        ("/home/agent/output/gone*.txt", "gone*.txt", True),
    ]
    assert (await client.get(files[0]["url"])).content == b"PNG"
    assert (await client.get(files[1]["url"])).content == b"colon"
    z = await _zip(client, team, "results")
    assert sorted(z.namelist()) == ["Screenshot 10_22_33.png", "a_b (2).txt", "q_.txt"] and z.read("a_b (2).txt") == b"colon"
    # The one-file download of the page's file list asks by the file's own path.
    r = await client.get(
        f"/teams/{team['id']}/files/download", params={"label": "Lead", "path": "/home/agent/output/a:b.txt"}, headers=H)
    assert r.status_code == 200 and r.content == b"colon"
    r = await client.get(
        f"/teams/{team['id']}/files/download", params={"label": "Lead", "path": "/home/agent/output/gone*.txt"}, headers=H)
    assert r.status_code == 404 and r.json()["detail"] == "file not found"


async def test_with_no_word_from_the_host_the_plain_cleaned_name_is_looked_for(client, db, hub, servers):
    team = await _new(client, db)
    lead = _ids(team)["Lead"]
    await _deliver(db, team, "/home/agent/output/Screenshot 10:22:33.png")
    now = datetime.now(timezone.utc)
    await db.execute(update(Run).where(Run.id == lead).values(status="done", ended_at=now, end_reason="user"))
    await db.execute(update(Team).where(Team.id == uuid.UUID(team["id"])).values(stopped_at=now))
    await db.commit()
    await _output(db, lead, "Screenshot 10_22_33.png", b"PNG")
    [f] = (await _results(client, team))["files"]
    assert f["missing"] is False and f["name"] == "Screenshot 10_22_33.png"


async def test_names_of_the_copy_while_the_team_is_live(client, db, hub, servers):
    team = await _new(client, db)
    await _running(db, team["id"])
    lead = _ids(team)["Lead"]
    await _deliver(db, team, "/home/agent/output/a:b.txt")
    await _copy(db, lead, "a_b (2).txt", b"colon")
    await _event(db, lead, "files_saved", {"files": 1, "bytes": 5, "skipped": 0, "renamed": {"a:b.txt": "a_b (2).txt"}})
    body = await _results(client, team)
    assert body["source"] == "live" and body["zip_url"]  # the copy holds it, under its saved name
    z = zipfile.ZipFile(io.BytesIO((await client.get(body["zip_url"])).content))
    assert z.namelist() == ["a_b (2).txt"] and z.read("a_b (2).txt") == b"colon"
    # A newer Save files now with no cleaned name: the older names are not used for it.
    await _event(db, lead, "files_saved", {"files": 1, "bytes": 5, "skipped": 0})
    assert (await teams_mod.saved_names(db, [lead], teams_mod.COPY))[lead] == {}


def test_saved_name():
    names = {"a:b.txt": "a_b (2).txt"}
    assert teams_mod.saved_name(names, "plain.txt") == "plain.txt"
    assert teams_mod.saved_name(names, "a:b.txt") == "a_b (2).txt"
    assert teams_mod.saved_name(names, "d/c?.txt") == "d/c_.txt" and teams_mod.saved_name(None, "CON") == "_CON"
    assert teams_mod.saved_name(names, "a\\b") is None and teams_mod.saved_name(names, "a\x01b") is None
