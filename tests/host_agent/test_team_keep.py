"""Team saving on the host (host_agent/docker_runner.py, supervisor.py, main.py; core.hostproto.StartRun.keep_home and
KeptFiles): a kept team member's /home/agent is a named volume of its own, the shared folder is kept with it, no stop
or sweep removes them, and KeptFiles lists and deletes them. A kept run whose container is gone without a stop ends as
failed, `computer_lost`. Fake Docker clients only."""

import asyncio
import json
from types import SimpleNamespace

import pytest
from docker.errors import APIError

from core.hostproto import KeptFiles, Reply, RunStatus, StartRun, parse
from host_agent import docker_runner as dr
from host_agent import main as main_mod
from host_agent.supervisor import COMPUTER_LOST
from tests.host_agent.test_supervisor import RUN, FakeRunner, _make, _statuses
from tests.host_agent.test_team_volume import PROFILE, FakeClient, FakeContainer, FakeVolume

HOME = dr.home_volume_name("abc")
TEAM = dr.team_volume_name("t1")


class Client(FakeClient):
    """The fake of test_team_volume, plus: every containers.run is kept, volumes carry labels and can be listed."""

    def __init__(self):
        super().__init__()
        self.runs: list[dict] = []
        self.sizes: dict[str, int] = {}
        self.df_fails = False
        run = self.containers.run

        def record(**kw):
            self.runs.append(kw)
            if "name" not in kw:  # the short container that prepares a kept home: it runs and is gone
                return b""
            return run(**kw)

        self.containers.run = record
        create = self.volumes.create

        def labelled(name, labels=None, **kw):
            v = create(name, labels=labels, **kw)
            if not hasattr(v, "attrs"):
                v.attrs = {"Labels": dict(labels or {})}
            return v

        self.volumes.create = labelled
        self.volumes.list = self._list

    def _list(self, filters=None):
        want = (filters or {}).get("label", "")
        key, _, value = want.partition("=")
        out = []
        for v in self.volumes.known.values():
            labels = getattr(v, "attrs", {}).get("Labels") or {}
            if key in labels and (not value or labels[key] == value):
                out.append(v)
        return out

    def df(self):
        if self.df_fails:
            raise APIError("no", response=None, explanation="no")
        return {"Volumes": [{"Name": n, "UsageData": {"Size": s}} for n, s in self.sizes.items()]}


def _runner(client):
    r = dr.DockerRunner(client=client)
    r._volume_sizes = lambda: dr.DockerRunner._volume_sizes(SimpleNamespace(client=SimpleNamespace(api=None, df=client.df)))
    return r


def test_a_kept_run_gets_a_home_volume_of_its_own_and_the_shared_folder_is_kept():
    client = Client()
    c = _runner(client).create("abc", PROFILE, team="t1", keep=True)
    assert client.volumes.made == [(HOME, {dr.KEPT: "t1", dr.KEPT_RUN: "abc"}), (TEAM, {dr.KEPT: "t1"})]
    kw = client.containers.run_kwargs
    assert kw["volumes"] == {
        TEAM: {"bind": "/home/agent/team", "mode": "rw"}, HOME: {"bind": "/home/agent", "mode": "rw"},
    }
    assert set(kw["tmpfs"]) == {"/tmp", "/rec", *dr.LOGIN_TMPFS}  # the home is the volume, not a tmpfs that goes with the container
    assert (["chown", "1000:1000", "/home/agent/team"], "0") in c.execs


def test_the_home_volume_is_handed_to_the_desktop_user_before_the_desktop_starts():
    client = Client()
    _runner(client).create("abc", PROFILE, team="t1", keep=True)
    first, second = client.runs
    assert first["user"] == "0:0" and first["remove"] is True and first["network_mode"] == "none"
    assert first["volumes"] == {HOME: {"bind": "/home/agent", "mode": "rw"}}
    assert first["command"] == ["chown 1000:1000 /home/agent && chmod 0711 /home/agent"]
    assert second["name"] == dr.container_name("abc")


def test_keep_without_a_team_changes_nothing():
    client = Client()
    _runner(client).create("abc", PROFILE, keep=True)
    assert client.volumes.made == [] and len(client.runs) == 1
    assert "/home/agent" in client.containers.run_kwargs["tmpfs"]


def test_not_kept_is_as_before():
    client = Client()
    _runner(client).create("abc", PROFILE, team="t1")
    assert client.volumes.made == [(TEAM, {dr.LABEL: "t1"})]
    assert "/home/agent" in client.containers.run_kwargs["tmpfs"] and len(client.runs) == 1


