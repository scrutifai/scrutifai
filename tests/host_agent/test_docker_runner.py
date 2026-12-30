"""DockerRunner against the real scrutifai-desktop:v1 image. Run with `pytest -m docker`."""

import subprocess
import time
import uuid
from pathlib import Path

import docker
import pytest

import core.slots  # noqa: F401  (registers options)
from core.registry import get
from host_agent.docker_runner import EGRESS, HOST_AGENT, LABEL, DockerRunner

pytestmark = pytest.mark.docker

COMPOSE = Path(__file__).resolve().parents[2] / "deploy" / "host" / "docker-compose.yml"


def _labeled(client) -> tuple[list, list]:
    return (
        client.containers.list(all=True, filters={"label": LABEL}),
        client.networks.list(filters={"label": LABEL}),
    )


def _rid() -> str:
    return f"t9-{uuid.uuid4().hex[:8]}"


@pytest.fixture
def runner():
    r = DockerRunner(wsl_gpu=False)
    created: list[str] = []
    r.created = created
    yield r
    for run_id in created:
        r.destroy(run_id)


def _create(r: DockerRunner, run_id: str):
    r.created.append(run_id)
    return r.create(run_id, get("hardware", "cpu"))


@pytest.fixture(scope="session")
def egress():
    """Start scrutifai-egress from deploy/host/docker-compose.yml if it is not running, and remove it after."""
    client = docker.from_env()

    def exists(name):
        try:
            return client.containers.get(name).status
        except docker.errors.NotFound:
            return None

    running = exists(EGRESS) == "running"
    agent_present = exists(HOST_AGENT) is not None
    compose = ["docker", "compose", "-f", str(COMPOSE)]
    if not running:
        subprocess.run([*compose, "up", "-d", "--no-build", EGRESS], check=True)
    yield
    if not running:
        if agent_present:
            subprocess.run([*compose, "rm", "-s", "-f", EGRESS], check=True)
        else:
            subprocess.run([*compose, "down"], check=True)  # also removes the compose network


def test_create_and_destroy(runner):
    run_id = _rid()
    c = _create(runner, run_id)
    c.reload()
    assert c.name == f"run-{run_id}"
    assert c.status == "running"
    hc = c.attrs["HostConfig"]
    assert hc["ReadonlyRootfs"] is True
    assert "no-new-privileges" in hc["SecurityOpt"]
    assert hc["PidsLimit"] == 4096
    assert hc["ShmSize"] == 2 * 1024**3
    assert hc["NanoCpus"] == 8 * 10**9
    assert hc["Memory"] == 8 * 1024**3
    assert set(hc["Tmpfs"]) == {"/tmp", "/home/agent", "/rec", "/login", "/downloads", "/tmp/.X11-unix"}
    assert all("noexec" in opts for opts in hc["Tmpfs"].values())
    assert c.attrs["Config"]["User"] == "1000:1000"
    assert c.labels[LABEL] == run_id
    net = runner.client.networks.get(f"runnet-{run_id}")
    assert net.attrs["Internal"] is True
    assert list(c.attrs["NetworkSettings"]["Networks"]) == [f"runnet-{run_id}"]
    assert runner.exec_wait(c, ["id", "-u"]) == (0, b"1000\n")

    runner.put_files(c, {"/home/agent/.config/x/y.json": b'{"a": 1}\n', "/home/agent/files/big.bin": bytes(range(256)) * 1000})
    assert runner.read_file(c, "/home/agent/.config/x/y.json") == b'{"a": 1}\n'
    assert runner.read_file(c, "/home/agent/files/big.bin") == bytes(range(256)) * 1000

    runner.exec_wait(c, ["bash", "-c", "mkdir -p ~/output/sub && printf hello > ~/output/hello.txt && printf yy > ~/output/sub/y.txt && ln -s /etc/passwd ~/output/link"])
    got = {path: (size, f.read()) for path, size, f in runner.iter_outputs(c)}
    assert got == {"hello.txt": (5, b"hello"), "sub/y.txt": (2, b"yy")}

    runner.destroy(run_id)
    containers, networks = _labeled(runner.client)
    assert [x.name for x in containers if x.labels[LABEL] == run_id] == []
    assert [x.name for x in networks if x.attrs["Labels"][LABEL] == run_id] == []


