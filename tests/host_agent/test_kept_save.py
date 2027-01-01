"""Saving a kept run's files after its computer has gone without a clean stop (core.hostproto.SaveKept,
host_agent/docker_runner.py open_kept, host_agent/supervisor.py save_kept_files, host_agent/main.py _save_kept), and
the cleaned names in Save files now. Fake Docker clients, runners and uploaders only."""

import asyncio
import io
import json
import threading
import time

import pytest
from docker.errors import NotFound

from core.hostproto import Reply, RunEventMsg, SaveKept, parse
from host_agent import docker_runner as dr
from host_agent import main as main_mod
from host_agent.supervisor import RENAMED_MAX, SavedNames, save_kept_files
from tests.host_agent.test_save_now import _saved_events
from tests.host_agent.test_supervisor import Uploads, _make
from tests.host_agent.test_team_keep import Client, WatchRunner, WatchSup, _agent, _runner
from tests.host_agent.test_team_volume import PROFILE

RUN_ID = "abc"


# -- the reading container ---------------------------------------------------------------------------


def test_the_message_parses_and_an_older_host_would_call_it_bad():
    msg = parse(json.dumps({"type": "save_kept", "req_id": "r", "run_id": "abc", "team_id": "t1"}))
    assert isinstance(msg, SaveKept) and msg.team_lead is False and msg.output_limit_bytes is None


def test_the_kept_files_are_read_through_a_container_that_can_change_nothing():
    client = Client()
    r = _runner(client)
    r.create(RUN_ID, PROFILE, team="t1", keep=True)  # makes the kept home and shared volumes
    c = r.open_kept(RUN_ID, "t1")
    kw = client.runs[-1]
    assert c.name == dr.kept_reader_name(RUN_ID) != dr.container_name(RUN_ID)
    assert kw["volumes"] == {
        dr.home_volume_name(RUN_ID): {"bind": dr.KEPT_HOME, "mode": "ro"},
        dr.team_volume_name("t1"): {"bind": dr.KEPT_TEAM, "mode": "ro"},
    }
    assert kw["network_mode"] == "none" and kw["read_only"] is True and kw["cap_drop"] == ["ALL"]
    assert kw["user"] == "1000:1000" and kw["security_opt"] == ["no-new-privileges"]
    assert kw["labels"] == {dr.LABEL: RUN_ID}  # so the clean-up at the agent's next start removes one that was left
    assert "cap_add" not in kw and "network" not in kw
    r.close_kept(RUN_ID)
    assert c.removed
    r.close_kept(RUN_ID)  # nothing there any more: no error


def test_a_worker_reads_only_its_own_home_and_a_run_with_no_kept_home_is_not_found():
    client = Client()
    r = _runner(client)
    r.create(RUN_ID, PROFILE, team="t1", keep=True)
    r.open_kept(RUN_ID)
    assert client.runs[-1]["volumes"] == {dr.home_volume_name(RUN_ID): {"bind": dr.KEPT_HOME, "mode": "ro"}}
    with pytest.raises(NotFound):
        r.open_kept("other", "t1")
    assert r.has_kept_home(RUN_ID) and not r.has_kept_home("other")


def test_reading_never_removes_the_runs_own_container_or_a_volume():
    client = Client()
    r = _runner(client)
    own = r.create(RUN_ID, PROFILE, team="t1", keep=True)
    r.open_kept(RUN_ID, "t1")
    r.close_kept(RUN_ID)
    assert not own.removed and client.volumes.log == []


def test_list_names_gives_the_paths_as_the_tar_names_them():
    class C:
        def exec_run(self, cmd, **kw):
            self.cmd, self.kw = cmd, kw
            return type("R", (), {"output": (b"a.txt\0d/b:c.png\0\xff.bin\0", None)})()

    c = C()
    names = dr.DockerRunner(client=Client()).list_names(c, "/kept-home/output")
    assert c.cmd == ["find", "/kept-home/output", "-type", "f", "-printf", "%P\\0"] and c.kw["demux"] is True
    assert names[:2] == ["a.txt", "d/b:c.png"] and len(names) == 3