def test_what_an_unclean_end_left_of_the_run_is_removed_before_it_starts_again():
    client = Client()
    old = FakeContainer(dr.container_name("abc"))
    old.status = "exited"
    client.containers.by_name[old.name] = old
    _runner(client).create("abc", PROFILE, team="t1", keep=True)
    assert old.removed is True


def test_destroy_leaves_kept_volumes():
    client = Client()
    r = _runner(client)
    r.create("abc", PROFILE, team="t1", keep=True)
    c = client.containers.by_name[dr.container_name("abc")]
    c.attrs = {"Mounts": [{"Type": "volume", "Name": TEAM}, {"Type": "volume", "Name": HOME}]}
    r.destroy("abc")
    assert c.removed is True and client.volumes.log == []


def test_a_failed_start_leaves_kept_volumes():
    client = Client()
    calls = []

    def refuse(**kw):
        calls.append(kw)
        if "name" in kw:  # not the short container that prepares the home
            raise APIError("no room", response=None, explanation="no room")

    client.containers.run = refuse
    with pytest.raises(APIError):
        _runner(client).create("abc", PROFILE, team="t1", keep=True)
    assert client.volumes.log == []


def test_kept_volumes_lists_each_team_with_sizes():
    client = Client()
    r = _runner(client)
    r.create("abc", PROFILE, team="t1", keep=True)
    r.create("def", PROFILE, team="t1", keep=True)
    r.create("xyz", PROFILE, team="t2", keep=True)
    client.volumes.known["plain"] = FakeVolume("plain")
    client.sizes = {HOME: 100, dr.home_volume_name("def"): 250, TEAM: 7}
    assert r.kept_volumes() == {
        "t1": {"shared": True, "shared_bytes": 7, "homes": {"abc": 100, "def": 250}},
        "t2": {"shared": True, "shared_bytes": None, "homes": {"xyz": None}},
    }
    assert r.kept_volumes("t2") == {"t2": {"shared": True, "shared_bytes": None, "homes": {"xyz": None}}}
    assert r.kept_volumes("none") == {}


def test_sizes_unknown_when_docker_cannot_say():
    client = Client()
    r = _runner(client)
    r.create("abc", PROFILE, team="t1", keep=True)
    client.df_fails = True
    assert r.kept_volumes("t1") == {"t1": {"shared": True, "shared_bytes": None, "homes": {"abc": None}}}


def test_remove_kept_deletes_only_that_teams_volumes():
    client = Client()
    r = _runner(client)
    r.create("abc", PROFILE, team="t1", keep=True)
    r.create("xyz", PROFILE, team="t2", keep=True)
    assert sorted(r.remove_kept("t1")) == sorted([HOME, TEAM])
    assert sorted(n for _, n in client.volumes.log) == sorted([HOME, TEAM])


def test_remove_kept_refuses_a_volume_in_use():
    client = Client()
    r = _runner(client)
    r.create("abc", PROFILE, team="t1", keep=True)
    client.volumes.known[HOME].in_use = True
    with pytest.raises(RuntimeError, match="still uses"):
        r.remove_kept("t1")


def test_is_up():
    c = FakeContainer("x")
    r = dr.DockerRunner(client=object())
    assert r.is_up(c) is True
    c.status = "exited"
    assert r.is_up(c) is False


def test_the_start_message_keeps_nothing_unless_asked():
    sup, *_ = _make()
    assert sup.msg.keep_home is False
    assert StartRun.model_fields["keep_home"].default is False
    assert isinstance(parse(json.dumps({"type": "kept_files", "req_id": "r", "action": "list"})), KeptFiles)


class KeepRunner(FakeRunner):
    kept = None
    destroyed = 0

    def create(self, run_id, profile, locked=False, team=None, keep=False):
        self.kept = (team, keep)
        return super().create(run_id, profile, locked)

    def destroy(self, run_id):
        self.destroyed += 1
        return super().destroy(run_id)


def _kept_sup(keep=True):
    sup, _runner_, _harness, uploads, sent, log = _make(outputs=[("a.txt", b"1")])
    sup.msg = sup.msg.model_copy(update={"team_id": "t1", "team_lead": True, "keep_home": keep})
    sup.runner = KeepRunner(log, outputs=[("a.txt", b"1")])
    return sup, uploads, sent


async def test_the_supervisor_asks_for_a_kept_home_only_when_told():
    sup, _uploads, _sent = _kept_sup()
    await sup.start()
    assert sup.runner.kept == ("t1", True)
    plain, _u, _s = _kept_sup(keep=False)
    await plain.start()
    assert plain.runner.kept == ("t1", False)


