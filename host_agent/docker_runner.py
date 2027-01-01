"""Run containers on this host through the Docker SDK: one hardened desktop per run, on its own network.

`/home/agent` and `/tmp` are tmpfs mounts, and Docker's archive API (put_archive / get_archive) only sees
the container's root layer, not its mounts. Files therefore go in and out through `docker exec`.

Team saving (`keep`, core.hostproto.StartRun.keep_home, the open edition): /home/agent of a team member is a named
volume of its own (`home_volume_name`) in place of the tmpfs, and the team's shared volume is kept too. Both carry the
label KEPT (the team's id), not LABEL, so no stop, orphan sweep or start of this agent removes them: only
`remove_kept` does, when the team is deleted. A team that stopped in any way, an unclean end included, starts again
with the same run ids and finds its files (api/team_continue.py).

SCRUTIFAI_RUN_RUNTIME names the Docker runtime for CPU computers (`runsc` = gVisor on the Linux server). Under `runsc`
the /tmp and /home/agent tmpfs mounts lose `noexec`. Unset, computers run under Docker's default runtime, and
SCRUTIFAI_RUN_NOEXEC alone says whether those mounts are noexec (`run_noexec`).
"""

import asyncio
import base64
import logging
import math
import os
import posixpath
import socket
import tarfile
import threading
import time
from collections.abc import Iterable, Iterator
from pathlib import Path
from typing import IO

import docker
from docker.errors import APIError, NotFound
from docker.models.containers import Container
from docker.types import DeviceRequest

from core.slots.hardware.profiles import HardwareProfile
from host_agent.snapshots import CopyResult

log = logging.getLogger(__name__)

IMAGE = os.environ.get("SCRUTIFAI_DESKTOP_IMAGE", "scrutifai-desktop:v1")
# The marker of this agent's run containers and networks. A second stack on the same Docker (the local prototype,
# docs/prototype.md) sets its own label and name prefix, so neither agent sees the other's runs as orphans, and its own
# egress and host agent container names. The defaults are production's.
LABEL = os.environ.get("SCRUTIFAI_RUN_LABEL") or "scrutifai.run"
NAME_PREFIX = os.environ.get("SCRUTIFAI_RUN_NAME_PREFIX", "")
EGRESS = os.environ.get("SCRUTIFAI_EGRESS_CONTAINER") or "scrutifai-egress"
HOST_AGENT = os.environ.get("SCRUTIFAI_HOST_AGENT_CONTAINER") or "scrutifai-host-agent"
# The desktop image sends all traffic to this name (images/linux-desktop-v1/Dockerfile). Another egress container is
# joined to the run network under it.
EGRESS_ALIAS = "scrutifai-egress"
RUNTIME = os.environ.get("SCRUTIFAI_RUN_RUNTIME", "").strip()
# Every capability is dropped but CHOWN: the only root exec is the team folder's chown (create()).
CAP_ADD = ["CHOWN"]
OUTPUT_DIR = "/home/agent/output"
TEAM_DIR = "/home/agent/team"  # an agent team's shared folder: one volume, mounted in every member's container
HOME_DIR = "/home/agent"
# Team saving: the label of a kept volume (its value is the team's id), and on a member's home volume the run's id.
KEPT = f"{LABEL}.kept"
KEPT_RUN = f"{LABEL}.kept.run"
# Where `open_kept` shows a kept run's home and its team's shared folder, read-only, after the computer has gone.
KEPT_HOME = "/kept-home"
KEPT_TEAM = "/kept-team"
KEPT_READ_SECONDS = 6 * 3600  # the reading container ends by itself after this long, whatever happens to this agent
LIST_NAMES_SECONDS = 30  # a save waits no longer than this for the names of the files (`list_names`)
# A kept home that ended without a clean stop may hold the locks of programs that are no longer running. A browser
# that finds its lock says the profile is in use on another computer. Removed once, before anything is opened.
STALE_LOCKS = (
    "rm -f /home/agent/.config/chromium/Singleton* /home/agent/.config/google-chrome/Singleton* "
    "/home/agent/.mozilla/firefox/*/lock /home/agent/.mozilla/firefox/*/.parentlock 2>/dev/null; true"
)
# The private login window (images/linux-desktop-v1/login.py) runs as uid 1002. /login holds its browser's profile, so
# no other user may enter it. /downloads is what the agent may read of it. The X socket folder belongs to root: the
# agent made it before, and could put a screen of its own in place of the private one.
LOGIN_TMPFS = {
    "/login": "rw,noexec,size=1g,uid=1002,gid=1002,mode=0700",
    "/downloads": "rw,noexec,size=1g,uid=1002,gid=1002,mode=0755",
    "/tmp/.X11-unix": "rw,noexec,size=1m,mode=1777",
}
PREVIEW_DIR = "/tmp/preview/out"  # host_agent/preview/preview.py writes here
REC_SIZE = "2g"  # the size of /rec, the screen recording's own tmpfs. Like every tmpfs it counts as the computer's memory
READY_FILE = "/tmp/desktop-ready"
READY_SECONDS = 60
# Base64 text per exec argument. Linux caps one argument at 128 KiB.
PUT_CHUNK = 96 * 1024
PUT_RAW_CHUNK = PUT_CHUNK // 4 * 3  # raw bytes whose base64 is PUT_CHUNK long
STDIN_READ = 64 * 1024
STDIN_EXIT_SECONDS = 60  # exec_stdin waits this long for the command to end once its stdin is closed