def test_list_names_does_not_wait_for_ever_for_docker():
    # Seen once on a real install: a stop saved two files, came to the first name with a colon, asked for the names
    # and never went on. Docker's call has no limit of time of its own, so the runner gives it one.
    held = threading.Event()

    class Silent:
        def exec_run(self, cmd, **kw):
            held.wait(30)
            raise RuntimeError("too late")

    runner = dr.DockerRunner(client=Client())
    began = time.monotonic()
    with pytest.raises(TimeoutError):
        runner.list_names(Silent(), "/home/agent/output", deadline_s=0.2)
    assert time.monotonic() - began < 5
    # the save goes on without the names: the cleaned names still do not write over each other
    names = SavedNames(lambda: runner.list_names(Silent(), "/home/agent/output", deadline_s=0.2))
    assert [names.of("shot 10:22.png"), names.of("shot 10?22.png")] == ["shot 10_22.png", "shot 10_22 (2).png"]
    held.set()


def test_list_names_passes_on_what_docker_raised():
    class Gone:
        def exec_run(self, cmd, **kw):
            raise NotFound("no such container")

    with pytest.raises(NotFound):
        dr.DockerRunner(client=Client()).list_names(Gone(), "/home/agent/output")


# -- the save ----------------------------------------------------------------------------------------


class KeptRunner:
    """A kept run's volumes as `open_kept` shows them."""

    def __init__(self, outputs=(), team=(), kept=True):
        self.outputs, self.team, self.kept = list(outputs), list(team), kept
        self.opened: list = []
        self.closed: list = []

    def has_kept_home(self, run_id):
        return self.kept and run_id == RUN_ID

    def open_kept(self, run_id, team=None):
        if not self.kept:
            raise NotFound("no volume")
        self.opened.append((run_id, team))
        return "reader"

    def close_kept(self, run_id):
        self.closed.append(run_id)

    def _files(self, root):
        return {f"{dr.KEPT_HOME}/output": self.outputs, dr.KEPT_TEAM: self.team}[root]

    def iter_files(self, c, root):
        assert c == "reader"
        for path, data in self._files(root):
            yield path, len(data), 0.0, io.BytesIO(data)

    def list_names(self, c, root):
        return [path for path, _ in self._files(root)]


def test_a_lead_saves_its_outputs_and_the_shared_folder_as_its_stop_would():
    runner = KeptRunner(
        outputs=[("report.txt", b"R"), ("Screenshot 10:22:33.png", b"PNG"), ("d/a\\b", b"x")],
        team=[("plan.md", b"PLAN"), ("final/a:b.txt", b"F"), (".scrutifai-transfer/ab/x", b"tmp")],
    )
    uploads = Uploads([])
    out = save_kept_files(runner, uploads, RUN_ID, "t1")
    assert uploads.files == {
        ("output", "report.txt"): b"R", ("output", "Screenshot 10_22_33.png"): b"PNG",
        ("output", "team/plan.md"): b"PLAN", ("output", "team/final/a_b.txt"): b"F",
    }
    assert out == {
        "files": 4, "bytes": 9, "skipped": 1,  # the name with a backslash stays refused
        "renamed": {"Screenshot 10:22:33.png": "Screenshot 10_22_33.png", "team/final/a:b.txt": "team/final/a_b.txt"},
    }
    assert runner.opened == [(RUN_ID, "t1")] and runner.closed == [RUN_ID]


def test_a_worker_saves_only_its_outputs_and_the_cap_holds():
    runner = KeptRunner(outputs=[("a.txt", b"1"), ("big.bin", b"x" * 50), ("c.txt", b"3")], team=[("plan.md", b"PLAN")])
    uploads = Uploads([])
    out = save_kept_files(runner, uploads, RUN_ID, None, cap=10)
    assert set(uploads.files) == {("output", "a.txt")}  # big.bin over the cap, c.txt after it, as in the stop
    assert out == {"files": 1, "bytes": 1, "skipped": 2, "renamed": {}}