async def test_a_lost_computer_ends_as_failed_without_reading_it():
    sup, uploads, sent = _kept_sup()
    await sup.start()
    await sup.lost()
    assert _statuses(sent)[-1] == ("failed", COMPUTER_LOST)
    assert sup.finished and sup.runner.destroyed == 1
    assert uploads.files == {}  # nothing can be read from a container that is gone
    await sup.lost()  # a second look changes nothing
    assert len([m for m in sent if isinstance(m, RunStatus) and m.status == "failed"]) == 1


class WatchRunner:
    def __init__(self, up):
        self.up = up
        self.asked = []
        self.teams = {"t1": {"shared": True, "shared_bytes": 5, "homes": {"abc": 10}}}
        self.removed = []

    def is_up(self, c):
        self.asked.append(c)
        return self.up[c]

    def kept_volumes(self, team_id=None):
        return {k: v for k, v in self.teams.items() if team_id in (None, k)}

    def remove_kept(self, team_id):
        self.removed.append(team_id)
        return [f"home-{team_id}"]


class WatchSup:
    def __init__(self, run_id, keep, container="c", finished=False, stopping=False, team="t1"):
        self.run_id = run_id
        self.msg = SimpleNamespace(keep_home=keep, team_id=team, team_lead=False)
        self.container = container
        self.finished = finished
        self.reported = finished
        self._stop_seen = stopping
        self.lost_calls = 0

    async def lost(self):
        self.lost_calls += 1
        self.finished = True


def _agent(runner):
    return main_mod.HostAgent("h", "t", "ws://x", 4, 0, runner)


async def test_the_watch_ends_only_kept_runs_whose_container_is_gone():
    runner = WatchRunner({"gone": False, "up": True, "plain": False})
    agent = _agent(runner)
    sups = {
        "a": WatchSup("a", True, "gone"), "b": WatchSup("b", True, "up"), "c": WatchSup("c", False, "plain"),
        "d": WatchSup("d", True, None), "e": WatchSup("e", True, "gone", stopping=True),
    }
    for rid, sup in sups.items():
        agent.runs[rid] = main_mod._Run(sup)
    assert await agent.lost_watch_once() == ["a"]
    await asyncio.sleep(0.05)
    assert [s.lost_calls for s in sups.values()] == [1, 0, 0, 0, 0]
    assert runner.asked == ["gone", "up"]  # a run that is not kept is never looked at
    assert await agent.lost_watch_once() == []  # queued once


async def _reply(agent, msg) -> Reply:
    assert await agent.handle(msg.model_dump_json()) is None  # the Reply goes through the outbox
    return await asyncio.wait_for(agent.outbox.get(), 2)


async def test_kept_files_lists_and_removes():
    runner = WatchRunner({})
    agent = _agent(runner)
    got = await _reply(agent, KeptFiles(req_id="1", action="list"))
    assert got.ok and got.data == {"teams": runner.teams}
    got = await _reply(agent, KeptFiles(req_id="2", action="list", team_id="none"))
    assert got.ok and got.data == {"teams": {}}
    got = await _reply(agent, KeptFiles(req_id="3", action="remove", team_id="t1"))
    assert got.ok and got.data == {"removed": ["home-t1"]} and runner.removed == ["t1"]


async def test_kept_files_never_removes_a_team_with_a_computer_still_here():
    runner = WatchRunner({})
    agent = _agent(runner)
    agent.runs["a"] = main_mod._Run(WatchSup("a", True))
    got = await _reply(agent, KeptFiles(req_id="1", action="remove", team_id="t1"))
    assert not got.ok and "still running" in got.error and runner.removed == []
    got = await _reply(agent, KeptFiles(req_id="2", action="remove"))
    assert not got.ok


def test_run_id_is_the_same_test_constant():
    assert RUN


# -- round 2: a nearly full disk (StartRun with keep_home is refused, core.hostproto has no new message) ---------------

GB = 1024 ** 3


def _start(keep=True) -> StartRun:
    sup, *_ = _make()
    return sup.msg.model_copy(update={"run_id": "new1", "team_id": "t1", "team_lead": True, "keep_home": keep})


def _disk_agent(free, need=5 * GB):
    reads = []

    def disk_free():
        reads.append(1)
        if isinstance(free, Exception):
            raise free
        return free

    agent = main_mod.HostAgent("h", "t", "ws://x", 4, 0, WatchRunner({}), min_free_bytes=need, disk_free=disk_free)
    return agent, reads


