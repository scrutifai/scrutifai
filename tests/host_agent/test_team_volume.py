"""An agent team's shared folder (host_agent/docker_runner.py, host_agent/supervisor.py): every member's container mounts
one Docker volume at /home/agent/team, made writable for the desktop user; the last member to go removes it; and the
Lead's outputs keep its contents under team/. Fake Docker clients only."""

import asyncio
import io
from types import SimpleNamespace

import pytest
from docker.errors import APIError, NotFound

from core.slots.hardware.profiles import HardwareProfile
from host_agent import docker_runner as dr
from core.hostproto import StopRun
from tests.host_agent.test_supervisor import RUN, FakeRunner, _make, _until

PROFILE = HardwareProfile(name="cpu", cpus=2, memory="4g", gpu=False)


class Exec:
    def __init__(self, code=0, output=b""):
        self.exit_code = code
        self.output = output


class FakeContainer:
    def __init__(self, name, mounts=()):
        self.name = name
        self.status = "running"
        self.attrs = {"Mounts": list(mounts)}
        self.execs: list[tuple[list, str]] = []
        self.removed = False

    def exec_run(self, cmd, workdir="/home/agent", user="", **kw):
        self.execs.append((cmd, user))
        return Exec(0)

    def reload(self):
        pass

    def remove(self, force=False):
        self.removed = True


class FakeVolume:
    def __init__(self, name, in_use=False, log=None):
        self.name = name
        self.in_use = in_use
        self.log = log if log is not None else []

    def remove(self):
        if self.in_use:
            raise APIError("volume is in use", response=None, explanation="volume is in use")
        self.log.append(("volume_removed", self.name))


class FakeVolumes:
    def __init__(self):
        self.made: list[tuple[str, dict]] = []
        self.known: dict[str, FakeVolume] = {}
        self.pruned: list[dict] = []
        self.log: list = []

    def create(self, name, labels=None, **kw):
        self.made.append((name, labels or {}))
        return self.known.setdefault(name, FakeVolume(name, log=self.log))

    def get(self, name):
        if name not in self.known:
            raise NotFound("no volume")
        return self.known[name]

    def prune(self, filters=None):
        self.pruned.append(filters or {})


class FakeNets:
    def create(self, name, driver, internal, labels):
        class Net:
            def connect(self, *a, **kw):
                pass

        net = Net()
        net.name = name  # create() looks up the egress address on this network by its name
        return net

    def list(self, names=None, filters=None):
        return []


class FakeContainers:
    def __init__(self):
        self.run_kwargs: dict | None = None
        self.by_name: dict[str, FakeContainer] = {}

    def run(self, **kw):
        self.run_kwargs = kw
        c = FakeContainer(kw["name"])
        self.by_name[kw["name"]] = c
        return c

    def get(self, name):
        if name not in self.by_name:
            raise NotFound("no container")
        return self.by_name[name]

    def list(self, all=False, filters=None):
        return []


class FakeClient:
    def __init__(self):
        self.containers = FakeContainers()
        self.networks = FakeNets()
        self.volumes = FakeVolumes()

    def info(self):
        return {"NCPU": 4, "MemTotal": 8 * 1024**3}


def test_team_run_mounts_team_volume_and_chowns():
    client = FakeClient()
    c = dr.DockerRunner(client=client).create("abc", PROFILE, team="t1")
    name = dr.team_volume_name("t1")
    assert client.volumes.made == [(name, {dr.LABEL: "t1"})]
    assert client.containers.run_kwargs["volumes"] == {name: {"bind": "/home/agent/team", "mode": "rw"}}
    assert (["chown", "1000:1000", "/home/agent/team"], "0") in c.execs


def test_no_team_no_volume():
    client = FakeClient()
    c = dr.DockerRunner(client=client).create("abc", PROFILE)
    assert client.volumes.made == []
    assert "volumes" not in client.containers.run_kwargs
    assert all(cmd[0] != "chown" for cmd, _ in c.execs)


def test_destroy_removes_team_volume_and_ignores_in_use():
    client = FakeClient()
    name = dr.team_volume_name("t1")
    mounts = [{"Type": "volume", "Name": name, "Destination": "/home/agent/team"},
              {"Type": "volume", "Name": "other-volume", "Destination": "/x"}]
    client.containers.by_name[dr.container_name("w1")] = FakeContainer(dr.container_name("w1"), mounts)
    client.volumes.known[name] = FakeVolume(name, in_use=True, log=client.volumes.log)
    client.volumes.known["other-volume"] = FakeVolume("other-volume", log=client.volumes.log)
    dr.DockerRunner(client=client).destroy("w1")  # a teammate still uses it: no error, nothing removed
    assert client.volumes.log == []
    client.containers.by_name[dr.container_name("lead")] = FakeContainer(dr.container_name("lead"), mounts)
    client.volumes.known[name].in_use = False
    dr.DockerRunner(client=client).destroy("lead")  # the last member removes it, and only the team volume
    assert client.volumes.log == [("volume_removed", name)]


def test_remove_orphans_prunes_only_its_own_unused_volumes():
    client = FakeClient()
    dr.DockerRunner(client=client).remove_orphans(set())
    # Docker 23+ prunes only anonymous volumes unless "all" is set; team volumes are named
    assert client.volumes.pruned == [{"label": dr.LABEL, "all": "true"}]