def test_a_refused_upload_skips_that_file_and_the_reader_is_always_closed():
    runner = KeptRunner(outputs=[("a.txt", b"1"), ("bad.txt", b"2")])
    uploads = Uploads([])
    uploads.fail_paths = {"bad.txt"}
    assert save_kept_files(runner, uploads, RUN_ID, None)["skipped"] == 1
    runner.iter_files = lambda c, root: (_ for _ in ()).throw(RuntimeError("docker went away"))
    with pytest.raises(RuntimeError):
        save_kept_files(runner, uploads, RUN_ID, None)
    assert runner.closed == [RUN_ID, RUN_ID]


def test_two_kept_names_that_become_equal_do_not_write_over_each_other():
    runner = KeptRunner(outputs=[("a:b.txt", b"colon"), ("a_b.txt", b"plain")])
    uploads = Uploads([])
    out = save_kept_files(runner, uploads, RUN_ID, None)
    assert uploads.files == {("output", "a_b.txt"): b"plain", ("output", "a_b (2).txt"): b"colon"}
    assert out["renamed"] == {"a:b.txt": "a_b (2).txt"}


def test_an_event_names_a_limited_number_of_cleaned_files():
    names = SavedNames(lambda: [])
    for i in range(RENAMED_MAX + 5):
        names.of(f"f{i}:x")
    runner = KeptRunner(outputs=[(f"f{i}:x", b"1") for i in range(RENAMED_MAX + 5)])
    out = save_kept_files(runner, Uploads([]), RUN_ID, None)
    assert out["files"] == RENAMED_MAX + 5 and len(out["renamed"]) == RENAMED_MAX


def test_no_listing_still_gives_names_that_do_not_collide():
    def broken():
        raise RuntimeError("no listing")

    names = SavedNames(broken)
    assert [names.of("a:b"), names.of("a?b"), names.of("a:b"), names.of("ok")] == ["a_b", "a_b (2)", "a_b", "ok"]


# -- the host agent ----------------------------------------------------------------------------------


async def _answer(agent, msg) -> list:
    assert await agent.handle(msg.model_dump_json()) is None  # the Reply goes through the outbox
    out = [await asyncio.wait_for(agent.outbox.get(), 2)]
    if out[0].ok:
        out.append(await asyncio.wait_for(agent.outbox.get(), 2))
    return out


async def _answer_one(agent, msg) -> list:
    assert await agent.handle(msg.model_dump_json()) is None
    return [await asyncio.wait_for(agent.outbox.get(), 2)]


def _kept_agent(runner):
    agent = _agent(runner)
    agent.uploader = Uploads([])
    return agent


async def test_the_host_saves_a_kept_runs_files_and_says_when_it_is_done():
    runner = KeptRunner(outputs=[("report.txt", b"R")], team=[("plan.md", b"PLAN")])
    agent = _kept_agent(runner)
    reply, event = await _answer(agent, SaveKept(req_id="1", run_id=RUN_ID, team_id="t1", team_lead=True))
    assert reply == Reply(req_id="1", ok=True)
    assert isinstance(event, RunEventMsg) and event.run_id == RUN_ID and event.kind == "kept_saved"
    assert event.payload == {"files": 2, "bytes": 5, "skipped": 0, "renamed": {}}
    assert agent.uploader.files == {("output", "report.txt"): b"R", ("output", "team/plan.md"): b"PLAN"}
    assert not agent._kept_saving


async def test_a_worker_of_the_team_never_saves_the_shared_folder():
    runner = KeptRunner(outputs=[("w.txt", b"W")], team=[("plan.md", b"PLAN")])
    agent = _kept_agent(runner)
    await _answer(agent, SaveKept(req_id="1", run_id=RUN_ID, team_id="t1"))
    assert runner.opened == [(RUN_ID, None)] and set(agent.uploader.files) == {("output", "w.txt")}


