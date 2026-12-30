#!/usr/bin/env python3
"""The private login window: a browser the agent can use but whose passwords, cookies and memory it cannot read.

    login.py open <url>   show <url> in the private browser, on its own screen, with the agent locked out
    login.py share        give the agent a window on that screen (the owner pressed Done)
    login.py cancel       the owner gave up: share again what was shared before, else end the browser and wipe it
    login.py stream       copy stdin and stdout to the private screen's VNC socket (the owner's live view)

Only the host agent runs this, as the `login` user (uid 1002). The agent is uid 1000, so it can neither read
/login (a 0700 tmpfs), nor signal these processes, nor read their memory. The last line printed is JSON.

The browser never moves to the agent's screen. `share` opens a VNC viewer there, which passes pictures, keys, the
mouse and copied text, and nothing else: a program on the agent's screen cannot drop a file path such as
/login/.config/chromium/Default/Cookies on a page. The browser's own rules (/etc/chromium/policies/managed/
login.json, readable by uid 1002 only) turn off developer tools, file dialogs and file: pages for the same reason.

X clients find a screen by a socket name anyone may take first. So a new screen counts only when both of its sockets
answer as this user (`ours`), and only in a socket folder where the agent cannot remove them.
"""
import fcntl
import json
import os
import random
import secrets
import shutil
import signal
import socket
import stat
import struct
import subprocess
import sys
import threading
import time
from urllib.parse import urlsplit

ROOT = "/login"
STATE = f"{ROOT}/state.json"
VNC_SOCK = f"{ROOT}/vnc.sock"
XAUTH = f"{ROOT}/xauth"
SOCKETS = "/tmp/.X11-unix"
SKEL_PKI = "/opt/desk/home-skel/.pki"  # the certificate database that trusts the web filter
AGENT_DISPLAY = ":1"
SIZE = "1280x700"  # fits the agent's screen between the title bar and the dock
TITLE = "Signed-in browser"
WAIT = 30.0


class Refused(Exception):
    pass


def check_url(url):
    parts = urlsplit(url)
    if parts.scheme not in ("http", "https") or not parts.hostname or parts.username is not None:
        raise Refused("not a web address")
    if any(c.isspace() or ord(c) < 32 for c in url):
        raise Refused("not a web address")
    return url


def load():
    try:
        with open(STATE) as f:
            return json.load(f)
    except FileNotFoundError:
        return {}


def save(state):
    with open(STATE + ".new", "w") as f:
        json.dump(state, f)
    os.replace(STATE + ".new", STATE)


def env(display):
    e = {k: v for k, v in os.environ.items() if k not in ("XAUTHORITY", "DBUS_SESSION_BUS_ADDRESS")}
    e.update(HOME=ROOT, XDG_RUNTIME_DIR=ROOT, DISPLAY=display)
    if display != AGENT_DISPLAY:
        e["XAUTHORITY"] = XAUTH
    return e


def start(name, cmd, display, umask=0o077):
    with open(f"{ROOT}/{name}.log", "ab") as out:
        p = subprocess.Popen(cmd, env=env(display), cwd=ROOT, stdin=subprocess.DEVNULL, stdout=out, stderr=out,
                             start_new_session=True, umask=umask)
    return p


def alive(pid):
    try:
        with open(f"/proc/{pid}/stat", "rb") as f:
            return f.read().rpartition(b")")[2].split()[0] not in (b"Z", b"X")
    except (OSError, TypeError, IndexError):
        return False


def end(pid, grace=3.0):
    """End a process group this script started."""
    if not pid or not alive(pid):
        return
    for sig in (signal.SIGTERM, signal.SIGKILL):
        try:
            os.killpg(pid, sig)
        except ProcessLookupError:
            return
        until = time.monotonic() + grace
        while time.monotonic() < until:
            if not alive(pid):
                return
            time.sleep(0.05)