def test_failed_container_start_removes_unused_team_volume():
    client = FakeClient()

    def refuse(**kw):
        raise APIError("no room", response=None, explanation="no room")

    client.containers.run = refuse
    with pytest.raises(APIError):
        dr.DockerRunner(client=client).create("abc", PROFILE, team="t1")
    assert client.volumes.log == [("volume_removed", dr.team_volume_name("t1"))]


def test_failed_container_start_keeps_volume_a_teammate_uses():
    client = FakeClient()
    name = dr.team_volume_name("t1")
    client.volumes.known[name] = FakeVolume(name, in_use=True, log=client.volumes.log)

    def refuse(**kw):
        raise APIError("no room", response=None, explanation="no room")

    client.containers.run = refuse
    with pytest.raises(APIError):
        dr.DockerRunner(client=client).create("abc", PROFILE, team="t1")
    assert client.volumes.log == []


class TeamRunner(FakeRunner):
    team_files: list[tuple[str, bytes]] = []

    def create(self, run_id, profile, locked=False, team=None):
        self.team = team
        return super().create(run_id, profile, locked)

    def iter_files(self, c, root):
        if root == dr.TEAM_DIR:
            self.log.append(("iter_files", root))
            for path, data in self.team_files:
                yield path, len(data), 0.0, io.BytesIO(data)
            return
        yield from super().iter_files(c, root)

    def list_names(self, c, root):
        if root == dr.TEAM_DIR:
            return [path for path, _ in self.team_files]
        return super().list_names(c, root)


def _team_sup(lead: bool):
    sup, runner, harness, uploads, sent, log = _make(outputs=[("a.txt", b"1")])
    sup.msg = sup.msg.model_copy(update={"team_id": "t1", "team_lead": lead})
    team = TeamRunner(log, outputs=[("a.txt", b"1")])
    team.team_files = [("plan.md", b"PLAN"), ("data/x.csv", b"1,2"), (".scrutifai-transfer/ab/x.txt", b"tmp")]
    sup.runner = team
    return sup, team, uploads


async def test_lead_uploads_team_folder_as_team_outputs():
    sup, runner, uploads = _team_sup(lead=True)
    await sup.start()
    assert runner.team == "t1"
    await sup.stop("user")
    assert uploads.files[("output", "a.txt")] == b"1"
    assert uploads.files[("output", "team/plan.md")] == b"PLAN"
    assert uploads.files[("output", "team/data/x.csv")] == b"1,2"
    assert not any(p.startswith("team/.scrutifai-transfer") for _k, p in uploads.files)


async def test_worker_does_not():
    sup, runner, uploads = _team_sup(lead=False)
    await sup.start()
    assert runner.team == "t1"
    await sup.stop("user")
    assert uploads.files[("output", "a.txt")] == b"1"
    assert not any(p.startswith("team/") for _k, p in uploads.files)


def test_start_message_team_fields_default_off():
    sup, *_ = _make()
    assert sup.msg.team_id is None and sup.msg.team_lead is False
    assert RUN


class StopSup:
    """A run supervisor reduced to what a stop needs: its team fields, finished, and a stop that takes `delay` s."""

    def __init__(self, run_id, team_id, lead, delay, order):
        self.run_id = run_id
        self.msg = SimpleNamespace(team_id=team_id, team_lead=lead)
        self.finished = False
        self.reported = False
        self.delay = delay
        self.order = order

    def note_stop(self):
        pass

    async def stop(self, reason):
        if self.finished:
            return
        self.order.append(("start", self.run_id))
        await asyncio.sleep(self.delay)
        self.finished = True
        self.order.append(("done", self.run_id))


def _team_agent(order, delays):
    from host_agent.main import HostAgent, _Run

    agent = HostAgent("h", "tok", "ws://cp", 4, 0, runner=None)
    sups = {
        "lead": StopSup("lead", "t1", True, 0, order),
        "w1": StopSup("w1", "t1", False, delays[0], order),
        "w2": StopSup("w2", "t1", False, delays[1], order),
        "other": StopSup("other", "t2", False, 0, order),
    }
    for k, s in sups.items():
        agent.runs[k] = _Run(s)
    return agent, sups


async def test_lead_stop_stops_its_workers_first_and_saves_team_folder_last():
    order: list = []
    agent, sups = _team_agent(order, (0.2, 0.1))
    assert (await agent.handle(StopRun(req_id="q", run_id="lead", reason="user").model_dump_json())).ok
    await _until(lambda: sups["lead"].finished)
    assert order.index(("start", "lead")) > max(order.index(("done", "w1")), order.index(("done", "w2")))
    assert not sups["other"].finished  # another team's run is left alone


async def test_lead_stop_waits_for_workers_only_so_long(monkeypatch):
    from host_agent import main

    monkeypatch.setattr(main, "TEAM_STOP_WAIT", 0.2)
    order: list = []
    agent, sups = _team_agent(order, (30, 0))
    assert (await agent.handle(StopRun(req_id="q", run_id="lead", reason="user").model_dump_json())).ok
    await _until(lambda: sups["lead"].finished)
    assert not sups["w1"].finished


async def test_worker_stop_stops_only_that_worker():
    order: list = []
    agent, sups = _team_agent(order, (0, 0))
    assert (await agent.handle(StopRun(req_id="q", run_id="w1", reason="user").model_dump_json())).ok
    await _until(lambda: sups["w1"].finished)
    await asyncio.sleep(0.05)
    assert not sups["lead"].finished and not sups["w2"].finished
