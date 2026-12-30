"""The private login window in a real computer (images/linux-desktop-v1/login.py): the owner signs in where the agent
(uid 1000) cannot look, and the agent then uses the account without being able to take the password or the login away.

Run with `pytest -m docker tests/images/test_login_window_docker.py` after building the base image (test_base_docker.py).
SCRUTIFAI_TEST_DESKTOP_IMAGE names another image, SCRUTIFAI_TEST_RUNTIME another runtime (runsc)."""

import json
import os
import time
import uuid

import docker
import pytest

import host_agent.docker_runner as dr
from core.slots.hardware.profiles import HardwareProfile
from host_agent.supervisor import LOGIN, LOGIN_USER

pytestmark = pytest.mark.docker

IMAGE = os.environ.get("SCRUTIFAI_TEST_DESKTOP_IMAGE", "scrutifai-desktop-base:dev")
PASSWORD = "Secret-Pw-42"
SITE = "http://127.0.0.1:8099"
PAGE = """
import http.server
class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def out(self, body, *headers, code=200):
        self.send_response(code)
        for h in headers: self.send_header(*h)
        self.send_header("Content-Type", "text/html"); self.end_headers(); self.wfile.write(body.encode())
    def do_GET(self):
        big = "style='position:fixed;inset:0;width:100%;height:100%'"
        if self.path == "/up":
            return self.out(f"<title>UPLOAD</title><input type=file {big} onchange='document.title=\\"PICKED\\"'>")
        if self.path == "/dl":
            return self.out("report data", ("Content-Disposition", "attachment; filename=report.csv"))
        if self.path == "/in":
            return self.out("<title>IN " + str("sess=S3SSION" in self.headers.get("Cookie", "")) + "</title>")
        self.out("<title>LOGIN</title><form method=post><input type=password id=p name=p autofocus></form>"
                 "<script>setInterval(()=>{document.title='LOGIN '+p.value.length},200)</script>")
    def do_POST(self):
        ok = b"PW" in self.rfile.read(int(self.headers["Content-Length"]))
        self.out("", ("Location", "/in"), ("Set-Cookie", "sess=S3SSION; HttpOnly; Path=/"), code=303) if ok else self.out("<title>WRONG</title>")
http.server.ThreadingHTTPServer(("127.0.0.1", 8099), H).serve_forever()
""".replace("PW", PASSWORD)
KEYLOGGER = """
import sys
from Xlib import X, XK, display
from Xlib.ext import record
from Xlib.protocol import rq
d, r = display.Display(":1"), display.Display(":1")
out = open("/tmp/keys", "ab", buffering=0)
def cb(reply):
    data = reply.data
    while len(data):
        ev, data = rq.EventField(None).parse_binary_value(data, r.display, None, None)
        if ev.type == X.KeyPress: out.write((XK.keysym_to_string(d.keycode_to_keysym(ev.detail, 0)) or "?").encode())
ctx = r.record_create_context(0, [record.AllClients], [{'core_requests': (0, 0), 'core_replies': (0, 0),
    'ext_requests': (0, 0, 0, 0), 'ext_replies': (0, 0, 0, 0), 'delivered_events': (0, 0),
    'device_events': (X.KeyPress, X.KeyRelease), 'errors': (0, 0), 'client_started': False, 'client_died': False}])
out.write(b"on:"); r.record_enable_context(ctx, cb)
"""