def wait_for(test, seconds, what):
    until = time.monotonic() + seconds
    while time.monotonic() < until:
        if test():
            return
        time.sleep(0.1)
    raise Refused(f"{what} did not start")


def peer_uid(address):
    """The uid of the process listening on a unix socket, or None when nothing listens."""
    with socket.socket(socket.AF_UNIX) as s:
        s.settimeout(3)
        try:
            s.connect(address)
            return struct.unpack("3i", s.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))[1]
        except OSError:
            return None


def ours(number):
    """Both sockets of screen `number` are this user's: the file, and the name in the abstract namespace, which X
    clients try first."""
    path = f"{SOCKETS}/X{number}"
    return peer_uid(path) == os.getuid() and peer_uid("\0" + path) == os.getuid()


def check_socket_folder():
    st = os.stat(SOCKETS)
    if st.st_uid != 0 or not st.st_mode & stat.S_ISVTX:
        raise Refused("this computer was started without the login window's protection")


def write_xauth(number):
    def field(b):
        return struct.pack(">H", len(b)) + b

    entry = struct.pack(">H", 0xFFFF) + field(b"") + field(str(number).encode()) + field(b"MIT-MAGIC-COOKIE-1")
    fd = os.open(XAUTH, os.O_CREAT | os.O_TRUNC | os.O_WRONLY, 0o600)
    with os.fdopen(fd, "wb") as f:
        f.write(entry + field(secrets.token_bytes(16)))


def start_screen():
    """A new private screen and its VNC socket. Returns (display, [pids])."""
    check_socket_folder()
    for number in random.SystemRandom().sample(range(20, 100), 5):
        if peer_uid(f"{SOCKETS}/X{number}") is not None or peer_uid(f"\0{SOCKETS}/X{number}") is not None:
            continue
        write_xauth(number)
        x = start("xvfb", ["Xvfb", f":{number}", "-screen", "0", f"{SIZE}x24", "-auth", XAUTH, "-nolisten", "tcp"],
                  f":{number}")
        try:
            wait_for(lambda: ours(number) or x.poll() is not None, 10, "the private screen")
        except Refused:
            pass
        if x.poll() is None and ours(number):
            break
        end(x.pid)
    else:
        raise Refused("no private screen could be made")
    display = f":{number}"
    if os.path.exists(VNC_SOCK):
        os.unlink(VNC_SOCK)
    vnc = start("x11vnc", ["x11vnc", "-display", display, "-auth", XAUTH, "-forever", "-shared", "-nopw", "-rfbport", "0",
                           "-unixsock", VNC_SOCK, "-desktop", TITLE, "-quiet", "-noxdamage", "-noxrecord", "-noremote"], display)
    try:
        wait_for(lambda: peer_uid(VNC_SOCK) == os.getuid(), 10, "the private view")
    except Refused:
        end(vnc.pid)
        end(x.pid)
        raise
    return display, [vnc.pid, x.pid]


def browse(url, display):
    if not os.path.exists(f"{ROOT}/.pki") and os.path.isdir(SKEL_PKI):
        shutil.copytree(SKEL_PKI, f"{ROOT}/.pki")
    width, height = SIZE.split("x")
    return start("chromium", ["chromium", "--window-position=0,0", f"--window-size={width},{height}",
                              "--disable-breakpad",
                              # Back would otherwise show the agent the login form with the typed password still in it
                              "--disable-features=BackForwardCache", url], display,
                 umask=0o022)  # so the agent can read what it downloads; the profile is inside the 0700 folder


def window(display, name):
    r = subprocess.run(["xdotool", "search", "--onlyvisible", "--name", name], env=env(display),
                       stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=10)
    return bool(r.stdout.strip())


def running(state):
    return bool(state.get("pids")) and all(alive(p) for p in state["pids"]) and alive(state.get("browser"))