def run_noexec(env) -> bool:
    """SCRUTIFAI_RUN_NOEXEC: whether a run's /tmp and /home/agent are mounted noexec, so that nothing saved there can
    be run as a program. On unless the value is 0, false, no or off. The hosted service keeps it on; the open
    edition's install sets 0 (the computer is the owner's own).

    It does not cover a team's shared folder (TEAM_DIR): that is a Docker volume mounted over /home/agent, and a
    volume allows programs whatever this is set to."""
    return str(env.get("SCRUTIFAI_RUN_NOEXEC", "")).strip().lower() not in ("0", "false", "no", "off")


EMPTY_MD5 = "d41d8cd98f00b204e9800998ecf8427e"  # md5 of no bytes


async def unframe(reader) -> bytes:
    """The next piece of a command's stdout from an exec's connection (`exec_socket`), or b"" at its end. Docker sends
    frames: the stream's number (2 is stderr, skipped here), three zero bytes, the length in four bytes, the data."""
    while True:
        try:
            head = await reader.readexactly(8)
            data = await reader.readexactly(int.from_bytes(head[4:], "big"))
        except (asyncio.IncompleteReadError, ConnectionError):
            return b""
        if head[0] == 1 and data:
            return data


def container_name(run_id: str) -> str:
    return f"{NAME_PREFIX}run-{run_id}"


def network_name(run_id: str) -> str:
    return f"{NAME_PREFIX}runnet-{run_id}"


def team_volume_name(team_id: str) -> str:
    return f"{NAME_PREFIX}team-{team_id}"


def kept_reader_name(run_id: str) -> str:
    """The container that only reads a kept run's files (`open_kept`). Never the run's own container name, so a
    start again of the run (`_remove_run`) and this reading do not take each other's container."""
    return f"{container_name(run_id)}-kept"


def home_volume_name(run_id: str) -> str:
    """A kept team member's own /home/agent (team saving)."""
    return f"{NAME_PREFIX}home-{run_id}"


class _ChunkReader:
    """A read()-able file over an iterator of byte chunks, for tarfile's stream mode."""

    def __init__(self, chunks: Iterable[bytes]):
        self._chunks = iter(chunks)
        self._buf = b""

    def read(self, n: int = -1) -> bytes:
        while n < 0 or len(self._buf) < n:
            try:
                self._buf += next(self._chunks)
            except StopIteration:
                break
        if n < 0:
            out, self._buf = self._buf, b""
        else:
            out, self._buf = self._buf[:n], self._buf[n:]
        return out