class Computer:
    def __init__(self, c):
        self.c = c

    def agent(self, cmd: str) -> str:
        """What a program of the agent prints, errors included."""
        return self.c.exec_run(["bash", "-c", cmd], environment={"DISPLAY": ":1"}).output.decode(errors="replace").strip()

    def login(self, *args: str) -> dict:
        out = self.c.exec_run([*LOGIN, *args], user=LOGIN_USER, workdir="/").output.decode(errors="replace")
        return json.loads(out.strip().splitlines()[-1])

    def private(self, cmd: str) -> str:
        """As the login user, on the private screen: the owner's own keys and eyes."""
        n = json.loads(self.c.exec_run(["cat", "/login/state.json"], user=LOGIN_USER).output)["display"]
        env = {"DISPLAY": n, "XAUTHORITY": "/login/xauth", "HOME": "/login"}
        return self.c.exec_run(["bash", "-c", cmd], user=LOGIN_USER, workdir="/", environment=env).output.decode(errors="replace").strip()

    def title(self) -> str:
        return self.private("xdotool search --onlyvisible --name Chromium getwindowname %@")

    def until_title(self, start: str) -> str:
        for _ in range(40):
            if (t := self.title()).startswith(start):
                return t
            time.sleep(0.25)
        return t

    def drive(self, keys: str) -> None:
        """The agent's mouse and keyboard, in the window it was given."""
        self.agent(f'W=$(xdotool search --name "Signed-in browser" | tail -1); xdotool windowactivate --sync $W; sleep .4; {keys}')

    def goto(self, url: str) -> None:
        self.drive(f"xdotool key ctrl+l; sleep .4; xdotool type --delay 30 '{url}'; xdotool key Return; sleep 2")

    def windows(self) -> int:
        return int(self.agent('xdotool search --onlyvisible --name "Signed-in browser" | wc -l').split()[-1])


@pytest.fixture
def computer(monkeypatch):
    client = docker.from_env()
    monkeypatch.setattr(dr, "IMAGE", IMAGE)
    runner = dr.DockerRunner(client=client, noexec=True)
    kw = runner.run_kwargs("login", HardwareProfile("cpu", 4, "4g", False))
    kw.pop("network")
    kw.update(name=f"t-login-{uuid.uuid4().hex[:8]}", network_mode="none", labels={"scrutifai.t9": "login"})
    if runtime := os.environ.get("SCRUTIFAI_TEST_RUNTIME"):
        kw["runtime"] = runtime
    c = client.containers.run(**kw)
    try:
        runner._wait_ready(c)
        c.exec_run(["python3", "-c", PAGE], user=LOGIN_USER, workdir="/", detach=True)
        time.sleep(1)
        yield Computer(c)
    finally:
        c.remove(force=True)


@pytest.fixture
def signed_in(computer):
    assert computer.login("open", f"{SITE}/") == {"ok": True}
    computer.until_title("LOGIN")
    computer.private(f"xdotool type --delay 40 {PASSWORD}; xdotool key Return")
    assert computer.until_title("IN").startswith("IN True")
    assert computer.login("share") == {"ok": True}
    time.sleep(1)
    return computer


def test_the_agent_cannot_reach_the_private_window(computer):
    computer.c.exec_run(["python3", "-c", KEYLOGGER], environment={"DISPLAY": ":1"}, detach=True)
    time.sleep(1)
    assert computer.login("open", f"{SITE}/") == {"ok": True}
    computer.until_title("LOGIN")
    assert computer.windows() == 0
    assert "Permission denied" in computer.agent("ls /login")
    assert "Permission denied" in computer.agent("python3 /opt/desk/login.py stream")
    assert "Permission denied" in computer.agent("for p in $(pgrep -u 1002); do cat /proc/$p/environ; done")
    assert "not permitted" in computer.agent("kill -9 $(pgrep -u 1002 -x Xvfb)")
    assert "not permitted" in computer.agent("rm -f /tmp/.X11-unix/X[2-9]?")
    n = json.loads(computer.c.exec_run(["cat", "/login/state.json"], user=LOGIN_USER).output)["display"]
    assert "Can't open display" in computer.agent(f"DISPLAY={n} xdotool getmouselocation || echo \"Can't open display\"")
    computer.private(f"xdotool type --delay 40 {PASSWORD}; xdotool key Return")
    assert computer.until_title("IN").startswith("IN True")
    computer.agent("xdotool type ctl; sleep .5")
    assert computer.agent("cat /tmp/keys") == "on:ctl"  # the key logger works, and got nothing of the password


