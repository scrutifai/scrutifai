"""SCRUTIFAI_RUN_NOEXEC (host_agent/docker_runner.py): on by default, /tmp and /home/agent of a run's container are
mounted noexec, so nothing saved there can be run as a program. The open edition's install turns it off: the computer
is the owner's own. /rec (the screen recording) is noexec either way.

Docker mounts a tmpfs noexec unless its options say `exec` (checked on Docker 2026-12-22: `rw,size=16m` is still
noexec), so off means the word `exec`, not only a missing `noexec`. No Docker here: `run_kwargs` is read only."""

from pathlib import Path

import pytest

from core.registry import get
from host_agent import main as main_mod
from host_agent.docker_runner import DockerRunner, run_noexec

ROOT = Path(__file__).resolve().parents[2]
CPU = get("hardware", "cpu")


def _options(runner: DockerRunner) -> dict[str, list[str]]:
    return {path: opts.split(",") for path, opts in runner.run_kwargs("x", CPU)["tmpfs"].items()}


def test_noexec_is_on_by_default():
    opts = _options(DockerRunner(client=object()))
    assert set(opts) == {"/tmp", "/home/agent", "/rec", "/login", "/downloads", "/tmp/.X11-unix"}
    for path, words in opts.items():
        assert "noexec" in words and "exec" not in words, path


def test_noexec_off_lets_tmp_and_home_run_programs_and_keeps_rec_noexec():
    opts = _options(DockerRunner(client=object(), noexec=False))
    for path in ("/tmp", "/home/agent"):
        assert "exec" in opts[path] and "noexec" not in opts[path], path
    assert "noexec" in opts["/rec"] and "exec" not in opts["/rec"]


def test_rec_is_2g_and_the_recorders_own_unless_a_test_sets_its_size():
    assert _options(DockerRunner(client=object()))["/rec"] == ["rw", "noexec", "size=2g", "uid=1001", "mode=0700"]
    small = _options(DockerRunner(client=object(), rec_size="96m"))["/rec"]
    assert small == ["rw", "noexec", "size=96m", "uid=1001", "mode=0700"]


def test_noexec_off_changes_nothing_else():
    on, off = _options(DockerRunner(client=object())), _options(DockerRunner(client=object(), noexec=False))
    for path in ("/tmp", "/home/agent"):
        assert [w for w in on[path] if w != "noexec"] == [w for w in off[path] if w != "exec"]
    assert on["/rec"] == off["/rec"]


@pytest.mark.parametrize(
    ("value", "expected"),
    [(None, True), ("", True), ("1", True), ("true", True), ("on", True), ("0", False), ("false", False), ("False", False),
     ("no", False), ("off", False), (" 0 ", False)],
)
def test_the_env_value(value, expected):
    env = {} if value is None else {"SCRUTIFAI_RUN_NOEXEC": value}
    assert run_noexec(env) is expected


@pytest.mark.parametrize(("value", "expected"), [(None, True), ("0", False), ("1", True)])
def test_the_host_agent_passes_the_setting_to_its_runner(monkeypatch, tmp_path, value, expected):
    made = {}

    class Runner:
        def __init__(self, **kw):
            made.update(kw)

        def host_memory(self):
            return None

        def check_runtime(self):
            return None

    class Agent:
        def __init__(self, **kw):
            pass

        async def run_forever(self):
            return None

    for name, v in {"CONTROL_URL": "ws://x", "HOST_NAME": "h", "HOST_TOKEN": "t", "SNAPSHOT_DIR": str(tmp_path)}.items():
        monkeypatch.setenv(name, v)
    monkeypatch.delenv("SCRUTIFAI_RUN_NOEXEC", raising=False)
    if value is not None:
        monkeypatch.setenv("SCRUTIFAI_RUN_NOEXEC", value)
    monkeypatch.setattr(main_mod, "DockerRunner", Runner)
    monkeypatch.setattr(main_mod, "HostAgent", Agent)

    main_mod.main()

    assert made["noexec"] is expected


def _lines(rel: str) -> list[str]:
    return [line.strip() for line in (ROOT / rel).read_text(encoding="utf-8").splitlines()]


def test_the_compose_file_hands_the_setting_to_the_host_agent_and_defaults_to_on():
    assert "SCRUTIFAI_RUN_NOEXEC: ${SCRUTIFAI_RUN_NOEXEC:-1}" in _lines("deploy/host/docker-compose.yml")