async def test_a_run_with_no_kept_home_is_answered_not_kept():
    agent = _kept_agent(KeptRunner(kept=False))
    [reply] = await _answer(agent, SaveKept(req_id="1", run_id=RUN_ID, team_id="t1"))
    assert reply == Reply(req_id="1", ok=False, error="not kept")
    assert not agent.outbox._items


async def test_a_run_that_is_still_on_the_host_is_refused():
    runner = KeptRunner(outputs=[("a.txt", b"1")])
    agent = _kept_agent(runner)
    agent.runs[RUN_ID] = main_mod._Run(WatchSup(RUN_ID, True))
    [reply] = await _answer(agent, SaveKept(req_id="1", run_id=RUN_ID, team_id="t1"))
    assert not reply.ok and reply.error.startswith("this computer is still")
    assert runner.opened == []


async def test_a_save_that_breaks_says_so_in_its_event():
    runner = KeptRunner(outputs=[("a.txt", b"1")])
    runner.open_kept = lambda run_id, team=None: (_ for _ in ()).throw(RuntimeError("docker went away"))
    agent = _kept_agent(runner)
    reply, event = await _answer(agent, SaveKept(req_id="1", run_id=RUN_ID, team_id="t1"))
    assert reply.ok and event.kind == "kept_saved" and event.payload == {"error": "RuntimeError: docker went away"}


async def test_a_save_in_which_no_file_got_through_is_not_called_saved():
    runner = KeptRunner(outputs=[("a.txt", b"1"), ("b.txt", b"2")])
    agent = _kept_agent(runner)
    agent.uploader.fail_paths = {"a.txt", "b.txt"}
    reply, event = await _answer(agent, SaveKept(req_id="1", run_id=RUN_ID, team_id="t1"))
    assert reply.ok and event.payload == {"error": "no file could be saved", "skipped": 2}
    # an empty output folder is saved: there was nothing to lose
    agent = _kept_agent(KeptRunner())
    reply, event = await _answer(agent, SaveKept(req_id="2", run_id=RUN_ID, team_id="t1"))
    assert event.payload == {"files": 0, "bytes": 0, "skipped": 0, "renamed": {}}


async def test_a_runner_that_cannot_look_answers_with_the_error_and_nothing_raises():
    agent = _kept_agent(WatchRunner({}))  # no has_kept_home
    [reply] = await _answer(agent, SaveKept(req_id="1", run_id="abc", team_id="t1"))
    assert not reply.ok and "has_kept_home" in reply.error and not agent._kept_saving


async def test_a_second_ask_while_one_save_runs_starts_nothing():
    runner = KeptRunner(outputs=[("a.txt", b"1")])
    agent = _kept_agent(runner)
    agent._kept_saving.add(RUN_ID)
    [reply] = await _answer_one(agent, SaveKept(req_id="2", run_id=RUN_ID, team_id="t1"))
    assert reply.ok and runner.opened == [] and agent._kept_saving == {RUN_ID}


# -- Save files now ----------------------------------------------------------------------------------


async def test_save_files_now_saves_a_cleaned_name_and_names_it_in_its_event():
    sup, runner, harness, uploads, sent, log = _make(outputs=[("a.txt", b"1"), ("shot 10:22.png", b"22"), ("shot 10_22.png", b"3")])
    await sup.start()
    await sup.save_files()
    assert uploads.files[("live_copy", "shot 10_22.png")] == b"3"
    assert uploads.files[("live_copy", "shot 10_22 (2).png")] == b"22"
    assert _saved_events(sent) == [{
        "files": 3, "bytes": 4, "skipped": 0, "stopped": False, "renamed": {"shot 10:22.png": "shot 10_22 (2).png"},
    }]
    await sup.stop("user")


def test_one_file_of_save_now_has_its_cleaned_name():
    sup, *_ = _make()
    assert sup.live_copy_name("/home/agent/output/shot 10:22.png") == "shot 10_22.png"
    assert sup.live_copy_name("/home/agent/output/d/CON") == "d/_CON"
    assert sup.live_copy_name("/home/agent/output/a\\b") is None
