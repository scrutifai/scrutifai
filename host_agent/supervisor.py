"""One run on this host: its container, its input files, recorder, harness, takeovers, and the uploads at the end.

The runner is synchronous (Docker SDK), so every runner call goes through `asyncio.to_thread`.
Any exception, and any harness `error` event, ends the run as `failed` with reason `harness_error`, except:
- A failed pause ends it with reason `pause_failed`.
- A desktop image without freeze.py ends it with reason `image_too_old`.
- During takeover the gateway refuses model calls, so an `error` is dropped unless it is in FATAL_ERRORS.
- Once a stop is seen, an `error` is dropped, and a failed command leaves the end of the run to that stop.
- An `upstream_retry` error starts a model pause. A pause that sees no recovery ends the run with reason
  `model_unavailable`.
The outputs and the video are still uploaded first (best effort, at most FAIL_UPLOAD_SECONDS), and then
the container is destroyed. A file whose upload fails is listed as skipped, and the rest still upload.

Takeover: nothing from the agent reaches the desktop while the user has control. `take_control` interrupts the
agent, freezes what it started with freeze.py, starts the input log, and only then sends `control_ready`.
`hand_back` undoes that and sends the summary. The baseline and frozen lists live here and not in the container,
because the agent runs as the same user and could edit a file there. The input log is read and deleted before the
agent is thawed, so the agent never sees what the user typed.

Password pause: a private takeover (`take_control(private=True)`, or `password_pause` during a takeover) stops the
recorder and runs no input log, and sends `recording_paused` once the recorder has stopped. The user types a password
only after that event. `hand_back` starts a new recording part before it thaws the agent. The recorder writes
/rec/part-NNN.mkv files, and the end of the run joins them, so the video skips the private part.

Video: the end of the run joins the parts into one MP4 in /rec and uploads it. /rec is a tmpfs, and the joined copy
needs as much room again as the parts. When that room is not there, ffmpeg writes the joined MP4 to stdout instead, as
a fragmented MP4, and `_stream_video` keeps it in a file on this host for the upload. A part stops recording by itself
once /rec has REC_RESERVE bytes left: a full /rec loses what happened after that, and never what was recorded before.

Model pause: every provider error reaches opencode as a 502, and opencode retries with no upper bound. On its third
attempt the agent is stopped, the desktop stays up, and `model_paused` makes the control plane stop charging. A
retry asks the agent to continue, every MODEL_RETRY_SECONDS or when the user asks. The first `text` or `tool` event
after a retry from a model that was failing is the recovery, and `model_recovered` restarts charging. With two models
a retry goes to the orchestrator, so its reply says nothing about a failing executor. A turn that goes busy and then
idle after a retry is also a recovery, whichever side failed, because nothing is waiting on the failing model. If the
user takes control, the pause ends and charging restarts, and the hand-back summary is the next model call.

The user's files named in StartRun are put under /home/agent/files before the harness starts, and the
folder is then listed (path, size, mtime) as `files_at_start`. At the end, every file there that is not in that
listing with the same size and mtime (one the agent changed or made, whatever its date) is written back to the
user's files before the outputs upload. Outputs stop at the least of `settings.max_output_bytes` (this host's own
cap, 0 = none) and `StartRun.output_limit_bytes` (None = none): `_output_cap`.

Snapshot: when StartRun allows one (`snapshot_max_bytes > 0`, never for a locked run) and the harness started, the
end of the run copies /home/agent (host_agent/snapshots.py) to `spool_dir/<run_id>.tar`, after the outputs and
before the container is destroyed. The open files are read from the windows at the same point: the final freeze
stops the apps but leaves their windows up. `snapshot_sink` gets the tar and its manifest after the destroy. A
failed run does this inside FAIL_UPLOAD_SECONDS. A `snapshot` event says whether the archive was spooled or skipped.

Resume: a StartRun with `resume` continues an ended run. Before the harness config is written and before the inputs,
`snapshot_downloader` fetches that run's archive (the gzip of its /home/agent tar), which is gunzipped on the way and
unpacked by `tar -x` in /home/agent. Any failure there leaves the run to go on without it. When it was unpacked, each
open file whose app has a command is opened in it, and the preferred app is opened empty only when no reopened file
uses it. The harness gets the saved session ids, and the first prompt is `resume.text` with `reopened_note`. When the
archive or the sessions could not be restored, the agent is new: it gets `fallback_prompt`, and a system event
`resume_fallback` tells the user.

RunExec (the Claude Code connector, api/routes/mcp.py): `run_exec` runs one shell command or one desktop tool in the
container, outside the command lock, so it never waits behind a takeover or a stop and a stop never waits behind it.
It is refused before the harness has started, during a takeover, and once a stop is seen. Output goes to a file in
/tmp, not the exec's own stream, so a command that leaves a process running in the background still returns.
A shell RunExec with `stdin` (a secret for the command to read, core/hostproto.py) runs through the exec's own input
(`runner.exec_stdin`): the text is in no argument and no log line, and the command's output is dropped.

Save now (core.hostproto.SaveFiles, an agent team's Save files now): `save_files` uploads the same files the stop
saves (/home/agent/output, and a team Lead's shared folder under team/) as kind LIVE_COPY while the run goes on, up to
the same cap. Like RunExec it runs outside the command lock and the queue, so messages, takeovers and the stop never
wait behind it; a stop ends it at the next file or chunk, and its uploads never touch the stop's `output` files. One at
a time. It never fails the run: the `files_saved` event it sends at the end says what it copied, or the error.

One file of Save now (core.hostproto.SaveFile, a team's download of a live file too big for the exec): `save_file`
uploads that one file the same way, under the name Save files now gives it (`live_copy_name`), within the same cap. It
runs beside a whole `save_files` without touching its flag or its `files_saved` event, replaces only that file's copy,
and sends a `file_saved` event with the name and the bytes, or the error. One at a time per file.
"""

import asyncio
import contextlib
import functools
import json
import logging
import math
import os
import tempfile
import threading
import time
import uuid
import zlib
from collections.abc import Awaitable, Callable, Iterable, Iterator
from concurrent.futures import ThreadPoolExecutor
from itertools import chain
from pathlib import Path
from typing import IO
from urllib.parse import quote

import httpx
from pydantic import BaseModel

import core.slots  # noqa: F401  (registers options)
from core.hostproto import OpenFile, ResumeInfo, RunEventMsg, RunStatus, SnapshotManifest, StartRun
from core.registry import get
from core.run_config import RunConfig, validate
from core.sessions import takeover
from core.slots.app_launch.apps import APPS
from core.slots.hardware.profiles import with_caps
from core.settings import settings
from core.preview import preview_owner
from core.storage.base import clean_rel_path, free_name, rel_path_ok
from host_agent.docker_runner import KEPT_HOME, KEPT_TEAM, OUTPUT_DIR, TEAM_DIR, container_name
from host_agent.preview import SCRIPTS
from host_agent.snapshots import (
    HOME_FILES_CMD,
    TAR_OK_CODES,
    WINDOWS_CMD,
    CopyResult,
    match_open_files,
    parse_windows,
    snapshot_cmd,
    spool_manifest_path,
    write_spool_manifest,
)

log = logging.getLogger(__name__)

HARNESS_PORT = 4096
FILES_DIR = "/home/agent/files"
TEAM_TRANSFER = ".scrutifai-transfer"  # under TEAM_DIR: files on their way between team members (api/routes/mcp.py)
ADDING_DIR = "/tmp"  # files added to a live run come down here first, outside FILES_DIR
MOVE_IN = 'mkdir -p "$(dirname "$2")" && mv -f "$1" "$2"'
FILES_LIST = ["sh", "-c", f"mkdir -p {FILES_DIR} && find {FILES_DIR} -type f -printf '%P\\0%s\\0%T@\\0'"]
# save_file: a plain file at exactly this path ($1), with no link anywhere on the way
ONE_FILE = 'f=$(realpath -e -- "$1") && [ "$f" = "$1" ] && [ -f "$f" ]'
MTIME_TOLERANCE_S = 0.001  # find prints the mtime with ns, tarfile hands it back as a float: allow rounding
INPUT_LOG = "/tmp/input.jsonl"
# The input log of a takeover. An image without the file (the open edition's base image) has no input log: both
# commands then do nothing, and the takeover is summarized with no events.
_INPUTLOG = "/opt/desk/inputlog.py"
INPUTLOG_START = ["sh", "-c", f"[ ! -e {_INPUTLOG} ] || exec python3 {_INPUTLOG} start"]
INPUTLOG_STOP = ["sh", "-c", f"[ ! -e {_INPUTLOG} ] || exec python3 {_INPUTLOG} stop"]
FREEZE = ["python3", "/opt/desk/freeze.py"]
# The recorder is a different Linux user (uid 1001) and its folder /rec is a 0700 tmpfs, so the agent can
# neither signal ffmpeg nor read, replace or delete the video.
# MKV survives an abrupt stop. It is remuxed to MP4 at the end, under a fresh name that is deleted first.
RECORDER_USER = "1001:1001"
REC_DIR = "/rec"
# The private login window: a third Linux user, so the agent cannot read its passwords, cookies or memory.
LOGIN_USER = "1002:1002"
LOGIN = ["python3", "/opt/desk/login.py"]
LOGIN_SECONDS = 70.0  # `open` waits at most 10 s for each of its screen and view and 30 s for the browser
LOGIN_OLD_IMAGE = "this computer is from before the login window. Start a new one to use it"
# A part stops by itself (ffmpeg's -fs, which ends the file properly) once /rec has only REC_RESERVE bytes left, so the
# recording made until then stays whole and the small files (the pid, the log) can still be written. ffmpeg passes its
# limit by up to one MKV cluster (5 MiB at most). With less than REC_MIN_PART to record into, no part is started.
REC_RESERVE = 16 * 1024 * 1024
REC_MIN_PART = 1024 * 1024
# `set --` leaves /rec's block size, block count and free blocks in $1 $2 $3. A file system that reports no size
# (count 0, or no answer) has no limit to keep to: the checks that use it are then skipped. So is one that reports
# a size no disk has (13 digits of blocks or more, as a sandbox may for "no limit"): the sum below would run over
# and come out negative, and no recording would start.
_REC_SPACE = "set -- $(stat -f -c '%S %b %a' /rec 2>/dev/null); "
_REC_SIZED = '[ "${2:-0}" -gt 0 ] 2>/dev/null && [ "${#2}" -lt 13 ] && [ "${#3}" -lt 13 ]'
# Each start writes the next part, /rec/part-001.mkv, part-002.mkv, ... A password pause ends a part.
RECORDER_START = [
    "bash",
    "-c",
    "n=$(ls /rec/part-*.mkv 2>/dev/null | wc -l); f=/rec/$(printf 'part-%03d.mkv' $((n + 1))); "
    f"fs=; {_REC_SPACE}"
    f'if {_REC_SIZED}; then room=$(($1 * $3 - {REC_RESERVE})); [ "$room" -ge {REC_MIN_PART} ] || exit 0; '
    'fs="-fs $room"; fi; '
    "nohup ffmpeg -nostdin -loglevel error -f x11grab "
    '-framerate 8 -video_size 1280x800 -i :1 -c:v libx264 -preset ultrafast -crf 30 '
    '-pix_fmt yuv420p $fs "$f" >>/rec/screenrec.log 2>&1 & echo $! > /rec/screenrec.pid',
]
# Stop the running part, if any. SIGINT lets ffmpeg finish the file, SIGKILL is the fallback (MKV survives it).
# Exits 1 if ffmpeg is still alive, so a password pause fails rather than record the password.
_RECORDER_HALT = (
    'p=$(cat /rec/screenrec.pid 2>/dev/null) || exit 0; '
    'kill -INT "$p" 2>/dev/null; for i in $(seq 10); do kill -0 "$p" 2>/dev/null || break; sleep 0.5; done; '
    'kill -KILL "$p" 2>/dev/null; for i in $(seq 10); do kill -0 "$p" 2>/dev/null || break; sleep 0.2; done; '
    'kill -0 "$p" 2>/dev/null && exit 1; rm -f /rec/screenrec.pid'
)
RECORDER_PAUSE = ["bash", "-c", _RECORDER_HALT]
RECORDER_PAUSE_SECONDS = 10.0  # the most RECORDER_PAUSE takes (5 s + 2 s of waits), with a margin