def wipe(state):
    for pid in [state.get("viewer"), state.get("browser"), *state.get("pids", [])]:
        end(pid)
    for name in os.listdir(ROOT):
        path = f"{ROOT}/{name}"
        if name != "lock":
            shutil.rmtree(path, ignore_errors=True) if os.path.isdir(path) and not os.path.islink(path) else os.unlink(path)


def close_viewer(state):
    end(state.get("viewer"))
    if alive(state.get("viewer")):
        raise Refused("the agent's window could not be closed")
    state["viewer"] = None


def open_login(url):
    check_url(url)
    state = load()
    close_viewer(state)  # first: from here on the agent has no window on the private screen
    if running(state):
        save(state)
        try:
            browse(url, state["display"]).wait(timeout=20)  # the running browser opens it in a new tab
        except (OSError, subprocess.SubprocessError):
            if state.get("shared"):
                share()  # the agent gets back the window it had
            raise
        return
    if state:
        wipe(state)
    display, pids = start_screen()
    state = {"display": display, "pids": pids, "browser": None, "viewer": None, "shared": False}
    save(state)
    try:
        state["browser"] = browse(url, display).pid
        save(state)
        wait_for(lambda: window(display, "Chromium"), WAIT, "the browser")
    except (Refused, OSError, subprocess.SubprocessError):
        wipe(state)  # nothing half open
        raise


def share():
    state = load()
    if not running(state):
        raise Refused("there is no login window")
    if not alive(state.get("viewer")):
        # The loop brings the window back when the agent closes it. It ends with its process group.
        viewer = ["xtigervncviewer", "-SecurityTypes", "None", "-RemoteResize=0", "-MenuKey=", "-AlertOnFatalError=0",
                  "-ReconnectOnError=0", VNC_SOCK]
        loop = 'while [ -S "$0" ]; do "$@"; sleep 1; done'
        state["viewer"] = start("viewer", ["sh", "-c", loop, VNC_SOCK, *viewer], AGENT_DISPLAY).pid
    state["shared"] = True
    save(state)
    wait_for(lambda: window(AGENT_DISPLAY, TITLE), WAIT, "the agent's window")


def restart_browser(state):
    """Let the browser close itself, which keeps its sign-ins, and open it again with the same tabs. A restored page
    never holds a typed password."""
    display = state["display"]
    os.kill(state["browser"], signal.SIGTERM)  # the browser alone: its own processes must live until it has saved
    wait_for(lambda: not alive(state["browser"]), 15, "the browser")
    state["browser"] = browse("--restore-last-session", display).pid
    save(state)
    wait_for(lambda: window(display, "Chromium"), WAIT, "the browser")


def cancel():
    state = load()
    if state.get("shared") and running(state):
        try:
            close_viewer(state)
            restart_browser(state)  # the owner may have typed a password in a form without sending it
            share()
            return {"shared": True}
        except (Refused, OSError, subprocess.SubprocessError):
            pass  # better no browser than one with a password in it
    wipe(state)
    return {"shared": False}


def stream():
    s = socket.socket(socket.AF_UNIX)
    s.connect(VNC_SOCK)

    def up():
        while data := os.read(0, 65536):
            s.sendall(data)
        s.shutdown(socket.SHUT_RDWR)

    threading.Thread(target=up, daemon=True).start()
    while data := s.recv(65536):
        view = memoryview(data)
        while view:
            view = view[os.write(1, view):]


def main(argv):
    if argv == ["stream"]:
        stream()
        return 0
    actions = {"open": open_login, "share": share, "cancel": cancel}
    if not argv or argv[0] not in actions:
        print(__doc__, file=sys.stderr)
        return 64
    os.umask(0o077)
    with open(f"{ROOT}/lock", "w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        try:
            out = actions[argv[0]](*argv[1:]) or {}
        except (Refused, OSError, subprocess.SubprocessError) as e:
            print(json.dumps({"ok": False, "error": str(e)}))
            return 1
    print(json.dumps({"ok": True, **out}))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
