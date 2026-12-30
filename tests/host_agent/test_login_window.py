"""The private login window on the host (LoginWindow, host_agent/main.py and supervisor.py), without Docker. The window
itself (images/linux-desktop-v1/login.py) is tested against a real desktop in test_login_window_docker.py."""

import asyncio
import json
import socket

import pytest

import core.slots  # noqa: F401  (registers options)
from core.hostproto import LoginWindow, OpenTunnel, parse
from core.registry import get
from host_agent import supervisor as sup_mod
from host_agent.docker_runner import DockerRunner, unframe
from tests.host_agent.test_run_exec import Runner, _agent, _sup


def ok(**data) -> bytes:
    return b"a warning on stderr\n" + json.dumps({"ok": True, **data}).encode() + b"\n"


class LoginRunner(Runner):
    def exec_wait(self, c, cmd, user="", workdir="/home/agent"):
        self.user = user
        return super().exec_wait(c, cmd, user, workdir)


def test_messages_round_trip_and_the_tunnel_is_the_desktop_by_default():
    msg = parse(LoginWindow(req_id="q", run_id="r1", action="open", url="https://a.example/").model_dump_json())
    assert isinstance(msg, LoginWindow) and msg.url == "https://a.example/"
    assert parse(OpenTunnel(req_id="q", run_id="r1", tunnel_id="t").model_dump_json()).screen == "desktop"


async def test_open_runs_as_the_login_user_with_the_address_as_one_argument():
    runner = LoginRunner(out=ok())
    assert await _sup(runner).login_window("open", "https://a.example/?x=$(id)") == {}
    assert runner.calls == [["python3", "/opt/desk/login.py", "open", "https://a.example/?x=$(id)"]]
    assert runner.user == "1002:1002"


async def test_the_owner_may_sign_in_while_they_control_the_desktop_and_cancel_says_what_is_left():
    runner = LoginRunner(out=ok(shared=True))
    assert await _sup(runner, _takeover=True).login_window("cancel") == {"shared": True}
    assert runner.calls == [["python3", "/opt/desk/login.py", "cancel"]]


@pytest.mark.parametrize(
    ("code", "out", "why"),
    [
        (1, b'{"ok": false, "error": "no private screen could be made"}\n', "no private screen could be made"),
        (2, b"python3: can't open file", "from before the login window"),
        (0, b"nothing of use", "did not work"),
        (0, b"", "did not work"),
    ],
)
async def test_a_failure_is_refused_with_its_reason(code, out, why):
    with pytest.raises(sup_mod.ExecRefused, match=why):
        await _sup(LoginRunner(code=code, out=out)).login_window("open", "https://a.example/")


@pytest.mark.parametrize("state", [{"finished": True}, {"_stop_seen": True}, {"harness": None}])
async def test_no_login_window_on_a_computer_that_is_not_running(state):
    runner = LoginRunner(out=ok())
    with pytest.raises(sup_mod.ExecRefused):
        await _sup(runner, **state).login_window("open", "https://a.example/")
    assert runner.calls == []


async def test_the_host_agent_replies_when_it_is_done():
    agent = _agent(_sup(LoginRunner(out=ok(shared=False))))
    assert await agent.handle(LoginWindow(req_id="q1", run_id="r1", action="cancel").model_dump_json()) is None
    reply = await asyncio.wait_for(agent.outbox.get(), 2)
    assert reply.req_id == "q1" and reply.ok and reply.data == {"shared": False}
    await agent.handle(LoginWindow(req_id="q2", run_id="nope", action="share").model_dump_json())
    reply = await asyncio.wait_for(agent.outbox.get(), 2)
    assert not reply.ok and reply.error == "unknown run"


async def test_the_login_tunnel_never_opens_the_desktops_port(monkeypatch):
    """The private screen is reached through the login user's exec. When that fails the tunnel is refused: the agent's
    desktop is never shown in its place."""
    ours, theirs = socket.socketpair()
    asked = []

    class R:
        def exec_socket(self, c, cmd, user):
            asked.append((c, cmd, user))
            if len(asked) > 1:
                raise RuntimeError("no such window")
            return ours

    agent = _agent(_sup(R()))
    agent.runner = agent.runs["r1"].sup.runner
    piped = asyncio.Queue()

    async def pipe(msg, read, writer):
        await piped.put(await read())
        writer.close()

    monkeypatch.setattr(agent, "_pipe", pipe)
    theirs.sendall(b"\x02\0\0\0\0\0\0\x03log" + b"\x01\0\0\0\0\0\0\x0cRFB 003.008\n")
    msg = OpenTunnel(req_id="q", run_id="r1", tunnel_id="t", screen="login")
    assert await agent._open_tunnel(msg) is None
    assert await asyncio.wait_for(piped.get(), 2) == b"RFB 003.008\n"
    assert asked == [("container", ["python3", "/opt/desk/login.py", "stream"], "1002:1002")]
    assert "unreachable" in await agent._open_tunnel(msg)
    theirs.close()


async def test_unframe_joins_split_frames_and_ends():
    reader = asyncio.StreamReader()
    reader.feed_data(b"\x01\0\0\0\0\0\0\x04ab")
    first = asyncio.create_task(unframe(reader))
    await asyncio.sleep(0)
    reader.feed_data(b"cd\x01\0\0\0\0\0")
    assert await first == b"abcd"
    reader.feed_eof()
    assert await unframe(reader) == b""


def test_the_login_folder_is_the_login_users_alone_and_the_agent_does_not_own_the_screens_folder():
    tmpfs = DockerRunner(client=object()).run_kwargs("x", get("hardware", "cpu"))["tmpfs"]
    assert {"uid=1002", "mode=0700", "noexec"} <= set(tmpfs["/login"].split(","))
    assert {"uid=1002", "mode=0755"} <= set(tmpfs["/downloads"].split(","))
    words = tmpfs["/tmp/.X11-unix"].split(",")
    assert "mode=1777" in words and not any(w.startswith("uid=") for w in words)