def test_put_stream_and_iter_files_mtimes(runner):
    """Inputs stream in across several exec pieces, and iter_files reports sub-second mtimes, so a file changed
    within the same second as the put time still counts as changed."""
    from host_agent.docker_runner import PUT_RAW_CHUNK

    c = _create(runner, _rid())
    big = bytes(range(256)) * (PUT_RAW_CHUNK // 128)  # two full pieces
    runner.put_stream(c, "/home/agent/files/in/a.bin", [b"ab", b"", big, b"z"])
    runner.put_stream(c, "/home/agent/files/empty.txt", [])
    code, out = runner.exec_wait(c, ["sh", "-c", "date +%s.%N"])
    put_at = float(out.decode())
    runner.exec_wait(c, ["sh", "-c", "printf new > /home/agent/files/in/new.txt"])
    code, out = runner.exec_wait(c, ["stat", "-c", "%.9Y", "/home/agent/files/in/new.txt"])
    new_mtime = float(out.decode())

    got = {p: (size, mtime, f.read()) for p, size, mtime, f in runner.iter_files(c, "/home/agent/files")}
    assert set(got) == {"in/a.bin", "empty.txt", "in/new.txt"}
    assert got["in/a.bin"][0] == len(big) + 3 and got["in/a.bin"][2] == b"ab" + big + b"z"
    assert got["empty.txt"][::2] == (0, b"")
    assert got["in/a.bin"][1] <= put_at < got["in/new.txt"][1]
    assert abs(got["in/new.txt"][1] - new_mtime) < 1e-3  # not truncated to whole seconds
    assert list(runner.iter_files(c, "/home/agent/nowhere")) == []


def test_destroy_twice_ok(runner):
    run_id = _rid()
    _create(runner, run_id)
    runner.destroy(run_id)
    runner.destroy(run_id)
    runner.destroy(_rid())  # never existed


def test_orphans_removed_on_startup(runner):
    a, b = _rid(), _rid()
    _create(runner, a)
    _create(runner, b)
    runner.remove_orphans(set())
    containers, networks = _labeled(runner.client)
    assert containers == [] and networks == []


def test_internal_network_no_direct_egress(runner, egress):
    c = _create(runner, _rid())
    net = runner.client.networks.get(f"runnet-{c.labels[LABEL]}")
    assert EGRESS in [x.name for x in net.containers]

    code, out = runner.exec_wait(c, ["curl", "-sS", "-m", "5", "--noproxy", "*", "https://example.com"])
    assert code != 0, out
    code, out = runner.exec_wait(c, ["curl", "-sS", "-m", "20", "-o", "/dev/null", "-w", "%{http_code}", "https://example.com"])
    assert (code, out) == (0, b"200")


def test_runs_cannot_reach_each_other_through_proxy(runner, egress):
    """Run A must not reach run B's ports through the shared egress proxy, by name or by address."""
    a = _create(runner, _rid())
    b_id = _rid()
    b = _create(runner, b_id)
    runner.put_files(b, {"/tmp/www/secret.txt": b"SECRET-OF-B\n"})
    runner.exec_detached(b, ["python3", "-m", "http.server", "4096", "--bind", "0.0.0.0", "--directory", "/tmp/www"])
    code, out = 1, b""
    for _ in range(50):  # B serves its own file
        code, out = runner.exec_wait(b, ["curl", "-sS", "-m", "2", "http://127.0.0.1:4096/secret.txt"])
        if code == 0:
            break
        time.sleep(0.2)
    assert (code, out) == (0, b"SECRET-OF-B\n")
    b.reload()
    b_ip = b.attrs["NetworkSettings"]["Networks"][f"runnet-{b_id}"]["IPAddress"]
    egress_ip = runner.client.containers.get(EGRESS).attrs["NetworkSettings"]["Networks"][f"runnet-{b_id}"]["IPAddress"]

    for url in (f"http://run-{b_id}:4096/secret.txt", f"http://{b_ip}:4096/secret.txt",
                f"https://run-{b_id}:4096/secret.txt", f"http://{egress_ip}:8080/", "http://scrutifai-egress:8080/",
                "http://host.docker.internal:5432/"):
        code, out = runner.exec_wait(a, ["curl", "-sS", "-m", "10", "-w", " %{http_code}", url])
        assert b"SECRET-OF-B" not in out, url
        assert not out.endswith(b" 200"), (url, out)
    # direct, without the proxy, B is not even resolvable from A
    code, out = runner.exec_wait(a, ["curl", "-sS", "-m", "5", "--noproxy", "*", f"http://run-{b_id}:4096/secret.txt"])
    assert code != 0 and b"SECRET-OF-B" not in out


def test_cannot_exec_from_home(runner):
    c = _create(runner, _rid())
    code, out = runner.exec_wait(c, ["bash", "-c", "cp /bin/true /home/agent/t && chmod +x /home/agent/t && /home/agent/t"])
    assert code == 126
    assert b"Permission denied" in out


def test_gpu_flags_only_with_wsl_gpu():
    gpu, cpu = get("hardware", "gpu"), get("hardware", "cpu")
    on = DockerRunner(client=object(), wsl_gpu=True)
    off = DockerRunner(client=object(), wsl_gpu=False)
    kw = on.run_kwargs("x", gpu)
    assert len(kw["device_requests"]) == 1
    assert kw["device_requests"][0]["Count"] == -1 and kw["device_requests"][0]["Capabilities"] == [["gpu"]]
    assert kw["volumes"] == {"/usr/lib/wsl": {"bind": "/usr/lib/wsl", "mode": "ro"}}
    # G7 (docs/superpowers/specs/2026-12-19-team-gpu-and-layouts-design.md): without GALLIUM_DRIVER, Mesa draws
    # OpenGL with llvmpipe on the CPU under Xvfb; d3d12 puts Blender's viewport on the GPU.
    assert kw["environment"] == {"LD_LIBRARY_PATH": "/usr/lib/wsl/lib", "GALLIUM_DRIVER": "d3d12", "NVIDIA_DRIVER_CAPABILITIES": "compute,utility,graphics"}
    for k in (on.run_kwargs("x", cpu), off.run_kwargs("x", gpu)):
        assert "device_requests" not in k and "volumes" not in k and "environment" not in k


def test_preferred_app_command_opens_window(runner):
    """The supervisor's launch and window wait, run for real: librecad shows a window within 60 s."""
    from core.slots.app_launch.apps import APPS
    from host_agent.supervisor import WINDOW_WAIT

    app = APPS["librecad"]
    c = _create(runner, _rid())
    runner.exec_detached(c, ["bash", "-c", 'exec "$@" >/tmp/app.log 2>&1', "app", *app.command])
    code, out = runner.exec_wait(c, [*WINDOW_WAIT, app.window])
    assert code == 0, runner.exec_wait(c, ["tail", "-n", "20", "/tmp/app.log"])[1].decode(errors="replace")


def test_write_back_old_dated_files(runner):
    """A file that keeps an old date (`cp -p`, an unpacked archive) is written back, an untouched input is not.
    Runs the real _put_inputs and _sync_user_files steps against a real container."""
    import threading

    from core.hostproto import StartRun
    from host_agent.supervisor import RunSupervisor

    run_id = _rid()
    msg = StartRun(
        req_id="q1", run_id=run_id, config={}, task_text="t", gateway_url="http://x", gateway_token="sgw_x",
        files=["in.txt"], output_limit_bytes=10**9,
    )
    uploaded: dict[str, bytes] = {}

    def uploader(rid, kind, path, fileobj, size):
        assert kind == "user_file"
        uploaded[path] = fileobj.read()

    sup = RunSupervisor(
        run_id, msg, runner, lambda cfg: None, None, uploader=uploader, downloader=lambda rid, path: iter([b"input"])
    )
    sup.container = _create(runner, run_id)
    sup._put_inputs()
    assert sup.files_at_start is not None and list(sup.files_at_start) == ["in.txt"]

    script = (
        "set -e; cd /home/agent/files; "
        "echo copied > /tmp/src.txt; touch -d @1000000000 /tmp/src.txt; cp -p /tmp/src.txt copied.txt; "
        "mkdir /tmp/pack; echo packed > /tmp/pack/packed.txt; touch -d @1000000000 /tmp/pack/packed.txt; "
        "tar -C /tmp -cf /tmp/p.tar pack; tar -xf /tmp/p.tar"
    )
    code, out = runner.exec_wait(sup.container, ["sh", "-c", script])
    assert code == 0, out

    assert sup._sync_user_files(uploader, threading.Event()) == []
    assert uploaded == {"copied.txt": b"copied\n", "pack/packed.txt": b"packed\n"}


def test_locked_sets_env_and_keeps_gpu_env():
    from core.registry import get
    gpu, cpu = get("hardware", "gpu"), get("hardware", "cpu")
    on = DockerRunner(client=object(), wsl_gpu=True)
    assert on.run_kwargs("x", gpu, locked=True)["environment"] == {
        "LD_LIBRARY_PATH": "/usr/lib/wsl/lib", "GALLIUM_DRIVER": "d3d12", "NVIDIA_DRIVER_CAPABILITIES": "compute,utility,graphics",
        "SCRUTIFAI_LOCKED": "1",
    }
    assert on.run_kwargs("x", cpu, locked=True)["environment"] == {"SCRUTIFAI_LOCKED": "1"}
    assert "environment" not in on.run_kwargs("x", cpu)


def test_cpu_limit_capped_at_host_cpus():
    class Client:
        def info(self):
            return {"NCPU": 4}

    cpu, gpu = get("hardware", "cpu"), get("hardware", "gpu")
    small = DockerRunner(client=Client())
    assert small.run_kwargs("x", cpu)["nano_cpus"] == 4_000_000_000
    assert small.run_kwargs("x", gpu)["nano_cpus"] == 4_000_000_000
    # Docker that cannot report its CPUs leaves the profile's limit alone.
    assert DockerRunner(client=object()).run_kwargs("x", cpu)["nano_cpus"] == int(cpu.cpus * 1_000_000_000)