# The window pattern is $1, never part of the script text: it holds `|`, `^` and `$`. Kdenlive only matches
# on class, so each second tries --name and then --class. Exit 0 = window seen, 1 = not seen within 60 s.
WINDOW_WAIT = [
    "bash",
    "-c",
    'for _ in $(seq 60); do { xdotool search --onlyvisible --name "$1" || '
    'xdotool search --onlyvisible --class "$1"; } >/dev/null 2>&1 && exit 0; sleep 1; done; exit 1',
    "wait",
]
WINDOW_WAIT_LIMIT = 75.0  # a stuck docker exec is given up on after this long, counted as not found


# The parts to join, oldest first. A part under 8 KiB holds no frame (a pause right after a start), and the concat
# demuxer can fail on it, so it is left out. ffmpeg reads the list from a pipe (bash's `<(...)`), so nothing is
# written for it: /rec may be full.
_REC_PARTS = f"find {REC_DIR} -maxdepth 1 -name 'part-*.mkv' -size +8k"
_REC_JOIN = f"ffmpeg -nostdin -loglevel error -f concat -safe 0 -i <({_REC_PARTS} | sort | sed \"s/.*/file '&'/\") -c copy"
REC_NO_ROOM = 3  # what recorder_stop_cmd exits with when /rec has no room for the joined copy
REC_STREAM_FRAGMENT = 32 * 1024 * 1024  # bytes of video in one fragment of the streamed MP4, which ffmpeg holds in memory
REC_STREAM_SECONDS = 300.0  # the streamed MP4 is given up after this long


def recorder_stop_cmd(video_file: str) -> list[str]:
    """Stop the running part (a private takeover has none) and join the parts into one MP4 in /rec, next to them.
    The joined copy is as large as the parts together. Without room for it nothing is written and the exit code is
    REC_NO_ROOM: the recording is then taken with recorder_stream_cmd."""
    video = f"{REC_DIR}/{video_file}"
    return [
        "bash",
        "-c",
        f"({_RECORDER_HALT}); "
        f"need=0; for s in $({_REC_PARTS} -printf '%s\\n'); do need=$((need + s)); done; {_REC_SPACE}"
        f"if {_REC_SIZED} && [ $(($1 * $3)) -lt $((need + need / 50 + 1048576)) ]; then exit {REC_NO_ROOM}; fi; "
        f"rm -f {video} && {_REC_JOIN} -n -movflags +faststart {video} || {{ c=$?; rm -f {video}; exit $c; }}",
    ]


def recorder_stream_cmd() -> list[str]:
    """Join the parts and write the MP4 to stdout, with nothing written in /rec, so a recording of any size that /rec
    holds can leave it. An MP4 written to a pipe has to be a fragmented one. Each fragment holds up to
    REC_STREAM_FRAGMENT bytes, which keeps ffmpeg's memory small and the fragments few: a browser reads the start of
    every fragment before it shows the video's length. Run after recorder_stop_cmd, which stops the recorder."""
    return [
        "bash",
        "-c",
        f"exec {_REC_JOIN} -movflags +empty_moov+default_base_moof -frag_size {REC_STREAM_FRAGMENT} -f mp4 pipe:1",
    ]

# opencode 1.19.5 breaks a session for good when it is aborted within ~50 ms of its first prompt.
# take_control waits for the first `busy` event (at most FIRST_BUSY_WAIT s), and then until at least
# BUSY_MARGIN s after it, before it interrupts.
FIRST_BUSY_WAIT = 30.0
BUSY_MARGIN = 1.0
SKIPPED_LIST_MAX = 1000
FAIL_UPLOAD_SECONDS = 180.0  # a failed run waits at most this long for its uploads before it is destroyed
# Previews (host_agent/preview) are made only when the stop has used under PREVIEW_START_BEFORE seconds. Conversion
# ends PREVIEW_UPLOAD_RESERVE seconds before PREVIEW_FINISH_BY and no preview upload starts after it, so finishing
# stays well inside the reaper's 10 minutes. They have their own size cap, apart
# from the outputs' cap and the user's storage.
PREVIEW_START_BEFORE = 240.0
PREVIEW_FINISH_BY = 480.0
PREVIEW_MAX_SECONDS = 240.0
PREVIEW_UPLOAD_RESERVE = 60.0
PREVIEW_RUN_BYTES = 200 * 1024 * 1024
BASELINE_SECONDS = 30.0  # freeze.py baseline may wait 20 s for xfce
PAUSE_SECONDS = 60.0  # take_control gives up after this long
PAUSE_MARGIN = 2.0  # freeze.py gets this much less than what is left of the pause, so it ends first
TAKEOVER_STEP_SECONDS = 15.0  # the limit on each step of hand_back
INTERRUPT_SECONDS = 10.0  # stop() waits this long for the harness to interrupt the agent
FINAL_FREEZE_SECONDS = 15.0  # stop() and a failed run wait this long for the final freeze (freeze.py gets 2 s less)
MODEL_PAUSE_SECONDS = 300.0  # a model pause ends the run after this long
MODEL_RETRY_SECONDS = 60.0  # a model pause retries this often
MODEL_RETRY_TEXT = "The model was unavailable for a moment. Continue the task from where you left off."
# A `cut_off` (the reply hit the output limit, so its tool call never ran) is answered with CUT_OFF_TEXT, at most
# CUT_OFF_CONTINUES times a run. After that the turn just ends, and the finish checker's nudge is the next fallback.
CUT_OFF_CONTINUES = 3
CUT_OFF_TEXT = (
    "Your last reply hit the output limit, so it was cut off and its tool call did not run. Do not write a long file "
    "in one tool call: write it in parts of at most about 300 lines, for example the first part and then the rest "
    "appended, then continue the task."
)
CUT_OFF_NOTE = "The agent's reply hit the output limit, so it was asked to continue in smaller steps."
PAUSE_FAILED = "pause_failed"
IMAGE_TOO_OLD = "image_too_old"
SCRIPT_MISSING = 2  # what `python3 <file>` exits with when the file is not there
MODEL_UNAVAILABLE = "model_unavailable"
UPSTREAM_RETRY = "upstream_retry"
EXECUTOR = "executor"  # the two sides of a two-model run. A run with one model has only this side
ORCHESTRATOR = "orchestrator"
HARNESS_ERROR = "harness_error"
COMPUTER_LOST = "computer_lost"  # the container ended without a stop (RunSupervisor.lost)
# Error reasons that mean the agent software itself is gone, so they end the run even during takeover.
OUT_OF_CREDIT = "out of credit"  # the message of the gateway's 402 (api/routes/gateway.py)
SIZE_LIMIT = "reached its size limit"  # the message of the gateway's 403 at the job's size limit, before its save step
FATAL_ERRORS = {"stream_closed", "pump_failed", "step_failed"}
UPLOAD_CHUNK = 1024 * 1024
SNAPSHOT_COPY_SECONDS = 60.0  # the copy of /home/agent is given up after this long
SNAPSHOT_MIN_SECONDS = 1.0  # with less time than this left for the copy (a failed run's bound), none is tried
OPEN_FILES_SECONDS = 10.0  # listing the open files is given up after this long, and none are recorded
HOME = "/home/agent"
UNTAR = ["tar", "-x", "-C", HOME]  # the archive's paths are relative to /home/agent
GUNZIP_STEP = 4 * 1024 * 1024  # the most one gunzip step hands on, so a highly compressed chunk stays small
CHANGES_GONE = "Changes that were not saved before the session ended are gone."
FALLBACK_INTRO = (
    "This session continues an earlier one, but the agent's memory of it could not be restored. "
    "Here is the end of the earlier chat:\n\n{summary}\n\n"
)
FALLBACK_FILES = "The earlier session's files are in /home/agent.\n\n"

# RunExec. The control plane waits a little longer than the command's own limit (api/routes/mcp.py).
EXEC_MAX_SECONDS = 55
EXEC_OUTPUT_MAX = 20_000  # characters of a shell command's output kept, from the end
EXEC_TAIL_BYTES = 60_000  # bytes read back from the end of the output file, before decoding
EXEC_MARGIN = 10.0  # the wait on the docker exec itself, past the command's limit
DESKTOP_MCP = "/opt/desk/desktop_mcp.py"
NOT_RELAYED = {"finish"}  # the Claude Code connector ends a run with stop_computer instead
EXEC_PER_RUN = 2  # RunExecs at once on one run; more are refused
# RunExecs get their own threads, so long commands cannot use up the default pool that starts, file pushes,
# the recorder and stops of every run on this host share.
_EXEC_POOL = ThreadPoolExecutor(max_workers=8, thread_name_prefix="runexec")
_SHELL_SCRIPT = (
    'f=$(mktemp /tmp/exec.XXXXXX) || exit 125; '
    'timeout -k 2 "$1" bash -lc "$2" >"$f" 2>&1 </dev/null; c=$?; '
    f'tail -c {EXEC_TAIL_BYTES} "$f"; rm -f "$f"; exit $c'
)
# A command that reads a secret from its input: the input stays open, the output is dropped, and it is no login shell,
# so no profile script reads the input before the command does.
_STDIN_SCRIPT = 'exec timeout -k 2 "$1" bash -c "$2" >/dev/null 2>&1'
_DESKTOP_SCRIPT = (
    'f=$(mktemp /tmp/desk.XXXXXX) || exit 125; '
    'printf "%s\\n%s\\n" "$2" "$3" | timeout -k 2 "$1" python3 ' + DESKTOP_MCP + ' >"$f" 2>/dev/null; c=$?; '
    'cat "$f"; rm -f "$f"; exit $c'
)


class ExecRefused(Exception):
    """A RunExec the run cannot take now. The message says why."""


def _exec_seconds(timeout_s: int) -> int:
    return max(1, min(int(timeout_s), EXEC_MAX_SECONDS))


def shell_cmd(command: str, timeout_s: int) -> list[str]:
    """`command` under `bash -lc` in /home/agent, killed after `timeout_s`. The command is an argument, never script
    text. Exits with its code (124 when the time ran out) and prints the end of its output."""
    return ["bash", "-c", _SHELL_SCRIPT, "run", str(_exec_seconds(timeout_s)), command]


def shell_stdin_cmd(command: str, timeout_s: int) -> list[str]:
    """`command` under `bash -c`, reading the exec's own input, killed after `timeout_s`. The command is an argument,
    never script text; what it reads is in no argument at all. Exits with its code (124 when the time ran out)."""
    return ["bash", "-c", _STDIN_SCRIPT, "run", str(_exec_seconds(timeout_s)), command]