class DockerRunner:
    def __init__(self, client=None, wsl_gpu: bool = False, ready_seconds: float = READY_SECONDS, noexec: bool = True,
                 runtime: str = RUNTIME, rec_size: str = REC_SIZE):
        self.runtime = runtime
        self.rec_size = rec_size  # a test sets a small /rec to fill it quickly
        self.client = client if client is not None else docker.from_env()
        self.wsl_gpu = wsl_gpu
        self.noexec = noexec  # run_noexec(): /tmp and /home/agent of a run are noexec
        self.ready_seconds = ready_seconds
        self._host_cpus: int | None = None

    def host_cpus(self) -> int | None:
        """CPUs the Docker host has. Docker refuses a CPU limit above it. None when Docker cannot say."""
        if self._host_cpus is None:
            try:
                self._host_cpus = int(self.client.info()["NCPU"])
            except Exception:
                return None
        return self._host_cpus

    def host_memory(self) -> int | None:
        """Bytes of memory the Docker host has. None when Docker cannot say."""
        try:
            return int(self.client.info()["MemTotal"])
        except Exception:
            return None

    def check_runtime(self) -> None:
        """Raise when a runtime is set that Docker does not have."""
        if self.runtime and self.runtime not in (self.client.info().get("Runtimes") or {}):
            raise RuntimeError(f"Docker has no runtime {self.runtime!r}: install it or unset SCRUTIFAI_RUN_RUNTIME")

    # -- lifecycle ---------------------------------------------------------------------------------

    def run_kwargs(self, run_id: str, profile: HardwareProfile, locked: bool = False, team: str | None = None,
                   egress_ip: str | None = None, keep: bool = False) -> dict:
        # A profile asks for more CPUs than a small host has (8 on a 4-core server). Docker refuses that, so
        # the run gets every CPU the host has instead.
        cpus = profile.cpus
        host = self.host_cpus()
        if host:
            cpus = min(cpus, host)
        # A GPU computer keeps Docker's default runtime. A CPU computer under gVisor runs code from /tmp and
        # /home/agent: gVisor, not noexec, is its boundary.
        runsc = bool(self.runtime) and not profile.gpu and self.runtime == "runsc"
        # Docker adds noexec,nosuid,nodev to every --tmpfs; only an explicit `exec` lifts noexec (suid and dev stay off).
        # /tmp and /home/agent are noexec while `self.noexec` is on (the hosted service), except under gVisor. With it
        # off (the open edition's install) they always say `exec`. /rec (the screen recording) is always noexec.
        work = "noexec" if self.noexec and not runsc else "exec"
        kw = dict(
            image=IMAGE,
            name=container_name(run_id),
            detach=True,
            labels={LABEL: run_id},
            network=network_name(run_id),
            user="1000:1000",
            read_only=True,
            # mode=0711: without it Docker gives the tmpfs the image's 0700, and root (no DAC_OVERRIDE under cap_drop
            # ALL) cannot reach TEAM_DIR for the chown in create(). 0711 lets root pass without listing the home.
            tmpfs={"/tmp": f"rw,{work},size=2g", "/home/agent": f"rw,{work},size=8g,uid=1000,mode=0711",
                   "/rec": f"rw,noexec,size={self.rec_size},uid=1001,mode=0700", **LOGIN_TMPFS},
            security_opt=["no-new-privileges"],
            cap_drop=["ALL"],
            cap_add=CAP_ADD,
            pids_limit=profile.pids,
            shm_size="2g",
            nano_cpus=int(cpus * 1_000_000_000),
            mem_limit=profile.memory,
        )
        if self.runtime and not profile.gpu:
            kw["runtime"] = self.runtime
        if runsc and egress_ip:  # gVisor's network stack misses Docker's DNS redirect to 127.0.0.11: name the proxy here
            kw["extra_hosts"] = {EGRESS_ALIAS: egress_ip}
        if profile.gpu and self.wsl_gpu:
            # Under Docker Desktop on WSL2, Mesa's d3d12 driver draws OpenGL on the host GPU through
            # /dev/dxg and the WSL libraries. GALLIUM_DRIVER picks it: without it Mesa draws with llvmpipe on the CPU
            # under Xvfb. CUDA (nvidia-smi, libcuda, Blender Cycles) works through the same libraries (checked on the
            # owner's RTX 4070 laptop, docs/superpowers/plans/ws-i-report.md).
            kw["device_requests"] = [DeviceRequest(count=-1, capabilities=[["gpu"]])]
            kw["volumes"] = {"/usr/lib/wsl": {"bind": "/usr/lib/wsl", "mode": "ro"}}
            kw["environment"] = {
                "LD_LIBRARY_PATH": "/usr/lib/wsl/lib", "GALLIUM_DRIVER": "d3d12",
                "NVIDIA_DRIVER_CAPABILITIES": "compute,utility,graphics",
            }
        if locked:  # the desktop becomes view-only (entrypoint.sh)
            kw["environment"] = {**kw.get("environment", {}), "SCRUTIFAI_LOCKED": "1"}
        if team:  # mounted over the /home/agent tmpfs: Docker mounts the deeper path after it
            kw["volumes"] = {**kw.get("volumes", {}), team_volume_name(team): {"bind": TEAM_DIR, "mode": "rw"}}
        if team and keep:  # team saving: the member's own volume in place of the home tmpfs (a volume allows programs)
            kw["tmpfs"] = {path: opts for path, opts in kw["tmpfs"].items() if path != HOME_DIR}
            kw["volumes"] = {**kw["volumes"], home_volume_name(run_id): {"bind": HOME_DIR, "mode": "rw"}}
        return kw

    def create(self, run_id: str, profile: HardwareProfile, locked: bool = False, team: str | None = None,
               keep: bool = False) -> Container:
        """The run's network and container, once its desktop is ready. `team`: an agent team's id. Its volume is made
        (or found: every member uses the same one) and mounted at TEAM_DIR, then handed to the desktop user.
        `keep` (team saving, with `team`): /home/agent is this run's own kept volume, made or found, and the team's
        volume is kept too. What an unclean end left of this run (its stopped container, its network) is removed
        first, so the same run id can start again."""
        keep = bool(keep and team)
        if keep:
            self._remove_run(run_id)
            self.client.volumes.create(name=home_volume_name(run_id), labels={KEPT: team, KEPT_RUN: run_id})
            self.client.volumes.create(name=team_volume_name(team), labels={KEPT: team})
            self._prepare_home(run_id)
            volume = None  # kept whatever happens below
        else:
            volume = self.client.volumes.create(name=team_volume_name(team), labels={LABEL: team}) if team else None
        net = self.client.networks.create(network_name(run_id), driver="bridge", internal=True, labels={LABEL: run_id})
        for name in (EGRESS, HOST_AGENT):
            try:
                if name == EGRESS and name != EGRESS_ALIAS:
                    net.connect(name, aliases=[EGRESS_ALIAS])
                else:
                    net.connect(name)
            except NotFound:
                log.warning("container %s not found, run network %s has no %s", name, net.name, name)
        try:
            c = self.client.containers.run(**self.run_kwargs(run_id, profile, locked, team,
                                                             egress_ip=self._egress_ip(net.name), keep=keep))
        except Exception:
            if volume is not None:  # no container mounts it, so destroy() would never find it
                try:
                    volume.remove()
                except APIError:  # a teammate uses it
                    pass
            raise
        self._wait_ready(c)
        if team:  # a new volume belongs to root; the desktop runs as 1000. Root only for this one exec
            code, out = self.exec_wait(c, ["chown", "1000:1000", TEAM_DIR], user="0")
            if code != 0:
                raise RuntimeError(f"{c.name}: chown of {TEAM_DIR} exited {code}: {out.decode(errors='replace')[:300]}")
        if keep:
            self.exec_wait(c, ["sh", "-c", STALE_LOCKS])
        return c

    def _prepare_home(self, run_id: str) -> None:
        """Hand a kept home volume to the desktop user before the desktop starts in it. A new volume belongs to root,
        and the desktop's start script copies its settings into the home as user 1000. Mode 0711 as for the tmpfs
        (run_kwargs): root, with no DAC_OVERRIDE in the computer, must be able to pass through it to TEAM_DIR. A short
        container of its own, with no network, that is gone when it ends."""
        self.client.containers.run(
            image=IMAGE, entrypoint=["sh", "-c"], command=[f"chown 1000:1000 {HOME_DIR} && chmod 0711 {HOME_DIR}"],
            user="0:0", network_mode="none", remove=True, read_only=True, labels={LABEL: run_id},
            security_opt=["no-new-privileges"], cap_drop=["ALL"], cap_add=["CHOWN", "FOWNER", "DAC_OVERRIDE"],
            volumes={home_volume_name(run_id): {"bind": HOME_DIR, "mode": "rw"}},
        )

    def _remove_run(self, run_id: str) -> None:
        """Remove the run's container and network if they are still there. No volume is touched. Never raises."""
        try:
            self.client.containers.get(container_name(run_id)).remove(force=True)
        except NotFound:
            pass
        except APIError as e:
            log.warning("removing container %s: %s", container_name(run_id), e)
        try:
            nets = self.client.networks.list(names=[network_name(run_id)])
        except APIError as e:
            log.warning("listing network %s: %s", network_name(run_id), e)
            return
        for net in nets or []:
            if net.name == network_name(run_id):  # `names` matches substrings
                self._remove_network(net)

    def is_up(self, c: Container) -> bool:
        """Whether the computer's container is still running. False once it was killed, ran out of memory or was
        removed. A Docker error counts as up: only a clear answer ends a run."""
        try:
            c.reload()
        except NotFound:
            return False
        except Exception:  # noqa: BLE001
            return True
        return c.status == "running"

    # -- team saving -------------------------------------------------------------------------------

    def kept_volumes(self, team_id: str | None = None) -> dict:
        """The kept volumes of one team, or of every team: {team id: {"shared": whether its shared folder is kept,
        "shared_bytes", "homes": {run id: bytes}}}. A size is None when Docker did not tell it."""
        vols = self.client.volumes.list(filters={"label": f"{KEPT}={team_id}" if team_id else KEPT})
        sizes = self._volume_sizes() if vols else {}
        out: dict = {}
        for v in vols:
            labels = (getattr(v, "attrs", None) or {}).get("Labels") or {}
            team = labels.get(KEPT)
            if not team:
                continue
            entry = out.setdefault(team, {"shared": False, "shared_bytes": None, "homes": {}})
            run = labels.get(KEPT_RUN)
            if run:
                entry["homes"][run] = sizes.get(v.name)
            else:
                entry["shared"], entry["shared_bytes"] = True, sizes.get(v.name)
        return out

    def _volume_sizes(self) -> dict[str, int]:
        """Bytes each Docker volume holds, by name. Empty when Docker cannot say."""
        try:
            api = self.client.api
            try:  # volumes only (Docker 23+): the full report also measures every image and container
                data = api._result(api._get(api._url("/system/df"), params={"type": "volume"}), True)
            except Exception:  # noqa: BLE001
                data = self.client.df()
        except Exception as e:  # noqa: BLE001
            log.warning("reading volume sizes: %s", e)
            return {}
        out = {}
        for v in (data or {}).get("Volumes") or []:
            size = (v.get("UsageData") or {}).get("Size")
            if isinstance(size, int) and size >= 0:
                out[v.get("Name")] = size
        return out

    def has_kept_home(self, run_id: str) -> bool:
        """Whether this host keeps a home folder for the run (nothing is measured, unlike `kept_volumes`)."""
        try:
            self.client.volumes.get(home_volume_name(run_id))
            return True
        except NotFound:
            return False

    def open_kept(self, run_id: str, team: str | None = None) -> Container:
        """A short container that only reads the files a kept run left, after its computer has gone (an unclean end):
        the run's home volume at KEPT_HOME and, with `team`, the team's shared volume at KEPT_TEAM, both read-only. No
        network, no capability, the desktop user. Raises NotFound when no home is kept for the run. End it with
        `close_kept`. It carries LABEL, so the clean-up at this agent's next start removes one that was left."""
        self.client.volumes.get(home_volume_name(run_id))  # NotFound: nothing is kept for this run
        volumes = {home_volume_name(run_id): {"bind": KEPT_HOME, "mode": "ro"}}
        if team:
            try:
                self.client.volumes.get(team_volume_name(team))
                volumes[team_volume_name(team)] = {"bind": KEPT_TEAM, "mode": "ro"}
            except NotFound:
                pass
        self.close_kept(run_id)
        return self.client.containers.run(
            image=IMAGE, name=kept_reader_name(run_id), entrypoint=["sleep"], command=[str(KEPT_READ_SECONDS)],
            detach=True, user="1000:1000", network_mode="none", read_only=True, labels={LABEL: run_id},
            security_opt=["no-new-privileges"], cap_drop=["ALL"], volumes=volumes,
        )

    def close_kept(self, run_id: str) -> None:
        """Remove the reading container of `open_kept`, if there is one. No volume is touched. Never raises."""
        try:
            self.client.containers.get(kept_reader_name(run_id)).remove(force=True)
        except NotFound:
            pass
        except APIError as e:
            log.warning("removing container %s: %s", kept_reader_name(run_id), e)

    def remove_kept(self, team_id: str) -> list[str]:
        """Delete the kept volumes of a team (the team was deleted). Returns their names. Raises when a computer still
        uses one: the team must be stopped first."""
        removed = []
        for v in self.client.volumes.list(filters={"label": f"{KEPT}={team_id}"}):
            labels = (getattr(v, "attrs", None) or {}).get("Labels") or {}
            if labels.get(KEPT) != team_id:
                continue
            try:
                v.remove()
            except NotFound:
                continue
            except APIError as e:
                raise RuntimeError(f"a computer of this team still uses its files: {e.explanation or e}") from None
            removed.append(v.name)
            log.info("removed kept volume %s", v.name)
        return removed

    def _egress_ip(self, network: str) -> str | None:
        """The egress container's address on a run network, or None when it is not joined to it."""
        try:
            e = self.client.containers.get(EGRESS)
        except NotFound:
            return None
        return ((e.attrs.get("NetworkSettings") or {}).get("Networks") or {}).get(network, {}).get("IPAddress") or None

    def _wait_ready(self, c: Container) -> None:
        deadline = time.monotonic() + self.ready_seconds
        while True:
            if c.exec_run(["test", "-f", READY_FILE]).exit_code == 0:
                return
            c.reload()
            if c.status != "running":
                tail = c.logs(tail=20).decode(errors="replace")
                raise RuntimeError(f"{c.name} exited before the desktop was ready: {tail}")
            if time.monotonic() > deadline:
                raise TimeoutError(f"{c.name}: no {READY_FILE} after {self.ready_seconds} s")
            time.sleep(0.5)

    def destroy(self, run_id: str) -> None:
        """Remove the run's container and network, and its team's volume once no teammate uses it. Never raises."""
        team_volumes: list[str] = []
        try:
            c = self.client.containers.get(container_name(run_id))
            team_volumes = [
                m["Name"] for m in (c.attrs.get("Mounts") or [])
                if m.get("Type") == "volume" and str(m.get("Name", "")).startswith(team_volume_name(""))
            ]
            c.remove(force=True)
        except NotFound:
            pass
        except APIError as e:
            log.warning("removing container %s: %s", container_name(run_id), e)
        for name in team_volumes:
            try:
                volume = self.client.volumes.get(name)
                if KEPT in ((getattr(volume, "attrs", None) or {}).get("Labels") or {}):
                    continue  # team saving: kept until the team is deleted (remove_kept)
                volume.remove()
                log.info("removed team volume %s", name)
            except NotFound:
                pass
            except APIError as e:  # a teammate's container still has it: the last one to go removes it
                log.info("team volume %s kept: %s", name, e)
        try:
            nets = self.client.networks.list(names=[network_name(run_id)])
        except APIError as e:
            log.warning("listing network %s: %s", network_name(run_id), e)
            return
        for net in nets:
            if net.name == network_name(run_id):  # `names` matches substrings
                self._remove_network(net)

    def _remove_network(self, net) -> None:
        try:
            net.reload()
            for c in net.containers:
                try:
                    net.disconnect(c, force=True)
                except (NotFound, APIError):
                    pass
            net.remove()
        except NotFound:
            pass
        except APIError as e:
            log.warning("removing network %s: %s", net.name, e)

    def remove_orphans(self, keep: set[str]) -> None:
        """Remove every container and network with this agent's LABEL whose run is not in `keep`."""
        for c in self.client.containers.list(all=True, filters={"label": LABEL}):
            if c.labels.get(LABEL) not in keep:
                log.info("removing orphan container %s", c.name)
                try:
                    c.remove(force=True)
                except NotFound:
                    pass
                except APIError as e:  # e.g. 409 removal already in progress
                    log.warning("removing orphan container %s: %s", c.name, e)
        for net in self.client.networks.list(filters={"label": LABEL}):
            if (net.attrs.get("Labels") or {}).get(LABEL) not in keep:
                log.info("removing orphan network %s", net.name)
                self._remove_network(net)
        try:  # team volumes no container uses any more (a volume in use is never pruned)
            self.client.volumes.prune(filters={"label": LABEL, "all": "true"})  # Docker 23+: named ones need "all"
        except APIError as e:
            log.warning("pruning team volumes: %s", e)

    # -- exec and files ----------------------------------------------------------------------------

    def exec_detached(self, c: Container, cmd: list[str]) -> None:
        c.exec_run(cmd, detach=True, workdir="/home/agent")

    def exec_wait(
        self, c: Container, cmd: list[str], user: str = "", workdir: str = "/home/agent"
    ) -> tuple[int, bytes]:
        """Run `cmd` to completion. Returns the exit code and stdout plus stderr. An empty `user` is the
        container's own user (the agent)."""
        r = c.exec_run(cmd, workdir=workdir, user=user)
        return r.exit_code, r.output

    def cpu_sample(self, c: Container) -> tuple[float, float] | None:
        """(total CPU seconds the computer has used, its CPU limit), or None when either cannot be read."""
        try:
            used = c.stats(stream=False, one_shot=True)["cpu_stats"]["cpu_usage"]["total_usage"] / 1e9
            limit = c.attrs["HostConfig"]["NanoCpus"] / 1e9
        except Exception:  # noqa: BLE001  (a sample that cannot be read is skipped)
            return None
        return (used, limit) if limit > 0 else None

    def screen_hash(self, c: Container) -> str | None:
        """An md5 of the computer's screen, taken the way the desktop's own screenshot tool takes it (ImageMagick
        `import` of the root window on the image's DISPLAY, as the agent user). None when it cannot be read."""
        try:
            code, out = self.exec_wait(c, ["sh", "-c", "/usr/bin/import -silent -window root -depth 8 rgb:- | md5sum"])
        except Exception:  # noqa: BLE001
            return None
        h = out.decode(errors="replace").strip()[:32]
        # sh has no pipefail: a failed `import` leaves md5sum with empty input, which must not read as a still screen
        if code != 0 or h == EMPTY_MD5 or len(h) != 32 or not all(ch in "0123456789abcdef" for ch in h):
            return None
        return h

    def put_files(self, c: Container, files: dict[str, bytes]) -> None:
        """Write files (absolute paths) owned by the desktop user. Parent folders are created."""
        for path, data in files.items():
            self.put_stream(c, path, [data])

    def put_stream(self, c: Container, path: str, chunks: Iterable[bytes]) -> None:
        """Write the byte chunks as one file (absolute path) owned by the desktop user, creating parent folders.
        The file is created (or emptied) first, so an empty stream leaves an empty file."""
        if not posixpath.isabs(path):
            raise ValueError(f"put_stream needs an absolute path: {path}")

        def pieces() -> Iterator[bytes]:
            buf = bytearray()
            for chunk in chunks:
                buf += chunk
                start = 0
                while len(buf) - start >= PUT_RAW_CHUNK:
                    yield bytes(buf[start : start + PUT_RAW_CHUNK])
                    start += PUT_RAW_CHUNK
                del buf[:start]
            yield bytes(buf)

        for i, piece in enumerate(pieces()):
            if i > 0 and not piece:
                continue
            op = ">" if i == 0 else ">>"
            script = f'mkdir -p "$(dirname "$1")" && printf %s "$2" | base64 -d {op} "$1"'
            code, out = self.exec_wait(c, ["sh", "-c", script, "put", path, base64.b64encode(piece).decode()])
            if code != 0:
                raise RuntimeError(f"writing {path} failed ({code}): {out.decode(errors='replace')[:300]}")

    def read_file(self, c: Container, path: str) -> bytes:
        r = c.exec_run(["cat", "--", path], demux=True)
        out, err = r.output
        if r.exit_code != 0:
            raise FileNotFoundError(f"{path}: {(err or b'').decode(errors='replace')[:300]}")
        return out or b""

    def iter_tar(
        self, c: Container, parent: str, names: list[str], user: str = ""
    ) -> Iterator[tuple[str, int, IO]]:
        """Stream `tar -c -C parent names...` and yield (path, size, file) for each regular file.

        Each file must be read before the next one is requested. Links and special files are skipped.
        Missing names yield nothing.
        """
        for path, size, _mtime, f in self._iter_tar(c, parent, names, user):
            yield path, size, f

    def _iter_tar(
        self, c: Container, parent: str, names: list[str], user: str = ""
    ) -> Iterator[tuple[str, int, float, IO]]:
        """`iter_tar` with each file's mtime. The pax format keeps sub-second mtimes."""
        api = self.client.api
        cmd = ["tar", "-c", "--format=posix", "-C", parent, "--", *names]
        exec_id = api.exec_create(c.id, cmd, stdout=True, stderr=True, user=user)["Id"]
        frames = api.exec_start(exec_id, stream=True, demux=True)
        reader = _ChunkReader(out for out, _err in frames if out)
        try:
            tar = tarfile.open(fileobj=reader, mode="r|")
        except tarfile.ReadError:
            return  # tar wrote nothing: none of the names exist
        with tar:
            for m in tar:
                if m.isfile():
                    yield m.name, m.size, float(m.mtime), tar.extractfile(m)
        code = api.exec_inspect(exec_id).get("ExitCode")
        if code:
            log.warning("tar of %s %s in %s exited %s", parent, names, c.name, code)

    def exec_to_file(
        self, c: Container, cmd: list[str], dest: Path, deadline_s: float, ok_codes: frozenset[int] = frozenset({0}),
        user: str = "",
    ) -> CopyResult:
        """Run `cmd` and stream its stdout into `dest`. OK when it exits with a code in `ok_codes`. TIMEOUT once
        `deadline_s` has passed: the command runs under `timeout`, so one that stops writing is killed then, and its
        exit code does not count. FAILED on any other exit code. A Docker error raises. Unless OK, `dest` is deleted.
        An empty `user` is the container's own user (the agent)."""
        api = self.client.api
        deadline = time.monotonic() + deadline_s
        limited = ["timeout", "-s", "KILL", str(max(1, math.ceil(deadline_s))), *cmd]
        result = CopyResult.FAILED
        try:
            exec_id = api.exec_create(c.id, limited, stdout=True, stderr=True, user=user)["Id"]
            err = b""
            with open(dest, "wb") as f:
                for out, e in api.exec_start(exec_id, stream=True, demux=True):
                    if out:
                        f.write(out)
                    if e:
                        err = (err + e)[-300:]
                    if time.monotonic() > deadline:
                        break
            if time.monotonic() > deadline:  # cut short here, or the stream ended because `timeout` killed it
                log.warning("%s in %s passed its %s s deadline", cmd[:3], c.name, deadline_s)
                result = CopyResult.TIMEOUT
                return result
            code = api.exec_inspect(exec_id).get("ExitCode")
            if code in ok_codes:
                if code:
                    log.info("%s in %s exited %s, accepted: %s", cmd[:3], c.name, code, err.decode(errors="replace"))
                result = CopyResult.OK
            else:
                log.warning("%s in %s exited %s: %s", cmd[:3], c.name, code, err.decode(errors="replace"))
            return result
        finally:
            if result != CopyResult.OK:
                dest.unlink(missing_ok=True)

    def exec_socket(self, c: Container, cmd: list[str], user: str) -> socket.socket:
        """Start `cmd` and return the socket to it: what is written is its stdin, and what is read are Docker's frames
        of its output (`unframe`). Closing the socket ends its stdin. Linux only (the host agent's own container)."""
        api = self.client.api
        exec_id = api.exec_create(c.id, cmd, stdin=True, stdout=True, stderr=True, user=user, workdir="/")["Id"]
        conn = api.exec_start(exec_id, socket=True)
        sock = getattr(conn, "_sock", conn)
        if not isinstance(sock, socket.socket):
            conn.close()
            raise RuntimeError("Docker gave no socket for the exec")
        own = socket.socket(fileno=os.dup(sock.fileno()))  # `conn` closes its own when it is collected
        conn.close()
        sock.close()
        return own

    def exec_stdin(self, c: Container, cmd: list[str], chunks: Iterable[bytes]) -> int:
        """Run `cmd` with the chunks as its stdin, close stdin, and return its exit code. A Docker error, or an
        error from `chunks`, raises.

        docker-py hands back the exec's raw connection: on Linux a SocketIO over a socket (`_sock`), on Docker
        Desktop for Windows a named pipe. A socket is half-closed and read to its end, which is the exec's end. A
        named pipe cannot be half-closed, so it is closed, and Docker closes the command's stdin when it sees that.
        Either way the exit code is then polled until the command has ended."""
        api = self.client.api
        exec_id = api.exec_create(c.id, cmd, stdin=True, stdout=True, stderr=True)["Id"]
        conn = api.exec_start(exec_id, socket=True)
        sock = getattr(conn, "_sock", conn)
        try:
            for chunk in chunks:
                if chunk:
                    sock.sendall(chunk)
            if isinstance(sock, socket.socket):
                sock.shutdown(socket.SHUT_WR)
                while sock.recv(STDIN_READ):  # the command's output (multiplexed frames), not needed
                    pass
        finally:
            sock.close()
            if conn is not sock:
                conn.close()
        deadline = time.monotonic() + STDIN_EXIT_SECONDS
        while True:
            info = api.exec_inspect(exec_id)
            if not info.get("Running") and info.get("ExitCode") is not None:
                return info["ExitCode"]
            if time.monotonic() > deadline:
                raise TimeoutError(f"{cmd[:3]} in {c.name} still running {STDIN_EXIT_SECONDS} s after its stdin closed")
            time.sleep(0.1)

    def iter_files(self, c: Container, root: str) -> Iterator[tuple[str, int, float, IO]]:
        """Every regular file under `root` as (path relative to root, size, mtime, file). A missing root
        yields nothing. Each file must be read before the next one is requested."""
        if self.exec_wait(c, ["test", "-d", root])[0] != 0:
            return
        for path, size, mtime, f in self._iter_tar(c, root, ["."]):
            yield (path[2:] if path.startswith("./") else path), size, mtime, f

    def list_names(self, c: Container, root: str, deadline_s: float = LIST_NAMES_SECONDS) -> list[str]:
        """The path of every regular file under `root`, relative to it, as `iter_files` names them. Nothing for a
        missing root. Names only: no file is read. Raises TimeoutError when Docker has not answered after
        `deadline_s`: Docker's own call waits for the end of the command's output with no limit of time, and it is
        made in the middle of a save (seen once: a stop that saved two files and then nothing more, until the host
        agent was started again). So the call is made apart, and the save goes on without the names."""
        got: list = []

        def ask() -> None:
            try:
                got.append(c.exec_run(["find", root, "-type", "f", "-printf", "%P\\0"], demux=True, workdir="/"))
            except BaseException as e:  # noqa: BLE001  (raised below, where the names were asked for)
                got.append(e)

        asker = threading.Thread(target=ask, name="list-names", daemon=True)
        asker.start()
        asker.join(deadline_s)
        if not got:
            raise TimeoutError(f"no list of the files under {root} after {deadline_s} s")
        r = got[0]
        if isinstance(r, BaseException):
            raise r
        out = (r.output[0] if isinstance(r.output, tuple) else r.output) or b""
        return [n.decode("utf-8", "surrogateescape") for n in out.split(b"\0") if n]

    def iter_previews(self, c: Container) -> Iterator[tuple[str, int, IO]]:
        """The preview files the preview script wrote, with paths relative to its out folder."""
        for path, size, _mtime, f in self.iter_files(c, PREVIEW_DIR):
            yield path, size, f

    def iter_outputs(self, c: Container) -> Iterator[tuple[str, int, IO]]:
        """The run's output files, with paths relative to /home/agent/output (as the agent named them)."""
        for path, size, _mtime, f in self.iter_files(c, OUTPUT_DIR):
            yield path, size, f