async def test_a_kept_start_is_refused_when_dockers_disk_is_nearly_full():
    agent, _reads = _disk_agent(3 * GB)
    assert agent.disk_low(_start()) == f"disk_low {3 * GB} {5 * GB}"
    assert await agent._dispatch(_start()) == f"disk_low {3 * GB} {5 * GB}"
    assert agent.runs == {}  # nothing was made for it: no volume, no container
    reply = await agent.handle(_start().model_dump_json())
    assert isinstance(reply, Reply) and not reply.ok and reply.error == f"disk_low {3 * GB} {5 * GB}"


def test_a_start_goes_on_with_enough_space_without_a_kept_home_or_without_a_limit():
    agent, reads = _disk_agent(5 * GB)
    assert agent.disk_low(_start()) is None  # exactly the limit is enough
    agent, reads = _disk_agent(1)
    assert agent.disk_low(_start(keep=False)) is None and reads == []  # only a kept home is a disk volume
    agent, reads = _disk_agent(1, need=0)
    assert agent.disk_low(_start()) is None and reads == []  # 0: no limit
    agent = main_mod.HostAgent("h", "t", "ws://x", 4, 0, WatchRunner({}))
    assert agent.min_free_bytes == 0  # an agent made without the setting checks nothing (the hosted hosts)


def test_a_disk_that_cannot_be_read_never_stops_a_start():
    agent, reads = _disk_agent(OSError("no such disk"))
    assert agent.disk_low(_start()) is None and reads == [1]


def test_the_free_space_setting_is_read_in_gb():
    assert main_mod.min_free_bytes({}) == 5 * GB
    assert main_mod.min_free_bytes({"SCRUTIFAI_MIN_FREE_GB": "0"}) == 0
    assert main_mod.min_free_bytes({"SCRUTIFAI_MIN_FREE_GB": "2.5"}) == int(2.5 * GB)
    assert main_mod.min_free_bytes({"SCRUTIFAI_MIN_FREE_GB": ""}) == 5 * GB
    assert main_mod.min_free_bytes({"SCRUTIFAI_MIN_FREE_GB": "lots"}) == 5 * GB
    assert main_mod.min_free_bytes({"SCRUTIFAI_MIN_FREE_GB": "-1"}) == 0
    assert main_mod.docker_disk_free() > 0  # this machine's own disk: the call works


# -- round 3: the PC's own drive counts too (Docker Desktop's virtual disk can say more than the drive under it has) --


def test_the_free_space_is_the_smaller_of_dockers_disk_and_the_pcs_drive(monkeypatch, tmp_path):
    from types import SimpleNamespace

    pc = tmp_path / "pc-disk"
    pc.mkdir()
    free = {"/": 847 * GB, str(pc): 130 * GB}
    asked = []

    def usage(path):
        asked.append(str(path))
        if isinstance(free[str(path)], Exception):
            raise free[str(path)]
        return SimpleNamespace(free=free[str(path)])

    monkeypatch.setattr(main_mod.shutil, "disk_usage", usage)
    assert main_mod.docker_disk_free(pc=str(pc)) == 130 * GB  # Windows: the drive under Docker's virtual disk
    free[str(pc)] = 900 * GB
    assert main_mod.docker_disk_free(pc=str(pc)) == 847 * GB  # Docker's own disk is the smaller one
    # no such folder (an install from before the mount): Docker's disk alone, and nothing else is asked
    asked.clear()
    assert main_mod.docker_disk_free(pc=str(tmp_path / "none")) == 847 * GB and asked == ["/"]
    # the PC's folder cannot be read: Docker's disk alone
    free[str(pc)] = OSError("stale mount")
    assert main_mod.docker_disk_free(pc=str(pc)) == 847 * GB
    assert main_mod.PC_DISK == "/pc-disk"


async def test_the_refusal_names_the_smaller_number(monkeypatch, tmp_path):
    from types import SimpleNamespace

    pc = tmp_path / "pc-disk"
    pc.mkdir()
    free = {"/": 847 * GB, str(pc): 3 * GB}
    monkeypatch.setattr(main_mod.shutil, "disk_usage", lambda path: SimpleNamespace(free=free[str(path)]))
    agent = main_mod.HostAgent("h", "t", "ws://x", 4, 0, WatchRunner({}), min_free_bytes=5 * GB,
                               disk_free=lambda: main_mod.docker_disk_free(pc=str(pc)))
    assert agent.disk_low(_start()) == f"disk_low {3 * GB} {5 * GB}"