def desktop_cmd(tool: str, arguments: dict, timeout_s: int) -> list[str]:
    """One call of a desktop_mcp.py tool: `initialize` and one `tools/call` piped into a fresh server, which ends at
    the end of its input."""
    init = {
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "scrutifai-relay", "version": "1"}},
    }
    call = {"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {"name": tool, "arguments": arguments}}
    return ["bash", "-c", _DESKTOP_SCRIPT, "desk", str(_exec_seconds(timeout_s)), json.dumps(init), json.dumps(call)]


def parse_desktop_reply(out: bytes) -> dict:
    """The `tools/call` result in desktop_mcp.py's output. A JSON-RPC error becomes an error result. RuntimeError when
    the output holds no reply."""
    for line in out.decode(errors="replace").splitlines():
        line = line.strip()
        if not line.startswith("{"):
            continue
        try:
            msg = json.loads(line)
        except ValueError:
            continue
        if not isinstance(msg, dict) or msg.get("id") != 2:
            continue
        if isinstance(msg.get("result"), dict):
            return msg["result"]
        error = msg.get("error") or {}
        text = error.get("message") if isinstance(error, dict) else str(error)
        return {"content": [{"type": "text", "text": f"Error: {text}"}], "isError": True}
    raise RuntimeError(f"the desktop tool gave no answer: {out.decode(errors='replace')[-300:]}")


Uploader = Callable[[str, str, str, IO, int], None]  # (run_id, kind, path, file, size), blocking
Downloader = Callable[[str, str], Iterator[bytes]]  # (run_id, user file path) -> chunks, blocking
SnapshotDownloader = Callable[[str], Iterator[bytes]]  # (run_id) -> the chunks of its continued run's gzip, blocking
USER_FILE = "user_file"  # the uploader kind that writes back into the run owner's files
LIVE_COPY = "live_copy"  # the uploader kind of a Save now copy (save_files), kept apart from the outputs
# (run_id, tar path, manifest, StartRun.snapshot_max_bytes). Called on the event loop, so it must not block.
SnapshotSink = Callable[[str, Path, SnapshotManifest, int], None]


def http_base(control_url: str) -> str:
    """The HTTP(S) base of a ws(s) control-plane URL."""
    url = control_url.rstrip("/")
    if url.startswith("wss://"):
        return "https://" + url[6:]
    if url.startswith("ws://"):
        return "http://" + url[5:]
    return url


def safe_output_path(path: str) -> str | None:
    """`path` if it is a plain relative path that storage accepts (no absolute path, `..`, empty segment,
    backslash, `:`, or another name storage refuses), else None."""
    return path if rel_path_ok(path) else None


RENAMED_MAX = 200  # an event names at most this many files saved under another name


class SavedNames:
    """The name each file of a computer is saved under. A name storage takes is kept. A name with a sign Windows
    cannot keep (`:` in "Screenshot from 2026-12-31 10:22:33.png") is never a reason to leave the file out: it is
    saved under its cleaned name (core.storage.base.clean_rel_path), with a number before its ending when another
    file already has that name. Only a name that stays refused for safety has none.

    `listing` gives the paths of all the files that are being saved. It is asked once, here, so before any file is
    read, and never in the middle of a save: a command sent to a computer while a stream of its files is open and not
    being read can stay without an answer for good (seen on a real install as a stop that never ended; 9 of 100
    in a test, none of 100 when asked first). `renamed`: {the file's own path: its saved path} for every cleaned name
    it gave."""

    def __init__(self, listing: Callable[[], Iterable[str]]):
        self.renamed: dict[str, str] = {}
        try:
            self._taken: set[str] = {p for p in listing() if rel_path_ok(p)}
        except Exception as e:  # noqa: BLE001  (no listing: the cleaned names still do not write over each other)
            log.warning("listing the files to save failed: %s: %s", type(e).__name__, e)
            self._taken = set()

    def of(self, path: str) -> str | None:
        if rel_path_ok(path):
            return path
        if path in self.renamed:
            return self.renamed[path]
        clean = clean_rel_path(path)
        if clean is None:
            return None
        self.renamed[path] = free_name(clean, self._taken)
        return self.renamed[path]


def renamed_payload(renamed: dict[str, str]) -> dict[str, str]:
    """`renamed` as an event carries it: its first RENAMED_MAX entries."""
    return dict(list(renamed.items())[:RENAMED_MAX])


def save_kept_files(runner, uploader, run_id: str, team_id: str | None, cap: float = math.inf) -> dict:
    """Blocking: save the files of a kept run whose computer has gone without a clean stop (core.hostproto.SaveKept),
    read from its kept volumes through `runner.open_kept`: its output folder and, with `team_id` (the team's Lead),
    the shared folder under team/, uploaded as `output` up to `cap` bytes, as the stop would have saved them.
    {"files", "bytes", "skipped", "renamed"}. A file whose upload fails is skipped and the rest go on. Raises
    docker.errors.NotFound when nothing is kept for the run."""
    c = runner.open_kept(run_id, team_id)
    out: dict = {"files": 0, "bytes": 0, "skipped": 0, "renamed": {}}
    try:
        def shared() -> Iterator[tuple[str, int, IO]]:
            if not team_id:
                return
            for path, size, _mtime, f in runner.iter_files(c, KEPT_TEAM):
                if not path.startswith(TEAM_TRANSFER + "/"):
                    yield f"team/{path}", size, f

        def listing() -> Iterator[str]:
            yield from runner.list_names(c, f"{KEPT_HOME}/output")
            if team_id:
                yield from (f"team/{n}" for n in runner.list_names(c, KEPT_TEAM) if not n.startswith(TEAM_TRANSFER + "/"))

        names = SavedNames(listing)
        outputs = ((path, size, f) for path, size, _mtime, f in runner.iter_files(c, f"{KEPT_HOME}/output"))
        capped = False
        for path, size, f in chain(outputs, shared()):
            safe = names.of(path)
            if safe is None:
                log.warning("run %s: kept file %r not storable, skipped", run_id, path)
                out["skipped"] += 1
                continue
            if capped or out["bytes"] + size > cap:
                capped = True
                out["skipped"] += 1
                continue
            try:
                uploader(run_id, "output", safe, f, size)
            except Exception as e:  # noqa: BLE001  (one refused file must not lose the others)
                log.warning("run %s: upload of kept file %r failed, skipped: %s: %s", run_id, path, type(e).__name__, e)
                out["skipped"] += 1
                continue
            out["files"] += 1
            out["bytes"] += size
            if safe != path:
                out["renamed"][path] = safe
    finally:
        runner.close_kept(run_id)
    out["renamed"] = renamed_payload(out["renamed"])
    return out


class HttpUploader:
    """PUT {base}/hosts/runs/{id}/files/{kind}/{path} (kind USER_FILE: .../user-files/{path}) with header
    X-Host-Token, streaming the body."""

    def __init__(self, control_url: str, host_token: str, timeout: float = 60):
        self.base = http_base(control_url)
        self.token = host_token
        self.timeout = timeout

    def __call__(self, run_id: str, kind: str, path: str, fileobj: IO, size: int) -> None:
        def body():
            while chunk := fileobj.read(UPLOAD_CHUNK):
                yield chunk

        run = f"{self.base}/hosts/runs/{quote(run_id, safe='')}"
        where = "user-files" if kind == USER_FILE else f"files/{kind}"
        url = f"{run}/{where}/{quote(path, safe='/')}"
        headers = {"X-Host-Token": self.token, "Content-Length": str(size)}
        with httpx.Client(timeout=httpx.Timeout(self.timeout)) as client:
            client.put(url, content=body(), headers=headers).raise_for_status()


class HttpDownloader:
    """GET {base}/hosts/runs/{id}/user-files/{path} with header X-Host-Token, yielding the body in chunks."""

    def __init__(self, control_url: str, host_token: str, timeout: float = 60):
        self.base = http_base(control_url)
        self.token = host_token
        self.timeout = timeout

    def __call__(self, run_id: str, path: str) -> Iterator[bytes]:
        url = f"{self.base}/hosts/runs/{quote(run_id, safe='')}/user-files/{quote(path, safe='/')}"
        with httpx.Client(timeout=httpx.Timeout(self.timeout)) as client:
            with client.stream("GET", url, headers={"X-Host-Token": self.token}) as r:
                r.raise_for_status()
                yield from r.iter_bytes(UPLOAD_CHUNK)


class HttpSnapshotDownloader:
    """GET {base}/hosts/runs/{id}/snapshot/archive with header X-Host-Token, yielding the gzip in chunks. The
    control plane serves the snapshot of the run that `id` continues."""

    def __init__(self, control_url: str, host_token: str, timeout: float = 60):
        self.base = http_base(control_url)
        self.token = host_token
        self.timeout = timeout

    def __call__(self, run_id: str) -> Iterator[bytes]:
        url = f"{self.base}/hosts/runs/{quote(run_id, safe='')}/snapshot/archive"
        with httpx.Client(timeout=httpx.Timeout(self.timeout)) as client:
            with client.stream("GET", url, headers={"X-Host-Token": self.token}) as r:
                r.raise_for_status()
                yield from r.iter_bytes(UPLOAD_CHUNK)


def gunzip(chunks: Iterable[bytes]) -> Iterator[bytes]:
    """Decompress a gzip stream, at most GUNZIP_STEP bytes at a time. Raises zlib.error on a bad stream and
    ValueError on one that ends early."""
    z = zlib.decompressobj(wbits=16 + zlib.MAX_WBITS)
    for chunk in chunks:
        while True:
            out = z.decompress(chunk, GUNZIP_STEP)
            if out:
                yield out
            chunk = z.unconsumed_tail
            if not chunk and len(out) < GUNZIP_STEP:
                break
    if tail := z.flush():
        yield tail
    if not z.eof:
        raise ValueError("the archive ends early")


def reopened_note(names: list[str]) -> str:
    """What a resumed agent is told after its task text: the files reopened, and that unsaved changes are gone."""
    if not names:
        return CHANGES_GONE
    return f"These files were open before and have been reopened: {', '.join(names)}. {CHANGES_GONE}"


def fallback_prompt(summary: str, files_restored: bool, text: str) -> str:
    """The first prompt of a continued run whose agent is new: the end of the earlier chat, then the resume text."""
    return FALLBACK_INTRO.format(summary=summary) + (FALLBACK_FILES if files_restored else "") + text


def files_note(files: list[str]) -> str:
    """What the agent is told when the user adds files to a live run."""
    return f"The user added these files: {', '.join(files)}. They are in {FILES_DIR}."


def parse_file_listing(out: bytes) -> dict[str, tuple[int, float]]:
    """Parse FILES_LIST output: NUL-separated groups of path, size, mtime. Names decode as tarfile decodes them."""
    parts = out.split(b"\0")
    if parts and parts[-1] == b"":
        parts.pop()
    if len(parts) % 3:
        raise RuntimeError("files folder: listing is not in groups of three")
    return {
        parts[i].decode("utf-8", "surrogateescape"): (int(parts[i + 1]), float(parts[i + 2]))
        for i in range(0, len(parts), 3)
    }


class _UntilStop:
    """A file object that raises once `stopping()` is true, so a stop ends a Save now upload mid-file."""

    def __init__(self, f: IO, stopping: Callable[[], bool]):
        self.f = f
        self.stopping = stopping

    def read(self, n: int = -1) -> bytes:
        if self.stopping():
            raise RuntimeError("the run is stopping")
        return self.f.read(n)


class _NotCopied(RuntimeError):
    """save_file: why the file was not copied, in words for the owner."""


class ExecFailed(RuntimeError):
    def __init__(self, message: str, code: int):
        super().__init__(message)
        self.code = code


class RunSupervisor:
    _execs = 0  # RunExecs in progress (EXEC_PER_RUN); set again in __init__
    gpu = False  # set in _start from the profile
    last_activity = 0.0  # time.monotonic() of the last sign of use (see cpu_watch); set again in __init__

    def __init__(
        self,
        run_id: str,
        msg: StartRun,
        runner,
        harness_factory: Callable,
        send: Callable[[BaseModel], Awaitable],
        *,
        uploader: Uploader | None = None,
        downloader: Downloader | None = None,
        spool_dir: Path | None = None,
        snapshot_sink: SnapshotSink | None = None,
        snapshot_downloader: SnapshotDownloader | None = None,
    ):
        self.run_id = run_id
        self.msg = msg
        self.runner = runner
        self.harness_factory = harness_factory
        self._send = send
        self.uploader = uploader
        self.downloader = downloader
        self.spool_dir = spool_dir  # None: no snapshot is taken
        self.snapshot_sink = snapshot_sink
        self.snapshot_downloader = snapshot_downloader  # None: a continued run cannot restore its snapshot
        # path under FILES_DIR -> (size, mtime), listed once the inputs are in place. None: they never went in.
        self.files_at_start: dict[str, tuple[int, float]] | None = None
        self.container = None
        self.harness = None
        self.gpu = False
        self.last_activity = time.monotonic()
        self.finished = False
        self.reported = False  # the final RunStatus (done or failed) has been handed to `send`
        self._ended = asyncio.Event()  # set together with `finished`
        self._lock = asyncio.Lock()
        self._events_task: asyncio.Task | None = None
        self._first_busy = asyncio.Event()
        self._first_busy_at: float | None = None
        self._control_started: float | None = None
        self._baseline: list[str] | None = None  # the processes that ran before the first task (None: not taken)
        self._frozen: list[str] = []  # what the current takeover froze
        self._takeover = False  # from the TakeControl command until hand_back has undone it
        self._held = False  # from HoldRun until ReleaseRun: the agent is stopped for credit and errors are dropped
        self._private = False  # the current takeover stopped the recorder for a password
        self._events_before: list = []  # input events from before a password pause in this takeover
        self._pending_added: list[str] = []  # files added during this takeover: the agent is told on hand back
        self._stop_seen = False  # a StopRun is in the command queue
        self._execs = 0  # RunExecs in progress (EXEC_PER_RUN)
        self._model_task: asyncio.Task | None = None  # runs one model pause
        self._model_paused = False  # `model_paused` was sent and nothing has ended that pause
        self._model_attempting = False  # a message went to the model during the pause, with no answer yet
        self._model_busy_seen = False  # a `busy` event arrived since the last attempt began
        self._model_wake = asyncio.Event()  # the user asked for a retry
        self._model_failed = asyncio.Event()  # a retry failed
        self._model_failing: set[str] = set()  # the sides whose model failed in this pause
        self._saving_files = False  # a save_files copy is going
        self._saving_one: set[str] = set()  # the names save_file is copying
        self._cut_offs = 0  # how many cut-off replies were answered with CUT_OFF_TEXT
        self._cut_off_task: asyncio.Task | None = None

    def note_takeover(self) -> None:
        """Called on receipt, before the Reply: the flag is up before the API commits and the gateway refuses."""
        self._takeover = True

    def note_hold(self) -> None:
        """Called on receipt, before the Reply: an error until the hold runs must not fail the run."""
        self._held = True

    def note_stop(self) -> None:
        """Called on receipt: the stop may wait behind a command, and an error until then must not fail the run."""
        self._stop_seen = True

    def retry_model(self) -> None:
        """Retry the model now. Does nothing outside a model pause."""
        if self._model_paused:
            self._model_wake.set()

    async def _run(self, fn, *args, **kwargs):
        return await asyncio.to_thread(fn, *args, **kwargs)

    async def _put_files(self, files: dict[str, bytes]) -> None:
        await self._run(self.runner.put_files, self.container, files)

    async def _exec_ok(self, cmd: list[str], **opts) -> bytes:
        code, out = await self._run(self.runner.exec_wait, self.container, cmd, **opts)
        if code != 0:
            raise ExecFailed(f"{cmd[:3]} exited {code}: {out.decode(errors='replace')[-300:]}", code)
        return out

    async def _freeze_cmd(self, mode: str, *args: str) -> list[str]:
        """Run freeze.py and return the tokens it printed. Its JSON is the last line: exec_wait adds stderr."""
        out = await self._exec_ok([*FREEZE, mode, *args])
        return json.loads(out.splitlines()[-1])

    # -- commands ----------------------------------------------------------------------------------

    async def start(self) -> None:
        async with self._lock:
            try:
                await self._start()
            except Exception:
                log.exception("run %s: start failed", self.run_id)
                await self._fail()

    async def _start(self) -> None:
        cfg = validate(RunConfig(**self.msg.config))
        # A free computer's caps (core/abuse.py) only ever lower the profile's.
        profile = with_caps(get("hardware", cfg.hardware), self.msg.cpus, self.msg.memory, self.msg.pids_limit)
        self.gpu = bool(profile.gpu)
        locked = self.msg.config.get("locked", False)
        if self.msg.team_id:
            # Team saving (StartRun.keep_home): the member's home and the shared folder are kept volumes.
            keep = {"keep": True} if getattr(self.msg, "keep_home", False) else {}
            self.container = await self._run(self.runner.create, self.run_id, profile, locked, team=self.msg.team_id, **keep)
        else:
            self.container = await self._run(self.runner.create, self.run_id, profile, locked)
        resume = self.msg.resume
        restored = resume is not None and await self._restore()
        harness = self.harness_factory(cfg)
        harness.file_writer = self._put_files
        harness.max_minutes = self.msg.max_minutes
        files = harness.config_files(cfg, self.msg.gateway_url, self.msg.gateway_token)
        await self._put_files(files)
        await self._run(self._put_inputs)
        await self._exec_ok(RECORDER_START, user=RECORDER_USER, workdir=REC_DIR)
        reopened = await self._reopen(resume.open_files) if restored else []
        app = APPS[cfg.preferred_app] if cfg.preferred_app else None
        # A command-line tool is named to the agent, not opened. An app that a reopened file opened is not opened again.
        opens = app is not None and app.command is not None and all(f.app != app.key for f in reopened)
        if opens:
            await self._launch(app.command)
        serve = ["bash", "-c", 'exec "$@" >/tmp/harness.log 2>&1', "serve", *harness.serve_command()]
        await self._run(self.runner.exec_detached, self.container, serve)
        sessions = resume.sessions if restored else None
        resumed = await harness.start(f"http://{container_name(self.run_id)}:{HARNESS_PORT}", resume=sessions)
        self.harness = harness  # events() only after start() succeeded
        opened = await self._wait_for_window(app) if opens else False  # before `running`: not billed
        await asyncio.gather(*(self._wait_for_window(APPS[key]) for key in dict.fromkeys(f.app for f in reopened)))
        await self._send(RunStatus(run_id=self.run_id, status="running"))
        self._events_task = asyncio.create_task(self._forward())
        task_text = self.msg.task_text
        if resume is not None:
            task_text = await self._resume_text(resume, restored, resumed, reopened)
        elif app and opened:
            task_text = f"The user wants {app.label} used for this task. It is already open on the desktop.\n\n{task_text}"
        elif opens:
            await self._send(RunEventMsg(run_id=self.run_id, kind="system", payload={"launch_failed": app.key}))
            task_text = f"The user wants {app.label} used for this task.\n\n{task_text}"
        elif app:
            task_text = f"The user wants {app.label} used for this task. It has no window of its own: use it from the terminal or from Python.\n\n{task_text}"
        try:
            self._baseline = await asyncio.wait_for(self._freeze_cmd("baseline"), BASELINE_SECONDS)
        except ExecFailed as e:
            if e.code != SCRIPT_MISSING:
                raise
            log.error("run %s: the desktop image has no freeze.py, rebuild it: %s", self.run_id, e)
            await self._fail(reason=IMAGE_TOO_OLD)
            return
        await harness.send(task_text)

    async def _wait_for_window(self, app) -> bool:
        """True once the app's window is visible. Any failure of the wait itself counts as not found."""
        try:
            wait = self._run(self.runner.exec_wait, self.container, [*WINDOW_WAIT, app.window])
            code, _ = await asyncio.wait_for(wait, WINDOW_WAIT_LIMIT)
            return code == 0
        except Exception:
            log.warning("run %s: waiting for the %s window failed", self.run_id, app.key, exc_info=True)
            return False

    async def _launch(self, command: list[str]) -> None:
        launch = ["bash", "-c", 'exec "$@" >/tmp/app.log 2>&1', "app", *command]
        await self._run(self.runner.exec_detached, self.container, launch)

    async def _restore(self) -> bool:
        """Unpack the continued run's snapshot into /home/agent. False on any failure, which only gets logged."""
        if self.snapshot_downloader is None:
            log.warning("run %s: no snapshot downloader, continuing without the snapshot", self.run_id)
            return False
        try:
            code = await self._run(self._unpack)
        except Exception:
            log.warning("run %s: restoring the snapshot failed, continuing without it", self.run_id, exc_info=True)
            return False
        if code != 0:
            log.warning("run %s: unpacking the snapshot exited %s, continuing without it", self.run_id, code)
            return False
        return True

    def _unpack(self) -> int:
        """Blocking: stream the archive, gunzipped, into `tar -x`. The first chunk is fetched before tar starts, so
        a missing archive fails here without touching /home/agent."""
        chunks = gunzip(self.snapshot_downloader(self.run_id))
        first = next(chunks, b"")
        return self.runner.exec_stdin(self.container, UNTAR, chain([first], chunks))

    async def _reopen(self, files: list[OpenFile]) -> list[OpenFile]:
        """Open each file in its app, detached. A file whose app is unknown or has no window is skipped."""
        reopened = []
        for f in files:
            app = APPS.get(f.app)
            if app is None or app.command is None:
                log.info("run %s: not reopening %r, app %r has no command", self.run_id, f.path, f.app)
                continue
            await self._launch([*app.command, f"{HOME}/{f.path}"])
            reopened.append(f)
        return reopened

    async def _resume_text(self, resume: ResumeInfo, restored: bool, resumed: bool, reopened: list[OpenFile]) -> str:
        """The first prompt of a continued run. A new agent is announced to the user with `resume_fallback`."""
        if resumed:
            return f"{resume.text}\n\n{reopened_note([f.path for f in reopened])}"
        await self._send(RunEventMsg(run_id=self.run_id, kind="system", payload={"resume_fallback": True}))
        return fallback_prompt(resume.fallback_summary, restored, resume.text)

    async def send_message(self, text: str) -> None:
        self.last_activity = time.monotonic()

        async def go():
            self._model_busy_seen = False  # first: the two-model loop can emit `busy` during the send
            await self.harness.send(text)
            if self._model_paused:
                self._model_attempting = True  # a user message is a model attempt too

        await self._command(go)

    async def add_files(self, files: list[str]) -> None:
        """Put the user's files under FILES_DIR while the run is going, record them as inputs (so they are not
        saved back unless the agent changes them), and tell the agent. During a takeover the note waits for the
        hand back. A path that cannot be stored refuses the call; a file that cannot be fetched is skipped."""
        if any(safe_output_path(p) is None for p in files):
            log.warning("run %s: added files %r include a path that is not storable, refused", self.run_id, files)
            return
        self.last_activity = time.monotonic()

        async def go():
            added = await self._run(self._put_added, files)
            if not added or self._stop_seen:
                return
            # The control plane's note for an agent whose harness sends nothing (Claude Code, api/hosts.py).
            await self._send_quietly(RunEventMsg(run_id=self.run_id, kind="files_in", payload={"paths": added}))
            if self._takeover:
                self._pending_added += [p for p in added if p not in self._pending_added]
                return
            self._model_busy_seen = False
            await self.harness.send(files_note(added))
            if self._model_paused:
                self._model_attempting = True

        await self._command(go)

    def _put_added(self, files: list[str]) -> list[str]:
        """Blocking: download each file to a temporary name, then move it into FILES_DIR, so a failed download
        never leaves a truncated copy there (it would be saved back over the user's file). A stop abandons the
        download. Then list the folder and record the added files; a failed listing only skips the recording."""
        downloader = self.downloader or _env_downloader()
        added: list[str] = []
        for path in files:
            if self._stop_seen or self.finished:
                break
            tmp = f"{ADDING_DIR}/adding-{uuid.uuid4().hex}"
            try:
                self.runner.put_stream(self.container, tmp, self._until_stop(downloader(self.run_id, path)))
                code, out = self.runner.exec_wait(self.container, ["sh", "-c", MOVE_IN, "mv", tmp, f"{FILES_DIR}/{path}"])
                if code != 0:
                    raise RuntimeError(f"moving it in exited {code}: {out.decode(errors='replace')[-300:]}")
            except Exception as e:  # noqa: BLE001  (a file deleted since the upload, or a stop, must not end the run)
                log.warning("run %s: added file %r not put in, skipped: %s: %s", self.run_id, path, type(e).__name__, e)
                with contextlib.suppress(Exception):
                    self.runner.exec_wait(self.container, ["rm", "-f", tmp])
                continue
            added.append(path)
        if not added:
            return added
        code, out = self.runner.exec_wait(self.container, FILES_LIST)
        if code != 0:  # e.g. the agent deleted a file mid-listing: the files are in, only the record is missing
            log.warning("run %s: listing after adding files exited %s: %s", self.run_id, code, out[-300:])
            return added
        listing = parse_file_listing(out)
        if self.files_at_start is None:
            self.files_at_start = {}
        for path in added:
            if path in listing:
                self.files_at_start[path] = listing[path]
        return added

    def _until_stop(self, chunks: Iterator[bytes]) -> Iterator[bytes]:
        """Pass the chunks on until a stop is queued or the run has finished, then raise."""
        for chunk in chunks:
            if self._stop_seen or self.finished:
                raise RuntimeError("the run is stopping")
            yield chunk

    async def login_window(self, action: str, url: str = "") -> dict:
        """The private login window (LoginWindow): run login.py as its own user and return what it printed. Off the
        command lock, like run_exec. Raises ExecRefused with the reason when it did not work."""
        if self.finished:
            raise ExecRefused("the run has ended")
        if self._stop_seen:
            raise ExecRefused("the run is stopping")
        if self.container is None or self.harness is None:
            raise ExecRefused("the run has not started yet")
        self.last_activity = time.monotonic()
        cmd = [*LOGIN, action, *([url] if action == "open" else [])]
        call = functools.partial(self.runner.exec_wait, self.container, cmd, user=LOGIN_USER, workdir="/")
        code, out = await asyncio.wait_for(asyncio.get_running_loop().run_in_executor(_EXEC_POOL, call), LOGIN_SECONDS)
        if code == SCRIPT_MISSING:
            raise ExecRefused(LOGIN_OLD_IMAGE)
        try:
            said = json.loads(out.decode(errors="replace").strip().splitlines()[-1])
        except (ValueError, IndexError):
            said = {}
        if code != 0 or not said.get("ok"):
            log.warning("run %s: login window %s exited %s: %s", self.run_id, action, code, out[-300:])
            raise ExecRefused(said.get("error") or "the login window did not work")
        return {k: v for k, v in said.items() if k != "ok"}

    async def run_exec(
        self, kind: str, command: str = "", tool: str = "", arguments: dict | None = None, timeout_s: int = 30,
        stdin: str | None = None,
    ) -> dict:
        """One RunExec (see the module doc). Shell: {"exit_code", "output" (the last EXEC_OUTPUT_MAX characters),
        "timed_out"}. Desktop: {"result": the tool's MCP result}. Raises ExecRefused, or any error of the exec.
        `stdin` (shell only): what the command reads from its input. The output is then empty."""
        if self.finished:
            raise ExecRefused("the run has ended")
        if self._stop_seen:
            raise ExecRefused("the run is stopping")
        if self._takeover:
            raise ExecRefused("the user has control of the desktop")
        if self.container is None or self.harness is None:
            raise ExecRefused("the run has not started yet")
        seconds = _exec_seconds(timeout_s)
        if kind == "desktop":
            self.last_activity = time.monotonic()  # a shell exec alone is not activity (see cpu_watch)
        if stdin is not None and kind != "shell":
            raise ExecRefused("stdin is for a shell command only")
        if kind == "shell":
            cmd = shell_cmd(command, seconds) if stdin is None else shell_stdin_cmd(command, seconds)
        elif kind == "desktop":
            if not tool or tool in NOT_RELAYED:
                raise ExecRefused(f"the desktop tool {tool!r} is not available here")
            cmd = desktop_cmd(tool, arguments or {}, seconds)
        else:
            raise ExecRefused(f"unknown kind {kind!r}")
        if self._execs >= EXEC_PER_RUN:
            raise ExecRefused(f"{EXEC_PER_RUN} commands are already running on this computer; wait for one to finish")
        self._execs += 1
        try:
            loop = asyncio.get_running_loop()
            if stdin is None:
                call = functools.partial(self.runner.exec_wait, self.container, cmd)
                code, out = await asyncio.wait_for(loop.run_in_executor(_EXEC_POOL, call), seconds + EXEC_MARGIN)
            else:
                call = functools.partial(self.runner.exec_stdin, self.container, cmd, [stdin.encode()])
                code = await asyncio.wait_for(loop.run_in_executor(_EXEC_POOL, call), seconds + EXEC_MARGIN)
                out = b""
        finally:
            self._execs -= 1
        if kind == "desktop":
            return {"result": parse_desktop_reply(out)}
        text = out.decode(errors="replace")[-EXEC_OUTPUT_MAX:]
        return {"exit_code": code, "output": text, "timed_out": code in (124, 137)}

    @property
    def saving_files(self) -> bool:
        return self._saving_files

    async def save_files(self) -> None:
        """Save now (see the module doc). Never raises and never fails the run. Sends `files_saved` with
        {"files", "bytes", "skipped", "stopped"} and, when the copy broke off, "error"."""
        if self._saving_files:
            return
        self._saving_files = True
        result: dict = {"files": 0, "bytes": 0, "skipped": 0, "stopped": False}
        try:
            if self.container is None or self.finished or self._stop_seen:
                result["error"] = "the run is not up"
            else:
                result = await self._run(self._copy_files)
        except Exception as e:  # noqa: BLE001  (a failed copy must not end the run)
            log.warning("run %s: save now failed: %s: %s", self.run_id, type(e).__name__, e)
            result["error"] = f"{type(e).__name__}: {e}"[:300]
        finally:
            self._saving_files = False
        await self._send_quietly(RunEventMsg(run_id=self.run_id, kind="files_saved", payload=result))

    def _output_cap(self) -> float:
        """The most bytes this run's saved files may take: the least of this host's own cap
        (`settings.max_output_bytes`, 0 = none) and the limit the API sent (`StartRun.output_limit_bytes`, None =
        none, 0 = no storage left). Infinity when neither is set."""
        caps = [c for c in (settings.max_output_bytes or None, self.msg.output_limit_bytes) if c is not None]
        return min(caps) if caps else math.inf

    def _copy_files(self) -> dict:
        """Blocking: upload the outputs and a Lead's shared folder as LIVE_COPY, up to the outputs' cap. A file whose
        upload fails is skipped and the rest go on; a stop ends the copy."""
        uploader = self.uploader or _env_uploader()
        cap = self._output_cap()
        out = {"files": 0, "bytes": 0, "skipped": 0, "stopped": False}
        capped = False
        sources = [self.runner.iter_outputs(self.container), self._team_outputs()]
        names = self._saved_names()
        renamed: dict[str, str] = {}
        try:
            for path, size, f in chain(*sources):
                if self._stop_seen or self.finished:
                    out["stopped"] = True
                    break
                safe = names.of(path)
                if safe is None:
                    out["skipped"] += 1
                    continue
                if capped or out["bytes"] + size > cap:
                    capped = True
                    out["skipped"] += 1
                    continue
                try:
                    uploader(self.run_id, LIVE_COPY, safe, _UntilStop(f, self._stopping), size)
                except Exception as e:  # noqa: BLE001  (one refused file must not lose the others)
                    if self._stopping():
                        out["stopped"] = True
                        break
                    log.warning("run %s: save now of %r failed, skipped: %s: %s", self.run_id, path, type(e).__name__, e)
                    out["skipped"] += 1
                    continue
                out["files"] += 1
                out["bytes"] += size
                if safe != path:
                    renamed[path] = safe
        finally:
            for it in sources:
                with contextlib.suppress(Exception):
                    it.close()
        if renamed:  # the files saved under a cleaned name: {own path: saved path} (SavedNames)
            out["renamed"] = renamed_payload(renamed)
        return out

    def _saved_names(self) -> SavedNames:
        """The names for one save of this computer's files: its outputs and, on a team's Lead, the shared folder
        under team/ (what `iter_outputs` and `_team_outputs` give)."""
        def listing() -> Iterator[str]:
            yield from self.runner.list_names(self.container, OUTPUT_DIR)
            if self.msg.team_lead and self.msg.team_id:
                for name in self.runner.list_names(self.container, TEAM_DIR):
                    if not name.startswith(TEAM_TRANSFER + "/"):
                        yield f"team/{name}"

        return SavedNames(listing)

    def _stopping(self) -> bool:
        return self._stop_seen or self.finished

    def live_copy_name(self, path: str) -> str | None:
        """The name Save files now gives the computer file `path`: `x` for /home/agent/output/x and, on a team's Lead,
        `team/x` for /home/agent/team/x (files in transfer left out). None for any other path."""
        if not isinstance(path, str) or ".." in path.split("/"):
            return None
        if path.startswith(OUTPUT_DIR + "/"):
            name = path[len(OUTPUT_DIR) + 1:]
        elif path.startswith(TEAM_DIR + "/") and self.msg.team_lead and self.msg.team_id:
            name = path[len(TEAM_DIR) + 1:]
            if name == TEAM_TRANSFER or name.startswith(TEAM_TRANSFER + "/"):
                return None
            name = f"team/{name}"
        else:
            return None
        return clean_rel_path(name)  # one file: its cleaned name, as the server works it out too (api/teams.py)

    def saving_file(self, name: str) -> bool:
        return name in self._saving_one

    async def save_file(self, path: str) -> None:
        """One file of Save now (see the module doc). Never raises and never fails the run. Sends `file_saved` with
        {"path": its name, "bytes"} or {"path", "error"}. Does nothing for a path with no name or a name already being
        copied (that copy's event answers for both)."""
        name = self.live_copy_name(path)
        if name is None or name in self._saving_one:
            return
        self._saving_one.add(name)
        result: dict = {"path": name}
        try:
            if self.container is None or self.finished or self._stop_seen:
                result["error"] = "the run is not up"
            else:
                result.update(await self._run(self._copy_file, path, name))
        except _NotCopied as e:
            result["error"] = str(e)
        except Exception as e:  # noqa: BLE001  (a failed copy must not end the run)
            log.warning("run %s: save of %r failed: %s: %s", self.run_id, path, type(e).__name__, e)
            result["error"] = ("the run is stopping" if self._stopping() else f"{type(e).__name__}: {e}")[:300]
        finally:
            self._saving_one.discard(name)
        await self._send_quietly(RunEventMsg(run_id=self.run_id, kind="file_saved", payload=result))

    def _copy_file(self, path: str, name: str) -> dict:
        """Blocking: upload the one file `path` as LIVE_COPY `name`, if it fits the outputs' cap. {"bytes"}."""
        code, _out = self.runner.exec_wait(self.container, ["sh", "-c", ONE_FILE, "sh", path])
        if code != 0:
            raise _NotCopied("the file is not there, or is not a plain file (a link or a folder)")
        cap = self._output_cap()
        parent, base = path.rsplit("/", 1)
        uploader = self.uploader or _env_uploader()
        files = self.runner.iter_tar(self.container, parent, [base])
        try:
            for got, size, f in files:
                if got != base:
                    continue
                if size > cap:
                    raise _NotCopied("the file is bigger than the storage left for this computer's files")
                uploader(self.run_id, LIVE_COPY, name, _UntilStop(f, self._stopping), size)
                return {"bytes": size}
        finally:
            with contextlib.suppress(Exception):
                files.close()
        raise _NotCopied("the file is gone")

    async def take_control(self, private: bool = False) -> None:
        self.last_activity = time.monotonic()
        self._takeover = True  # a hand_back queued right before this one has cleared it

        async def go():
            was_paused = self._model_paused
            self._end_model_pause()
            if was_paused:  # the user is using the desktop, so charging restarts
                payload = {"reason": "takeover"}
                await self._send(RunEventMsg(run_id=self.run_id, kind="model_recovered", payload=payload))
            await asyncio.wait_for(self._pause(private), PAUSE_SECONDS)

        await self._command(go, reason=PAUSE_FAILED)

    async def _pause(self, private: bool = False) -> None:
        started = time.monotonic()
        await self._wait_first_busy()
        if self.finished:
            return
        if self._baseline is None:  # an empty baseline would freeze the desktop itself
            raise RuntimeError("no baseline")
        await self.harness.interrupt()
        left = PAUSE_SECONDS - (time.monotonic() - started) - PAUSE_MARGIN
        if private:  # the recorder must still have time to stop after the freeze
            left -= RECORDER_PAUSE_SECONDS
        if left < 1:
            raise TimeoutError(f"{left:.1f} s left to freeze")
        self._frozen = await self._freeze_cmd("takeover", ",".join(self._baseline), f"{left:.1f}")
        if private:
            await self._stop_recording()
        else:
            await self._exec_ok(INPUTLOG_START)
        self._control_started = time.time()
        if self.finished:  # _forward runs outside the lock: a fatal error during the freeze ended the run
            return
        if private:
            await self._send(RunEventMsg(run_id=self.run_id, kind="recording_paused", payload={}))
        await self._send(RunEventMsg(run_id=self.run_id, kind="control_ready", payload={}))

    async def password_pause(self) -> None:
        """Make the current takeover private: keep what was logged so far, then stop the input log and the
        recorder. A repeat only resends `recording_paused`. Without a takeover in place it does nothing."""

        async def go():
            if not self._takeover or self._control_started is None:
                return
            if not self._private:
                await self._step(self._exec_ok(INPUTLOG_STOP))
                self._events_before = await self._take_input_log()
                await self._stop_recording()
            await self._send(RunEventMsg(run_id=self.run_id, kind="recording_paused", payload={}))

        await self._command(go, reason=PAUSE_FAILED)

    async def _stop_recording(self) -> None:
        await asyncio.wait_for(
            self._exec_ok(RECORDER_PAUSE, user=RECORDER_USER, workdir=REC_DIR), RECORDER_PAUSE_SECONDS
        )
        self._private = True

    async def _step(self, aw: Awaitable):
        return await asyncio.wait_for(aw, TAKEOVER_STEP_SECONDS)

    async def _take_input_log(self) -> list:
        """Read the input log and delete it. Called while the agent is frozen, because it runs as the same
        user and could read the file once thawed."""
        try:
            raw = await self._step(self._run(self.runner.read_file, self.container, INPUT_LOG))
        except Exception as e:  # the agent could have deleted it before the takeover: no events
            log.warning("run %s: input log unreadable (%s), summarizing no events", self.run_id, e)
            raw = b""
        await self._step(self._exec_ok(["rm", "-f", INPUT_LOG]))
        events = []
        for line in raw.decode(errors="replace").splitlines():
            with contextlib.suppress(ValueError):
                events.append(json.loads(line))
        return events

    async def _undo_takeover(self) -> list:
        """Undo what the takeover did (recorder, input log, freeze, flags) and return its input events."""
        step = self._step
        private = self._private
        if private:  # the recorder starts again before the agent can act
            await step(self._exec_ok(RECORDER_START, user=RECORDER_USER, workdir=REC_DIR))
            events = self._events_before
        else:
            await step(self._exec_ok(INPUTLOG_STOP))
            events = await self._take_input_log()
        self._private = False
        self._events_before = []
        await step(self._freeze_cmd("thaw", ",".join(self._frozen)))
        self._frozen = []
        self._control_started = None
        self._takeover = False
        return events

    async def hand_back(self, note: str | None) -> None:
        step = self._step

        async def go():
            private = self._private
            ended = time.time()
            started = self._control_started if self._control_started is not None else ended
            events = await self._undo_takeover()
            summary = takeover.summarize(events, note, started, ended, private=private)
            if self._pending_added:
                summary += "\n\n" + files_note(self._pending_added)
                self._pending_added = []
            self.harness.clear_retry()
            await step(self.harness.send(summary))

        await self._command(go)

    async def hold(self) -> None:
        """The credit ran out: stop the agent. A takeover ends without a summary, the user is not told to continue."""
        self._held = True

        async def go():
            self._end_model_pause()
            if self._takeover:
                await self._undo_takeover()
                self._pending_added = []
            await self._interrupt_agent()

        await self._command(go)

    async def release(self, text: str) -> None:
        """Credit was added, or the save step begins: wake the agent with `text`."""

        async def go():
            self._held = False
            self._model_busy_seen = False
            await self.harness.send(text)

        await self._command(go)

    async def stop(self, reason: str) -> None:
        async with self._lock:
            if self.finished:
                return
            self._stop_seen = True  # an error from here on must not fail the run
            began = time.monotonic()  # the preview step's time limits count from here
            self._end_model_pause()
            if self.harness is not None:
                await self._interrupt_agent()
            await self._freeze_final()
            await self._stop_events()
            try:
                skipped = await self._run(self._finish_files, None, began)
                if skipped:
                    await self._send(RunEventMsg(run_id=self.run_id, kind="system", payload=self._skipped_payload(skipped)))
                await self._send_renamed()
            except Exception:  # not an upload error (those are skipped files): the recorder or the output list
                log.exception("run %s: stop failed", self.run_id)
                await self._fail(upload=False)
                return
            snapshot = await self._take_snapshot()
            self._mark_finished()
            await self._destroy()
            self._hand_over(snapshot)
            await self._send_final(RunStatus(run_id=self.run_id, status="done", reason=reason))

    async def lost(self) -> None:
        """The computer's container is gone without a stop (it was killed, ran out of memory, or Docker was closed).
        Nothing can be read from it: what is left of it is removed and the run ends as failed, COMPUTER_LOST. Kept
        volumes stay (team saving), so the team can be started again with its files."""
        async with self._lock:
            if self.finished:
                return
            log.warning("run %s: its computer is gone without a stop", self.run_id)
            await self._fail(upload=False, reason=COMPUTER_LOST)

    async def _command(self, fn: Callable[[], Awaitable], reason: str = HARNESS_ERROR) -> None:
        async with self._lock:
            if self.finished:
                return
            try:
                await fn()
            except Exception:
                log.exception("run %s: command failed", self.run_id)
                if not self._stop_seen:  # else the queued stop ends the run, as the user asked
                    await self._fail(reason=reason)

    # -- internals ---------------------------------------------------------------------------------

    async def _forward(self) -> None:
        try:
            async for ev in self.harness.events():
                if ev.kind == "error" and self._drop_error(ev):
                    continue
                if ev.kind == "cut_off":
                    await self._on_cut_off()
                    continue
                if ev.kind == "busy":
                    self._model_busy_seen = True
                if self._is_model_recovery(ev):
                    self._end_model_pause()
                    self.harness.clear_retry()  # a failure the pause had no time to handle must not hide the next one
                    await self._send(RunEventMsg(run_id=self.run_id, kind="model_recovered", payload={}))
                self.last_activity = time.monotonic()
                await self._send(RunEventMsg(run_id=self.run_id, kind=ev.kind, payload=ev.data))
                if ev.kind == "busy" and not self._first_busy.is_set():
                    self._first_busy_at = time.monotonic()
                    self._first_busy.set()
                if ev.kind == "error":
                    log.warning("run %s: harness error %s", self.run_id, ev.data)
                    await self._fail()
                    return
        except Exception:
            log.exception("run %s: forwarding events failed", self.run_id)
            await self._fail()

    async def _on_cut_off(self) -> None:
        """Ask the agent to go on in smaller steps, unless the user has the desktop, the run is stopping, or the model
        is paused (its retry already asks the agent to continue). The send is a command, so it waits for the lock."""
        if self._takeover or self._stop_seen or self._model_paused or self.finished:
            return
        if self._cut_offs >= CUT_OFF_CONTINUES:
            log.info("run %s: reply cut off again, no continues left", self.run_id)
            return
        self._cut_offs += 1
        log.info("run %s: reply cut off at the output limit, continue %d", self.run_id, self._cut_offs)
        await self._send(RunEventMsg(run_id=self.run_id, kind="system", payload={"text": CUT_OFF_NOTE, "cut_off": True}))

        async def go():  # a takeover or stop queued first wins
            if not (self._takeover or self._stop_seen):
                await self.harness.send(CUT_OFF_TEXT)

        self._cut_off_task = asyncio.create_task(self._command(go))

    def _drop_error(self, ev) -> bool:
        """True when this `error` event is neither shown to the user nor a reason to fail the run."""
        if self._stop_seen:
            log.info("run %s: dropped harness error during the stop: %s", self.run_id, ev.data)
            return True
        reason = ev.data.get("reason")
        if reason in FATAL_ERRORS:
            return False
        if self._held:
            log.info("run %s: dropped harness error during the hold: %s", self.run_id, ev.data)
            return True
        message = str(ev.data.get("message") or "").lower()
        if OUT_OF_CREDIT in message:  # the gateway's 402, a moment before HoldRun
            log.info("run %s: dropped the gateway's out-of-credit answer: %s", self.run_id, ev.data)
            return True
        if SIZE_LIMIT in message:  # the gateway's 403, a moment before HoldRun and the save prompt
            log.info("run %s: dropped the gateway's size-limit answer: %s", self.run_id, ev.data)
            return True
        if self._takeover:
            log.info("run %s: dropped harness error during takeover: %s", self.run_id, ev.data)
            self.harness.clear_retry()
            return True
        if reason == UPSTREAM_RETRY:
            log.warning("run %s: the model is failing: %s", self.run_id, ev.data)
            self._model_attempting = False  # first: opencode emits a partial text at the abort, and that is no recovery
            self._model_failing.add(ev.data.get("failed", EXECUTOR))
            if self._model_task is None or self._model_task.done():
                self._model_task = asyncio.create_task(self._model_pause())
            else:
                self._model_failed.set()
            return True
        return False

    def _is_model_recovery(self, ev) -> bool:
        """True when, after a model attempt, this event is output from a side whose model was failing, or the `idle`
        of a turn that finished. A failed attempt clears `_model_attempting` before the abort's `idle` arrives."""
        if not self._model_attempting or self.finished:
            return False
        if ev.kind == "idle":
            return self._model_busy_seen
        if ev.kind not in ("text", "tool"):
            return False
        return (ORCHESTRATOR if ev.data.get("agent") == ORCHESTRATOR else EXECUTOR) in self._model_failing

    async def _interrupt_agent(self) -> None:
        """Stop the agent, waiting at most INTERRUPT_SECONDS. Never raises (except cancellation)."""
        try:
            await asyncio.wait_for(self.harness.interrupt(), INTERRUPT_SECONDS)
        except Exception:
            log.warning("run %s: interrupt failed, carrying on", self.run_id, exc_info=True)

    def _end_model_pause(self) -> None:
        """Cancel the pause task, unless this is it, and clear the pause. Never waits for the task: `_forward` calls
        this, and a wait there could swallow the cancel that `_stop_events` sends it."""
        task, self._model_task = self._model_task, None
        if task is not None and task is not asyncio.current_task():
            task.cancel()
        self._model_paused = False
        self._model_attempting = False
        self._model_busy_seen = False
        self._model_wake.clear()
        self._model_failed.clear()
        self._model_failing.clear()

    async def _model_step(self, fn: Callable[[], Awaitable]) -> None:
        """Run one step of the pause as a command. A queued takeover or stop ends the pause itself, so it skips `fn`."""

        async def go():
            if not (self._takeover or self._stop_seen):
                await fn()

        await self._command(go)

    async def _model_pause(self) -> None:
        """Stop the agent, then retry on a timer and on request until `_end_model_pause` or the deadline."""

        async def begin():
            await self._interrupt_agent()
            self.harness.clear_retry()
            self._model_paused = True
            await self._send(RunEventMsg(run_id=self.run_id, kind="model_paused", payload={}))

        async def stop_agent():  # opencode goes on retrying a failed call until it is aborted
            await self._interrupt_agent()
            self.harness.clear_retry()

        async def attempt():
            self.harness.clear_retry()
            self._model_attempting = False  # a recovery cancels this task, and must not do it in the middle of a send
            self._model_busy_seen = False  # first: the two-model loop can emit `busy` during the send
            await self.harness.send(MODEL_RETRY_TEXT)
            self._model_attempting = True

        await self._model_step(begin)
        if not self._model_paused:
            return
        started = time.monotonic()
        deadline = started + MODEL_PAUSE_SECONDS
        retries = 1
        while not self.finished:
            next_retry = started + MODEL_RETRY_SECONDS * retries
            await self._wait_model(min(next_retry, deadline) - time.monotonic())
            if self._model_failed.is_set():
                self._model_failed.clear()
                await self._model_step(stop_agent)
            now = time.monotonic()
            if now >= deadline:
                await self._model_step(lambda: self._fail(reason=MODEL_UNAVAILABLE))
                return
            if now >= next_retry:
                retries += 1
            elif not self._model_wake.is_set():
                continue
            self._model_wake.clear()
            await self._model_step(attempt)

    async def _wait_model(self, seconds: float) -> None:
        """Wait for a retry request or a failed retry, at most `seconds`."""
        waits = [asyncio.create_task(self._model_wake.wait()), asyncio.create_task(self._model_failed.wait())]
        try:
            await asyncio.wait(waits, timeout=max(seconds, 0), return_when=asyncio.FIRST_COMPLETED)
        finally:
            for w in waits:
                w.cancel()

    def _mark_finished(self) -> None:
        self.finished = True
        self._ended.set()

    async def _wait_first_busy(self) -> None:
        """Wait for the first busy event, at most FIRST_BUSY_WAIT s. Returns early when the run ends, and at once for a
        model-free harness (core/slots/harness/external.py), which never sends one."""
        if getattr(self.harness, "model_free", False):
            return
        waits = [asyncio.create_task(self._first_busy.wait()), asyncio.create_task(self._ended.wait())]
        try:
            await asyncio.wait(waits, timeout=FIRST_BUSY_WAIT, return_when=asyncio.FIRST_COMPLETED)
        finally:
            for w in waits:
                w.cancel()
        if self.finished:
            return
        if not self._first_busy.is_set():
            log.warning("run %s: no busy event after %s s, interrupting anyway", self.run_id, FIRST_BUSY_WAIT)
            return
        delay = self._first_busy_at + BUSY_MARGIN - time.monotonic()
        if delay > 0:
            await asyncio.sleep(delay)

    def _put_inputs(self) -> None:
        """Blocking: download each input into FILES_DIR, then list the folder as files_at_start."""
        downloader = self.downloader or _env_downloader()
        for path in self.msg.files:
            if safe_output_path(path) is None:
                raise ValueError(f"input path {path!r} is not storable")
            self.runner.put_stream(self.container, f"{FILES_DIR}/{path}", downloader(self.run_id, path))
        code, out = self.runner.exec_wait(self.container, FILES_LIST)
        if code != 0:
            raise RuntimeError(f"files folder: exited {code}: {out.decode(errors='replace')[-300:]}")
        self.files_at_start = parse_file_listing(out)

    def _sync_user_files(self, uploader: Uploader, abandon: threading.Event) -> list[str]:
        """Blocking: write back every file under FILES_DIR not in files_at_start with the same size and mtime.
        Returns skipped paths."""
        if self.files_at_start is None:
            return []  # the inputs never went in, so nothing there is the user's
        skipped: list[str] = []
        for path, size, mtime, f in self.runner.iter_files(self.container, FILES_DIR):
            saved = self.files_at_start.get(path)
            if saved is not None and saved[0] == size and abs(mtime - saved[1]) <= MTIME_TOLERANCE_S:
                continue  # unchanged since it was put
            safe = safe_output_path(path)
            if safe is None:
                log.warning("run %s: user file path %r not storable, skipped", self.run_id, path)
                skipped.append(path)
                continue
            if abandon.is_set():
                skipped.append(path)
                continue
            try:
                uploader(self.run_id, USER_FILE, safe, f, size)
            except Exception as e:  # noqa: BLE001  (a 413 or any other refusal skips only this file)
                log.warning("run %s: write-back of %r failed, skipped: %s: %s", self.run_id, path, type(e).__name__, e)
                skipped.append(path)
        return skipped

    def _finish_files(self, abandon: threading.Event | None = None, previews_from: float | None = None) -> list[str]:
        """Blocking: stop the recorder, write back changed user files, upload outputs up to the cap, then the
        video. Returns skipped paths.

        Each upload's error is handled on its own: that file is skipped and the rest still upload. Once
        `abandon` is set (the caller stopped waiting), no further upload starts."""
        abandon = abandon or threading.Event()
        video_file = f"video-{uuid.uuid4().hex}.mp4"
        code, out = self.runner.exec_wait(
            self.container, recorder_stop_cmd(video_file), user=RECORDER_USER, workdir=REC_DIR
        )
        joined = code == 0  # the MP4 is in /rec. Otherwise it is streamed out of the computer (_stream_video)
        if code == REC_NO_ROOM:
            log.info("run %s: /rec has no room for the joined recording, it is streamed instead", self.run_id)
        elif not joined:
            log.warning("run %s: recorder stop or remux exited %s: %s", self.run_id, code, out[-300:])
        uploader = self.uploader or _env_uploader()
        skipped = self._sync_user_files(uploader, abandon)
        cap = self._output_cap()
        total = 0
        capped = False
        uploaded: list[str] = []
        names = self._saved_names()
        self._renamed = {}
        for path, size, f in chain(self.runner.iter_outputs(self.container), self._team_outputs()):
            safe = names.of(path)
            if safe is None:
                log.warning("run %s: output path %r not storable, skipped", self.run_id, path)
                skipped.append(path)
                continue
            if abandon.is_set():
                skipped.append(path)
                continue
            if capped or total + size > cap:
                capped = True
                skipped.append(path)
                continue
            try:
                uploader(self.run_id, "output", safe, f, size)
            except Exception as e:  # noqa: BLE001  (one refused file must not lose the others)
                log.warning("run %s: upload of %r failed, skipped: %s: %s", self.run_id, path, type(e).__name__, e)
                skipped.append(path)
                continue
            total += size
            if safe == path:
                uploaded.append(safe)  # the files previews are made for: one saved under a cleaned name has none
            else:
                self._renamed[path] = safe
        # Previews are made while the desktop is up and uploaded after the video, so the recording never waits.
        previews = previews_from is not None and bool(uploaded) and not abandon.is_set()
        previews = previews and self._make_previews(uploaded, previews_from)
        video = False
        if joined and not abandon.is_set():
            for _path, size, f in self.runner.iter_tar(
                self.container, REC_DIR, [video_file], user=RECORDER_USER
            ):
                try:
                    uploader(self.run_id, "video", "video.mp4", f, size)
                    video = True
                except Exception as e:  # noqa: BLE001
                    log.warning("run %s: video upload failed: %s: %s", self.run_id, type(e).__name__, e)
        elif not abandon.is_set():
            video = self._stream_video(uploader, abandon)
        if not video:
            log.warning("run %s: no video uploaded", self.run_id)
        if previews and not abandon.is_set():
            self._upload_previews(uploader, uploaded, previews_from)
        return skipped

    def _stream_video(self, uploader: Uploader, abandon: threading.Event) -> bool:
        """Blocking: take the recording as recorder_stream_cmd writes it, keep it in a file on this host (an upload
        needs its size first) and upload that file. For a recording whose joined copy has no room in /rec. True once
        it is uploaded. Never raises.

        The file is `<run_id>.video.part` in the snapshot spool, where a restart of the host agent deletes what an
        earlier one left (host_agent/snapshots.py), or in the system's temporary folder without a spool."""
        folder = self.spool_dir or Path(tempfile.gettempdir())
        dest = folder / f"{self.run_id}.video.part"
        try:
            folder.mkdir(parents=True, exist_ok=True)
            result = self.runner.exec_to_file(
                self.container, recorder_stream_cmd(), dest, REC_STREAM_SECONDS, user=RECORDER_USER
            )
            if result != CopyResult.OK:
                log.warning("run %s: the recording could not be streamed: %s", self.run_id, result.value)
                return False
            size = dest.stat().st_size
            if abandon.is_set():
                return False
            with open(dest, "rb") as f:
                uploader(self.run_id, "video", "video.mp4", f, size)
            return True
        except Exception as e:  # noqa: BLE001
            log.warning("run %s: streamed video failed: %s: %s", self.run_id, type(e).__name__, e)
            return False
        finally:
            dest.unlink(missing_ok=True)

    def _team_outputs(self) -> Iterator[tuple[str, int, IO]]:
        """The Lead of an agent team keeps the team's shared folder in its outputs, under team/, so nothing is lost when
        the team's volume goes. File transfers still in flight are left out. Nothing for anyone else."""
        if not (self.msg.team_lead and self.msg.team_id):
            return
        for path, size, _mtime, f in self.runner.iter_files(self.container, TEAM_DIR):
            if path.startswith(TEAM_TRANSFER + "/"):
                continue
            yield f"team/{path}", size, f

    def _make_previews(self, outputs: list[str], began: float) -> bool:
        """Blocking, best effort: convert the uploaded outputs inside the desktop (host_agent/preview). Runs only when
        the stop began under PREVIEW_START_BEFORE seconds ago, and leaves PREVIEW_UPLOAD_RESERVE seconds before
        PREVIEW_FINISH_BY for the uploads. True when the converter ran. Never raises."""
        elapsed = time.monotonic() - began
        budget = int(min(PREVIEW_MAX_SECONDS, PREVIEW_FINISH_BY - PREVIEW_UPLOAD_RESERVE - elapsed))
        if elapsed >= PREVIEW_START_BEFORE or budget <= 0:
            log.info("run %s: no previews, finishing has taken %.0f s", self.run_id, elapsed)
            return False
        try:
            self.runner.put_files(self.container, SCRIPTS)
            cmd = ["timeout", "-k", "5", str(budget + 10), "python3", "/tmp/preview/preview.py", "--budget", str(budget)]
            code, out = self.runner.exec_wait(self.container, [*cmd, *outputs])
            log.info("run %s: previews exited %s: %s", self.run_id, code, out[-500:])
            return True
        except Exception:
            log.exception("run %s: previews failed", self.run_id)
            return False

    def _upload_previews(self, uploader, outputs: list[str], began: float) -> None:
        """Blocking, best effort: upload what the converter wrote, each file only under an uploaded output, up to
        PREVIEW_RUN_BYTES and no later than PREVIEW_FINISH_BY after the stop began. Never raises."""
        owned = set(outputs)
        total = 0
        try:
            for path, size, f in self.runner.iter_previews(self.container):
                if time.monotonic() - began > PREVIEW_FINISH_BY:
                    log.warning("run %s: finishing reached %s s, the remaining previews skipped", self.run_id, PREVIEW_FINISH_BY)
                    break
                if preview_owner(path) not in owned or safe_output_path(path) is None:
                    log.warning("run %s: preview %r belongs to no uploaded output, skipped", self.run_id, path)
                    continue
                if total + size > PREVIEW_RUN_BYTES:
                    log.warning("run %s: previews over %s bytes, the rest skipped", self.run_id, PREVIEW_RUN_BYTES)
                    break
                try:
                    uploader(self.run_id, "preview", path, f, size)
                except Exception as e:  # noqa: BLE001
                    log.warning("run %s: preview upload of %r failed: %s: %s", self.run_id, path, type(e).__name__, e)
                    continue
                total += size
        except Exception:
            log.exception("run %s: preview upload failed", self.run_id)

    async def _upload_bounded(self) -> tuple[Path, SnapshotManifest] | None:
        """Best effort for a failed run: stop the recorder, upload, then take the snapshot, all within
        FAIL_UPLOAD_SECONDS. Returns the snapshot as `_take_snapshot` does. Never raises (except cancellation)."""
        if self.container is None:
            return None
        abandon = threading.Event()
        started = time.monotonic()
        skipped: list[str] = []
        try:
            skipped = await asyncio.wait_for(self._run(self._finish_files, abandon), FAIL_UPLOAD_SECONDS)
        except TimeoutError:
            log.warning("run %s: uploads of the failed run took over %s s, destroying", self.run_id, FAIL_UPLOAD_SECONDS)
        except Exception:
            log.exception("run %s: uploads of the failed run failed", self.run_id)
        finally:
            abandon.set()  # the worker thread may still run: no further upload starts
        if skipped:
            await self._send_quietly(RunEventMsg(run_id=self.run_id, kind="system", payload=self._skipped_payload(skipped)))
        await self._send_renamed()
        return await self._take_snapshot(FAIL_UPLOAD_SECONDS - (time.monotonic() - started))

    def _snapshot_due(self) -> bool:
        return (
            self.spool_dir is not None
            and self.snapshot_sink is not None
            and self.msg.snapshot_max_bytes > 0
            and not self.msg.config.get("locked", False)
            and self.harness is not None
            and self.container is not None
        )

    async def _take_snapshot(self, budget: float = math.inf) -> tuple[Path, SnapshotManifest] | None:
        """Copy /home/agent to the spool as a tar and list the open files, within `budget` seconds, and send the
        `snapshot` event. Returns the tar and its manifest, or None when none is due or the copy failed.
        Never raises (except cancellation)."""
        if not self._snapshot_due():
            return None
        started = time.monotonic()
        open_files: list[OpenFile] = []
        if budget >= SNAPSHOT_MIN_SECONDS:
            try:
                open_files = await asyncio.wait_for(self._run(self._open_files), min(OPEN_FILES_SECONDS, budget))
            except Exception:
                log.warning("run %s: listing the open files failed, recording none", self.run_id, exc_info=True)
        left = min(SNAPSHOT_COPY_SECONDS, budget - (time.monotonic() - started))
        tar = self.spool_dir / f"{self.run_id}.tar"
        reason = CopyResult.TIMEOUT
        if left >= SNAPSHOT_MIN_SECONDS:
            try:
                manifest = SnapshotManifest(
                    run_id=self.run_id,
                    sessions=self.harness.session_ids(),
                    open_files=open_files,
                    harness_version=self.harness.version,
                )
                self.spool_dir.mkdir(parents=True, exist_ok=True)
                reason = await self._copy_home(tar, left)
                if reason == CopyResult.OK:
                    await self._run(write_spool_manifest, tar, manifest, self.msg.snapshot_max_bytes)
                    await self._send_quietly(RunEventMsg(run_id=self.run_id, kind="snapshot", payload={"status": "spooled"}))
                    return tar, manifest
            except Exception:
                log.exception("run %s: snapshot copy failed", self.run_id)
                reason = CopyResult.FAILED
                for p in (tar, spool_manifest_path(tar)):  # no tar is left in the spool without its manifest
                    p.unlink(missing_ok=True)
        log.warning("run %s: no snapshot (%s)", self.run_id, reason.value)
        payload = {"status": "skipped", "reason": reason.value}
        await self._send_quietly(RunEventMsg(run_id=self.run_id, kind="snapshot", payload=payload))
        return None

    async def _copy_home(self, tar: Path, seconds: float) -> CopyResult:
        """exec_to_file, waiting at most `seconds`. A copy still going then is a TIMEOUT: it is abandoned, and its
        tar is deleted once the thread ends, so the spool never keeps it."""
        copy = asyncio.ensure_future(
            self._run(self.runner.exec_to_file, self.container, snapshot_cmd(), tar, seconds, ok_codes=TAR_OK_CODES)
        )
        done, _ = await asyncio.wait({copy}, timeout=seconds)
        if not done:
            copy.add_done_callback(lambda _: tar.unlink(missing_ok=True))
            return CopyResult.TIMEOUT
        return copy.result()

    def _open_files(self) -> list[OpenFile]:
        """Blocking: the files the desktop apps show, from their windows, command lines and /home/agent."""
        code, out = self.runner.exec_wait(self.container, WINDOWS_CMD)
        if code != 0:
            log.warning("run %s: listing the windows exited %s", self.run_id, code)
            return []
        windows = parse_windows(out)
        if not windows:
            return []
        cmdlines: dict[int, list[str]] = {}
        for pid in sorted({w.pid for w in windows if w.pid > 0}):
            try:
                raw = self.runner.read_file(self.container, f"/proc/{pid}/cmdline")
            except Exception:  # noqa: BLE001  (the process has gone: its window is matched by title)
                continue
            cmdlines[pid] = [arg.decode("utf-8", "surrogateescape") for arg in raw.split(b"\0") if arg]
        _code, out = self.runner.exec_wait(self.container, HOME_FILES_CMD)  # a partial listing still names files
        files = [p.decode("utf-8", "surrogateescape") for p in out.split(b"\0") if p]
        return match_open_files(windows, cmdlines, files)

    def _hand_over(self, snapshot: tuple[Path, SnapshotManifest] | None) -> None:
        """Give a spooled snapshot to the sink. Never raises."""
        if snapshot is None:
            return
        tar, manifest = snapshot
        try:
            self.snapshot_sink(self.run_id, tar, manifest, self.msg.snapshot_max_bytes)
        except Exception:
            log.exception("run %s: the snapshot sink failed, %s stays in the spool", self.run_id, tar)

    @staticmethod
    def _skipped_payload(skipped: list[str]) -> dict:
        payload: dict = {"skipped": skipped[:SKIPPED_LIST_MAX]}
        if len(skipped) > SKIPPED_LIST_MAX:
            payload["skipped_count"] = len(skipped)
        return payload

    async def _freeze_final(self) -> None:
        """Freeze everything but the desktop before the files are read. Never raises, does nothing without a baseline."""
        if self._baseline is None:
            return
        try:
            seconds = f"{FINAL_FREEZE_SECONDS - 2:.1f}"
            await asyncio.wait_for(self._freeze_cmd("final", ",".join(self._baseline), seconds), FINAL_FREEZE_SECONDS)
        except Exception:
            log.warning("run %s: final freeze failed, carrying on", self.run_id, exc_info=True)

    async def _stop_events(self) -> None:
        task, self._events_task = self._events_task, None
        if task is None or task is asyncio.current_task():
            return
        task.cancel()
        with contextlib.suppress(asyncio.CancelledError, Exception):
            await task

    async def _destroy(self) -> None:
        try:
            await self._run(self.runner.destroy, self.run_id)
        except Exception:
            log.exception("run %s: destroy failed", self.run_id)

    async def _send_renamed(self) -> None:
        """Tell the server which files the stop saved under a cleaned name (`files_renamed`, {"renamed": {own path:
        saved path}}), so a result named by its own path is found among the saved files. Nothing when there is none."""
        renamed = getattr(self, "_renamed", None)
        if renamed:
            await self._send_quietly(
                RunEventMsg(run_id=self.run_id, kind="files_renamed", payload={"renamed": renamed_payload(renamed)})
            )

    async def _send_quietly(self, msg: BaseModel) -> None:
        try:
            await self._send(msg)
        except Exception:
            log.exception("run %s: sending %s failed", self.run_id, type(msg).__name__)

    async def _fail(self, upload: bool = True, reason: str = HARNESS_ERROR) -> None:
        """End the run as failed: upload what it made and take the snapshot (bounded, best effort), destroy,
        report failed."""
        if self.finished:
            return
        self._mark_finished()
        self._end_model_pause()
        await self._stop_events()
        snapshot = None
        if upload:
            await self._freeze_final()
            snapshot = await self._upload_bounded()
        await self._destroy()
        self._hand_over(snapshot)
        await self._send_final(RunStatus(run_id=self.run_id, status="failed", reason=reason))

    async def _send_final(self, msg: RunStatus) -> None:
        try:
            await self._send_quietly(msg)
        finally:
            self.reported = True


def _env_uploader() -> HttpUploader:
    return HttpUploader(os.environ["CONTROL_URL"], os.environ["HOST_TOKEN"])


def _env_downloader() -> HttpDownloader:
    return HttpDownloader(os.environ["CONTROL_URL"], os.environ["HOST_TOKEN"])