def test_the_agent_uses_the_account_but_cannot_take_the_login_away(signed_in):
    pc = signed_in
    pc.goto(f"{SITE}/up")
    assert pc.title().startswith("UPLOAD")
    pc.drive("xdotool mousemove 640 450 click 1; sleep 2; xdotool key Escape")
    assert pc.private('xdotool search --onlyvisible --name "Open File" | wc -l').endswith("0") and "PICKED" not in pc.title()
    before = pc.private("xdotool search --onlyvisible --name . | wc -l")
    pc.drive("xdotool key ctrl+shift+i; sleep 2")
    assert pc.private("xdotool search --onlyvisible --name . | wc -l") == before
    pc.private("echo '<title>READ</title>' > /login/x.html")
    pc.goto("file:///login/x.html")
    assert "READ" not in pc.title()  # refused: the page would have set this title
    pc.goto(f"{SITE}/dl")
    assert pc.agent("cat /downloads/report.csv") == "report data"
    pc.drive("xdotool key alt+F4; sleep 4")
    assert pc.windows() == 1  # it comes back


def test_going_back_does_not_bring_the_typed_password_back(signed_in):
    signed_in.drive("xdotool key alt+Left; sleep 2")
    assert signed_in.until_title("LOGIN ").startswith("LOGIN 0 ")


def test_signing_in_again_takes_the_window_away_first_and_cancel_gives_it_back(signed_in):
    assert signed_in.login("open", f"{SITE}/") == {"ok": True}
    assert signed_in.windows() == 0
    signed_in.until_title("LOGIN 0")
    signed_in.private(f"xdotool type --delay 40 {PASSWORD}; sleep .5")  # typed, not sent
    assert signed_in.title().startswith(f"LOGIN {len(PASSWORD)} ")
    assert signed_in.login("cancel") == {"ok": True, "shared": True}
    assert signed_in.windows() == 1
    time.sleep(2)
    titles = [signed_in.title()]
    for keys in ("ctrl+Tab", "ctrl+shift+t", "ctrl+Tab"):  # every tab, and the last closed one opened again
        signed_in.drive(f"xdotool key {keys}; sleep 1.5")
        titles.append(signed_in.title())
    assert any(t.startswith("IN True") for t in titles), titles  # the first sign-in is still there
    assert all(t.startswith(("IN True", "LOGIN 0 ")) for t in titles), titles  # and no form has the password in it


def test_cancel_before_done_leaves_nothing(computer):
    computer.login("open", f"{SITE}/")
    assert computer.login("cancel") == {"ok": True, "shared": False}
    left = computer.c.exec_run(["ls", "-A", "/login"], user=LOGIN_USER).output.decode().split()
    assert left == ["lock"] and computer.agent("pgrep -u 1002 -x Xvfb") == ""
    assert computer.login("share")["ok"] is False


def test_addresses_that_are_not_websites_are_refused_and_an_open_window_stays(computer):
    assert computer.login("open", f"{SITE}/") == {"ok": True}
    for url in ("file:///login/state.json", "javascript:alert(1)", "https://user:pw@a.example", "chrome://settings"):
        assert computer.login("open", url)["ok"] is False
    assert computer.until_title("LOGIN").startswith("LOGIN")


def test_an_agent_that_takes_every_screen_name_first_gets_no_password(computer):
    computer.c.exec_run(["python3", "-c", (
        "import socket,time\nk=[]\nfor n in range(20,100):\n s=socket.socket(socket.AF_UNIX); "
        "s.bind('\\0/tmp/.X11-unix/X%d'%n); s.listen(5); k.append(s)\ntime.sleep(60)")], detach=True)
    time.sleep(1)
    assert computer.login("open", f"{SITE}/") == {"ok": False, "error": "no private screen could be made"}
