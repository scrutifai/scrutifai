#!/usr/bin/env python3
"""gantt: a project board with a Gantt chart, kept by commands.

A Lead (an AI agent or a person) plans a job, records what happens to each task, and the board is drawn again each
time: a LibreOffice Calc workbook that stays open on the desktop, and at the end an Excel file for the person who
asked for the work. Every event gets its time from this computer's clock (UTC), so nobody types a time or a duration.

    gantt plan plan.json                  make the board, or change the plan (history is kept)
    gantt start T1                        T1 is in work now
    gantt reported T1 "file is in ..."    its worker says it is done
    gantt checked T1 "what was seen"      you checked the output yourself: done
    gantt back T1 "what failed"           not good: the next round starts
    gantt blocked T1 "why"                it cannot go on (gantt start T1 when it can)
    gantt note "..."                      a line for the log (gantt note T1 "..." for one task)
    gantt req R1 passed "..."             a requirement's result: passed, not-met or not-checked
    gantt status                          where every task stands, as text
    gantt export result.xlsx              the record of the job as an Excel file
    gantt open                            show the board on screen (a sample when there is none)

Options: --dir FOLDER (default /home/agent/team), --at HH:MM (the UTC stamp of the message that reported the event),
--owner W2 (with start or back: the task moves to another worker), plan --new (a new job: the old board is put in
old-boards/).

The plan file. Change it and run gantt plan again whenever the goal or the split of the work changes:

    {"goal": "what the owner gets, in one sentence",
     "requirements": [{"id": "R1", "text": "what is asked", "check": "how you will check it"}],
     "not_included": ["what the job leaves out"],
     "assumptions": ["what you took as given"],
     "risks": [{"risk": "what may go wrong", "sign": "how you notice it", "action": "what you do then"}],
     "tasks": [{"id": "T1", "name": "Collect the prices", "owner": "W1", "needs": [], "serves": ["R1"], "est_min": 20},
               {"id": "T2", "name": "Write the page", "owner": "W2", "needs": ["T1"], "serves": ["R1"], "est_min": 15,
                "loop": {"reviewer": "Lead", "good": "what a good result looks like", "max_rounds": 3}}]}

goal, requirements and tasks are needed, the other lists can be left out. needs: the tasks whose checked output this
task uses. serves: the requirements it is for. est_min: your estimate in minutes. loop: for a task that will likely
need more than one try.

The files, in the board's folder: BOARD.json (the plan and every event: the record), BOARD.json.bak (the state before
the last command), BOARD.ods (the drawing of it: never edit it by hand, it is drawn again).

One file, no dependency beyond Python 3.11. The live board needs LibreOffice with its Python bridge (uno), the Excel
file needs openpyxl. Both are on every ScrutifAI computer. Notes for agents: /knowledge/gantt/.
"""

from __future__ import annotations

import hashlib
import json
import math
import os
import re
import secrets
import shutil
import signal
import subprocess
import sys
import tempfile
import time
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

VERSION = "1.0.2"

STATE_NAME = "BOARD.json"
BOOK_NAME = "BOARD.ods"
FORMAT = 1
LATE = 1.5  # a task is late when it has run for more than its estimate by half
RESULTS = ("passed", "not-met", "not-checked")
UNO_URL = "uno:socket,host=127.0.0.1,port=2002;urp;StarOffice.ComponentContext"
ACCEPT = "--accept=socket,host=127.0.0.1,port=2002;urp;StarOffice.ComponentContext"
DRAW_SECONDS = 38  # the drawing may take this long; an agent's command has about 50 s
DRAW_LOCK = ".BOARD.draw.lock"
DRAW_TURN_SECONDS = 120  # a drawing may wait this long for its turn, after the command that asked for it has ended


class Fail(Exception):
    """A mistake of the caller: one line that says what is wrong and what to do. Nothing was changed."""


# -- time ------------------------------------------------------------------------------------------------------------

def now_utc() -> datetime:
    """This computer's clock in UTC, to the minute. GANTT_TEST_NOW (2026-12-30T23:50Z) replaces it in tests."""
    fixed = os.environ.get("GANTT_TEST_NOW")
    t = parse_t(fixed) if fixed else datetime.now(timezone.utc)
    return t.replace(second=0, microsecond=0)


def iso(t: datetime) -> str:
    return t.strftime("%Y-%m-%dT%H:%MZ")


def parse_t(text: str) -> datetime:
    return datetime.strptime(text, "%Y-%m-%dT%H:%MZ").replace(tzinfo=timezone.utc)


def minutes(a: datetime, b: datetime) -> int:
    return int((b - a).total_seconds() // 60)


def at_time(text: str | None, now: datetime) -> datetime:
    """The moment an --at HH:MM names: the latest such minute that is not after now (so 23:58 said at 00:10 is
    yesterday's)."""
    if text is None:
        return now
    m = re.fullmatch(r"\s*(\d{1,2})[:.](\d{2})(?:\s*UTC)?\s*", text, re.I)
    if not m or int(m.group(1)) > 23 or int(m.group(2)) > 59:
        raise Fail(f"--at {text!r} is not a time. Write it as on the message stamp, for example --at 14:05")
    t = now.replace(hour=int(m.group(1)), minute=int(m.group(2)))
    if t > now + timedelta(minutes=1):
        t -= timedelta(days=1)
    return t


def clock(t: datetime | None, day0: datetime | None = None) -> str:
    """14:05, or 00:20 +1d when it is a later day than day0."""
    if t is None:
        return ""
    text = t.strftime("%H:%M")
    if day0 is not None and t.date() != day0.date():
        text += f" +{(t.date() - day0.date()).days}d"
    return text


def span_text(mins: int) -> str:
    return f"{mins} min" if mins < 60 else f"{mins // 60} h {mins % 60:02d} min"


# -- the stored state ------------------------------------------------------------------------------------------------

def default_dir() -> str:
    if os.environ.get("GANTT_DIR"):
        return os.environ["GANTT_DIR"]
    return "/home/agent/team" if os.path.isdir("/home/agent") else os.getcwd()


def load(folder: str) -> dict | None:
    path = os.path.join(folder, STATE_NAME)
    if not os.path.exists(path):
        return None
    try:
        with open(path, encoding="utf-8") as f:
            state = json.load(f)
        if not isinstance(state, dict) or not isinstance(state.get("tasks"), list) or not isinstance(state.get("events"), list):
            raise ValueError("it is not a board")
        for ev in state["events"]:
            parse_t(ev["t"])
    except (OSError, ValueError, KeyError, TypeError) as e:
        raise Fail(f"the stored board {path} cannot be read ({e}). The state before the last command is in "
                   f"{STATE_NAME}.bak: copy it over {STATE_NAME}") from None
    if state.get("format", 1) > FORMAT:
        raise Fail(f"the board {path} was made by a newer gantt. Use that one")
    return state


def save(folder: str, state: dict) -> None:
    """Write the state so that a crash leaves either the old file or the new one, and keep the one before."""
    os.makedirs(folder, exist_ok=True)
    path = os.path.join(folder, STATE_NAME)
    tmp = path + ".new"
    with open(tmp, "w", encoding="utf-8", newline="\n") as f:
        json.dump(state, f, indent=1, ensure_ascii=False)
        f.write("\n")
        f.flush()
        os.fsync(f.fileno())
    if os.path.exists(path):
        shutil.copyfile(path, path + ".bak")
    os.replace(tmp, path)


class Lock:
    """One gantt command at a time on a board. Without fcntl (Windows) it does nothing. Drawing has a lock of its own
    (`name`), so a slow drawing holds up the next drawing and never the record."""

    def __init__(self, folder: str, name: str = ".BOARD.lock", wait: float = 10.0):
        self.path = os.path.join(folder, name)
        self.wait = wait
        self.file = None

    def __enter__(self):
        try:
            import fcntl
        except ImportError:
            return self
        os.makedirs(os.path.dirname(self.path), exist_ok=True)
        self.file = open(self.path, "w")
        for _ in range(int(self.wait * 10)):
            try:
                fcntl.flock(self.file, fcntl.LOCK_EX | fcntl.LOCK_NB)
                return self
            except OSError:
                time.sleep(0.1)
        raise Fail("another gantt command is still running on this board. Try again in a moment")

    def __exit__(self, *exc):
        if self.file:
            self.file.close()


# -- the plan file ---------------------------------------------------------------------------------------------------

ID = re.compile(r"[A-Za-z][A-Za-z0-9_.-]{0,11}")
PLAN_KEYS = {"goal", "requirements", "not_included", "assumptions", "risks", "tasks"}
TASK_KEYS = {"id", "name", "owner", "needs", "serves", "est_min", "loop"}
LOOP_KEYS = {"reviewer", "good", "max_rounds"}


def _text(value, what: str, longest: int = 600) -> str:
    if not isinstance(value, str) or not value.strip():
        raise Fail(f"{what} must be a text that is not empty")
    return " ".join(value.split())[:longest]


def _keys(obj, allowed: set, what: str) -> None:
    if not isinstance(obj, dict):
        raise Fail(f"{what} must be an object in braces {{ }}")
    extra = sorted(set(obj) - allowed)
    if extra:
        raise Fail(f"{what} has the unknown key {extra[0]!r}. The keys are: {', '.join(sorted(allowed))}")


def _list(obj: dict, key: str, what: str) -> list:
    value = obj.get(key, [])
    if not isinstance(value, list):
        raise Fail(f"{what} must be a list in brackets [ ]")
    return value


def read_plan(path: str) -> dict:
    try:
        with open(path, encoding="utf-8-sig") as f:
            plan = json.load(f)
    except OSError as e:
        raise Fail(f"the plan file {path} cannot be opened ({e.strerror or e}). Give the path of your plan file") from None
    except ValueError as e:
        raise Fail(f"{path} is not valid JSON ({e}). Correct the file and run gantt plan again. Nothing was changed") from None
    return clean_plan(plan)


def clean_plan(plan) -> dict:
    """The plan with every field checked and tidied. Fail names the first thing that is wrong."""
    _keys(plan, PLAN_KEYS, "the plan")
    out = {"goal": _text(plan.get("goal"), "goal")}
    for key in ("not_included", "assumptions"):
        out[key] = [_text(x, f"each entry of {key}") for x in _list(plan, key, key)]
    out["risks"] = []
    for i, r in enumerate(_list(plan, "risks", "risks"), 1):
        _keys(r, {"risk", "sign", "action"}, f"risk {i}")
        out["risks"].append({k: _text(r.get(k), f"{k} of risk {i}") for k in ("risk", "sign", "action")})

    reqs = _list(plan, "requirements", "requirements")
    if not reqs:
        raise Fail("the plan has no requirements. List what the owner asked for, each with the check you will use")
    out["requirements"], seen = [], set()
    for i, r in enumerate(reqs, 1):
        _keys(r, {"id", "text", "check"}, f"requirement {i}")
        rid = r.get("id")
        if not isinstance(rid, str) or not ID.fullmatch(rid):
            raise Fail(f"requirement {i} needs an id such as R{i} (a letter, then letters or digits, at most 12)")
        if rid.lower() in seen:
            raise Fail(f"the id {rid} is used twice. Every requirement and task needs its own id")
        seen.add(rid.lower())
        out["requirements"].append({"id": rid, "text": _text(r.get("text"), f"text of {rid}"),
                                    "check": _text(r.get("check"), f"check of {rid} (how you will check it)")})
    req_ids = {r["id"] for r in out["requirements"]}

    tasks = _list(plan, "tasks", "tasks")
    if not tasks:
        raise Fail("the plan has no tasks. Split the work into tasks, each with an owner and an estimate")
    out["tasks"] = []
    for i, t in enumerate(tasks, 1):
        _keys(t, TASK_KEYS, f"task {i}")
        tid = t.get("id")
        if not isinstance(tid, str) or not ID.fullmatch(tid):
            raise Fail(f"task {i} needs an id such as T{i} (a letter, then letters or digits, at most 12)")
        if tid.lower() in seen:
            raise Fail(f"the id {tid} is used twice. Every requirement and task needs its own id")
        seen.add(tid.lower())
        est = t.get("est_min")
        if isinstance(est, float) and est.is_integer():
            est = int(est)
        if not isinstance(est, int) or isinstance(est, bool) or not 1 <= est <= 6000:
            raise Fail(f"est_min of {tid} must be a whole number of minutes from 1 to 6000: your estimate of its length")
        task = {"id": tid, "name": _text(t.get("name"), f"name of {tid}", 200),
                "owner": _text(t.get("owner"), f"owner of {tid} (Lead, W1, ...)", 20), "est_min": est}
        for key in ("needs", "serves"):
            ids = _list(t, key, f"{key} of {tid}")
            if not all(isinstance(x, str) for x in ids):
                raise Fail(f"{key} of {tid} must be a list of ids, for example [\"{'T1' if key == 'needs' else 'R1'}\"]")
            task[key] = list(dict.fromkeys(ids))
        loop = t.get("loop")
        if loop is not None:
            _keys(loop, LOOP_KEYS, f"loop of {tid}")
            most = loop.get("max_rounds", 3)
            if not isinstance(most, int) or isinstance(most, bool) or not 2 <= most <= 9:
                raise Fail(f"max_rounds of {tid} must be a whole number from 2 to 9")
            task["loop"] = {"reviewer": _text(loop.get("reviewer", "Lead"), f"reviewer of {tid}", 20),
                            "good": _text(loop.get("good"), f"good of {tid} (what a good result looks like)"),
                            "max_rounds": most}
        out["tasks"].append(task)

    by_id = {t["id"]: t for t in out["tasks"]}
    for t in out["tasks"]:
        for need in t["needs"]:
            if need == t["id"]:
                raise Fail(f"{need} needs itself. Take it out of its own needs")
            if need not in by_id:
                raise Fail(f"{t['id']} needs {need}, which is not a task of the plan. The tasks are {', '.join(by_id)}")
        for rid in t["serves"]:
            if rid not in req_ids:
                raise Fail(f"{t['id']} serves {rid}, which is not a requirement of the plan. "
                           f"The requirements are {', '.join(sorted(req_ids))}")
    circle = find_circle(out["tasks"])
    if circle:
        raise Fail(f"the tasks {' > '.join(circle)} need each other in a circle. Take one of these needs out")
    return out


def find_circle(tasks: list[dict]) -> list[str] | None:
    needs = {t["id"]: t["needs"] for t in tasks}
    done: set[str] = set()

    def walk(tid: str, trail: list[str]) -> list[str] | None:
        if tid in trail:
            return trail[trail.index(tid):] + [tid]
        if tid in done:
            return None
        for need in needs.get(tid, []):
            found = walk(need, trail + [tid])
            if found:
                return found
        done.add(tid)
        return None

    for tid in needs:
        found = walk(tid, [])
        if found:
            return found
    return None


# -- what happened to each task --------------------------------------------------------------------------------------

class Run:
    """One task's history, worked out from the events."""

    def __init__(self, task: dict, day0: datetime | None = None):
        self.task = task
        self.day0 = day0  # the day the job began: later days get a mark on their times
        self.state = "waiting"  # waiting, working, reported, checked, blocked, dropped
        self.owner = task["owner"]
        self.round = 0
        self.segs: list[dict] = []    # {"kind": work|review|blocked, "owner", "a", "b" (None while open), "round"}
        self.rounds: list[dict] = []  # {"n", "owner", "start", "reported", "end", "result", "text"}
        self.first_start: datetime | None = None
        self.reported_at: datetime | None = None
        self.checked_at: datetime | None = None
        self.dropped_at: datetime | None = None
        self.last_t: datetime | None = None
        self.last_note = ""
        self.check_text = ""
        self.wrong: list[str] = []    # what went wrong, in order
        self.owners: list[str] = []   # everyone who worked on it, in order
        self.before_drop = "waiting"

    def _close(self, t: datetime) -> None:
        if self.segs and self.segs[-1]["b"] is None:
            self.segs[-1]["b"] = t

    def _open(self, kind: str, t: datetime) -> None:
        self._close(t)
        self.segs.append({"kind": kind, "owner": self.owner, "a": t, "b": None, "round": self.round})
        if kind == "work" and self.owner not in self.owners:
            self.owners.append(self.owner)

    def _new_round(self, t: datetime) -> None:
        self.round += 1
        self.rounds.append({"n": self.round, "owner": self.owner, "start": t, "reported": None, "end": None,
                            "result": "", "text": ""})

    def apply(self, ev: dict) -> None:
        kind, t, text = ev["k"], parse_t(ev["t"]), ev.get("text", "")
        self.last_t = t
        if kind == "start":
            new = ev.get("owner") or self.owner
            moved = self.first_start is not None and new != self.owner
            again = self.first_start is not None and not moved
            if moved:
                self.wrong.append(f"{clock(t, self.day0)} moved from {self.owner} to {new}" + (f": {text}" if text else ""))
                if self.rounds and not self.rounds[-1]["end"]:
                    self.rounds[-1]["owner"] += f", {new}"
            self.owner = new
            if self.round == 0 or self.rounds[-1]["end"]:  # the second: dropped, and now back in the plan
                self._new_round(t)
            self.first_start = self.first_start or t
            self.state = "working"
            self._open("work", t)
            word = f"moved to {new}" if moved else "in work again" if again else "started"
            self.last_note = word + (f": {text}" if text else "")
        elif kind == "reported":
            self.state, self.reported_at = "reported", t
            self._open("review", t)
            if self.rounds:
                self.rounds[-1]["reported"] = t
            self.last_note = "reported" + (f": {text}" if text else "")
        elif kind == "checked":
            self._close(t)
            self.state, self.checked_at, self.check_text = "checked", t, text
            if self.rounds:
                self.rounds[-1].update(end=t, result="checked", text=text)
            self.last_note = f"checked: {text}"
        elif kind == "back":
            if self.rounds:
                self.rounds[-1].update(end=t, result="sent back", text=text)
            self.wrong.append(f"{clock(t, self.day0)} round {self.round} sent back: {text}")
            if ev.get("owner") and ev["owner"] != self.owner:
                self.wrong.append(f"{clock(t, self.day0)} moved from {self.owner} to {ev['owner']}")
                self.owner = ev["owner"]
            self.checked_at = None
            self.state = "working"
            self._new_round(t)
            self._open("work", t)
            self.last_note = f"sent back: {text}"
        elif kind == "blocked":
            self.state = "blocked"
            self._open("blocked", t)
            self.wrong.append(f"{clock(t, self.day0)} blocked: {text}")
            self.last_note = f"blocked: {text}"
        elif kind == "drop":
            self._close(t)
            if self.rounds and not self.rounds[-1]["end"]:
                self.rounds[-1].update(end=t, result="dropped", text=text)
            self.before_drop = "checked" if self.state == "checked" else "waiting"
            self.state, self.dropped_at = "dropped", t
            self.last_note = "dropped from the plan"
        elif kind == "restore":
            self.state, self.dropped_at = self.before_drop, None
            self.last_note = "back in the plan"
        elif kind == "note":
            self.last_note = f"note: {text}"

    def elapsed(self, now: datetime) -> int | None:
        """Minutes from the first start to the check (or to now while it is open)."""
        if self.first_start is None:
            return None
        end = self.checked_at or self.dropped_at or now
        return max(0, minutes(self.first_start, end))

    def late(self, now: datetime) -> bool:
        mins = self.elapsed(now)
        return mins is not None and mins > self.task["est_min"] * LATE

    def work_by_owner(self, now: datetime) -> dict[str, int]:
        out: dict[str, int] = {}
        for s in self.segs:
            if s["kind"] == "work":
                out[s["owner"]] = out.get(s["owner"], 0) + max(0, minutes(s["a"], s["b"] or now))
        return out

    def blocked_min(self, now: datetime) -> int:
        return sum(max(0, minutes(s["a"], s["b"] or now)) for s in self.segs if s["kind"] == "blocked")


def replay(state: dict) -> dict[str, Run]:
    day0 = parse_t(state["created"])
    runs = {t["id"]: Run(t, day0) for t in state["tasks"]}
    for ev in state["events"]:
        run = runs.get(ev.get("task", ""))
        if run is not None:
            run.apply(ev)
    return runs


def add_event(state: dict, kind: str, t: datetime, **fields) -> dict:
    """Put an event in its place by time (after the events of the same minute)."""
    ev = {"t": iso(t), "k": kind, **{k: v for k, v in fields.items() if v not in (None, "")}}
    events = state["events"]
    at = len(events)
    while at > 0 and events[at - 1]["t"] > ev["t"]:
        at -= 1
    events.insert(at, ev)
    return ev


def find_task(state: dict, tid: str) -> dict:
    for t in state["tasks"]:
        if t["id"].lower() == str(tid).lower():
            return t
    ids = ", ".join(t["id"] for t in state["tasks"])
    raise Fail(f"there is no task {tid}. The tasks are {ids}")


def ready(state: dict, runs: dict[str, Run]) -> list[str]:
    """Waiting tasks whose inputs are all checked."""
    return [t["id"] for t in state["tasks"]
            if runs[t["id"]].state == "waiting" and all(runs[n].state == "checked" for n in t["needs"] if n in runs)]


def longest_chain(state: dict, runs: dict[str, Run], now: datetime) -> tuple[list[str], int]:
    """Among the open tasks, the chain of tasks that wait on each other with the most estimated minutes left."""
    open_tasks = {t["id"]: t for t in state["tasks"] if runs[t["id"]].state not in ("checked", "dropped")}
    best: dict[str, tuple[int, list[str]]] = {}

    def left(tid: str) -> int:
        est, spent = open_tasks[tid]["est_min"], runs[tid].elapsed(now) or 0
        return max(est - spent, 1)

    def walk(tid: str) -> tuple[int, list[str]]:
        if tid not in best:
            before = [walk(n) for n in open_tasks[tid]["needs"] if n in open_tasks]
            total, path = max(before, default=(0, []), key=lambda x: x[0])
            best[tid] = (total + left(tid), path + [tid])
        return best[tid]

    total, path = max((walk(tid) for tid in open_tasks), default=(0, []), key=lambda x: x[0])
    return path, total


def schedule(state: dict, runs: dict[str, Run], now: datetime) -> None:
    """Give every task that has not started its planned bar, from now on: after the tasks it needs, and one task at
    a time per owner. A task that has started keeps the bar it had."""
    free: dict[str, datetime] = {}
    end: dict[str, datetime] = {}
    for t in state["tasks"]:
        run = runs[t["id"]]
        if run.state == "checked":
            end[t["id"]] = run.checked_at
        elif run.first_start is not None and run.state != "dropped":
            done = max(now, run.first_start + timedelta(minutes=t["est_min"]))
            end[t["id"]] = done
            free[run.owner] = max(free.get(run.owner, now), done)
            t.setdefault("plan_start", iso(run.first_start))
            t.setdefault("plan_end", iso(run.first_start + timedelta(minutes=t["est_min"])))
    left = [t for t in state["tasks"] if runs[t["id"]].state not in ("checked", "dropped") and runs[t["id"]].first_start is None]
    while left:
        for t in left:
            if all(n in end or runs[n].state == "dropped" for n in t["needs"]):
                break
        else:  # cannot happen: the plan has no circle
            t = left[0]
        who = runs[t["id"]].owner
        begin = max([now, free.get(who, now)] + [end[n] for n in t["needs"] if n in end])
        finish = begin + timedelta(minutes=t["est_min"])
        t["plan_start"], t["plan_end"] = iso(begin), iso(finish)
        end[t["id"]] = free[who] = finish
        left.remove(t)


# -- the commands that change the board ------------------------------------------------------------------------------

def new_state(now: datetime) -> dict:
    return {"format": FORMAT, "tool": f"gantt {VERSION}", "created": iso(now), "goal": "", "not_included": [],
            "assumptions": [], "risks": [], "requirements": [], "tasks": [], "events": []}


def apply_plan(state: dict | None, plan: dict, now: datetime) -> tuple[dict, list[str]]:
    """The state with the plan put in. An old state keeps all its history: a task that is gone from the plan is
    dropped, not deleted. Returns the state and the lines to tell the caller."""
    first = state is None
    state = json.loads(json.dumps(state)) if state else new_state(now)
    runs = replay(state)
    said: list[str] = []
    changes: list[str] = []
    if not first and plan["goal"] != state["goal"]:
        changes.append("the goal changed")
    state["goal"] = plan["goal"]
    for key in ("not_included", "assumptions", "risks"):
        state[key] = plan[key]

    old_reqs = {r["id"]: r for r in state["requirements"]}
    reqs = []
    for r in plan["requirements"]:
        old = old_reqs.pop(r["id"], None)
        if old is None:
            reqs.append({**r, "result": "open", "note": "", "state": "live"})
            if not first:
                changes.append(f"{r['id']} added")
        else:
            same = old["text"] == r["text"] and old["check"] == r["check"]
            if not same or old.get("state") == "replaced":
                changes.append(f"{r['id']} changed" if not same else f"{r['id']} back")
            reqs.append({**r, "result": old["result"] if same else "open", "note": old.get("note", "") if same else "",
                         "state": "live"})
    for old in old_reqs.values():
        if old.get("state") != "replaced":
            changes.append(f"{old['id']} replaced")
        reqs.append({**old, "state": "replaced"})
    state["requirements"] = reqs

    old_tasks = {t["id"]: t for t in state["tasks"]}
    tasks = []
    for t in plan["tasks"]:
        old = old_tasks.pop(t["id"], None)
        if old is None:
            tasks.append(dict(t))
            runs[t["id"]] = Run(t)
            if not first:
                changes.append(f"{t['id']} added")
            continue
        run = runs[t["id"]]
        new = {**{k: v for k, v in old.items() if k in ("plan_start", "plan_end")}, **t}
        if run.state == "dropped":
            add_event(state, "restore", now, task=t["id"])
            changes.append(f"{t['id']} back in the plan")
        # A new owner in the plan file moves a task that is in work. A move made by a command stays as it is. A task
        # that was blocked before it ever started only gets its new owner: its inputs may not be checked yet.
        if (t["owner"] != old["owner"] and t["owner"] != run.owner and run.state in ("working", "blocked")
                and run.first_start is not None):
            add_event(state, "start", now, task=t["id"], owner=t["owner"], text="by the new plan")
            said.append(f"{t['id']} moved from {run.owner} to {t['owner']} at {clock(now)}: {run.owner}'s time is kept.")
        if old.get("est_min") != t["est_min"]:
            changes.append(f"{t['id']} est. {old.get('est_min')} to {t['est_min']} min")
        tasks.append(new)
    for old in old_tasks.values():
        if runs[old["id"]].state != "dropped":
            add_event(state, "drop", now, task=old["id"], text="dropped from the plan")
            changes.append(f"{old['id']} dropped")
        tasks.append(old)
    state["tasks"] = tasks

    runs = replay(state)
    schedule(state, runs, now)
    live = [t for t in tasks if runs[t["id"]].state != "dropped"]
    if first:
        text = f"Plan made: {len(live)} tasks for {len(plan['requirements'])} requirements"
    else:
        text = "Plan changed: " + ("; ".join(changes) if changes else "no task or requirement changed")
    add_event(state, "plan", now, text=text)
    said.insert(0, text + ".")
    served = {rid for t in live for rid in t["serves"]}
    for r in plan["requirements"]:
        if r["id"] not in served:
            said.append(f"Warning: no task serves {r['id']}. Every requirement needs a task.")
    for t in live:
        if not t["serves"]:
            said.append(f"Warning: {t['id']} serves no requirement. Is it needed?")
    return state, said


def act(state: dict, kind: str, tid: str, text: str, now: datetime, at: str | None = None,
        owner: str | None = None) -> tuple[dict, list[str]]:
    """One event on one task. Fail when the task's state does not allow it."""
    state = json.loads(json.dumps(state))
    task = find_task(state, tid)
    tid = task["id"]
    runs = replay(state)
    run = runs[tid]
    t = at_time(at, now)
    text = " ".join((text or "").split())[:600]
    if run.last_t and t < run.last_t:
        raise Fail(f"{tid}'s last event was at {clock(run.last_t)}, so --at {clock(t)} is before it. "
                   "Give the stamp of the message that reported this event")
    if run.state == "dropped":
        raise Fail(f"{tid} was dropped from the plan. Put it back in the plan file and run gantt plan")
    est = task["est_min"]
    said: list[str] = []
    loop = task.get("loop")
    of = f" of {loop['max_rounds']}" if loop else ""

    if kind == "start":
        if owner and len(owner) > 20:
            raise Fail("--owner is a member's label, such as W2")
        if run.state == "working" and (not owner or owner == run.owner):
            raise Fail(f"{tid} is already in work since {clock(run.segs[-1]['a'])} ({run.owner}). When its worker says it "
                       f"is done: gantt reported {tid}")
        if run.state == "reported":
            raise Fail(f"{tid} is reported and waits for your check: gantt checked {tid} \"what you saw\" or "
                       f"gantt back {tid} \"what failed\"")
        if run.state == "checked":
            raise Fail(f"{tid} is checked. To open it again: gantt back {tid} \"why\"")
        if run.first_start is None:
            # The inputs must have been checked by the time of the start, which --at can put in the past.
            then = replay({**state, "events": [ev for ev in state["events"] if parse_t(ev["t"]) <= t]})
            missing = [n for n in task["needs"] if then[n].state != "checked"]
            if missing and all(runs[n].state == "checked" for n in missing):
                raise Fail(f"{tid} cannot start at {clock(t)}: it needs "
                           + ", ".join(f"{n} (checked at {clock(runs[n].checked_at)})" for n in missing)
                           + ". Give --at the time its worker got the task, after that check, or leave --at out")
            open_needs = [f"{n} ({runs[n].state})" for n in missing]
            if open_needs:
                raise Fail(f"{tid} cannot start: it needs {', '.join(open_needs)}, not checked yet. Check that first, or "
                           f"take it out of {tid}'s needs in the plan file and run gantt plan")
        moved = bool(owner) and owner != run.owner
        was = run.owner
        add_event(state, "start", t, task=tid, owner=owner or run.owner, text=text)
        if moved and run.first_start:
            said.append(f"{tid} moved from {was} to {owner} at {clock(t)} UTC. {was}'s time is kept.")
        elif run.first_start:
            said.append(f"{tid} is in work again since {clock(t)} UTC, {run.owner}.")
        else:
            said.append(f"{tid} started {clock(t)} UTC, {owner or run.owner}, round 1{of}, est. {est} min.")
    elif kind == "reported":
        if run.state != "working":
            raise Fail(_not_working(tid, run, "reported"))
        add_event(state, "reported", t, task=tid, text=text)
        mins = minutes(run.first_start, t)
        said.append(f"{tid} reported {clock(t)} UTC after {mins} min (est. {est}), round {run.round}{of}.")
        if loop:
            said.append(f"Review by {loop['reviewer']}. Good means: {loop['good']}")
        said.append(f"Open the output and check it yourself, then: gantt checked {tid} \"what you saw\"   or   "
                    f"gantt back {tid} \"what failed\"")
    elif kind == "checked":
        if run.state not in ("working", "reported"):
            raise Fail(_not_working(tid, run, "checked"))
        if not text:
            raise Fail(f"say what you saw when you checked it: gantt checked {tid} \"opened the file, 40 rows, totals agree\"")
        add_event(state, "checked", t, task=tid, text=text)
        mins = minutes(run.first_start, t)
        said.append(f"{tid} checked {clock(t)} UTC: {mins} min in all (est. {est}), {run.round} round{'s' if run.round != 1 else ''}.")
        now_ready = [r for r in ready(state, replay(state)) if tid in find_task(state, r)["needs"]]
        if now_ready:
            said.append(f"Ready to start now: {', '.join(now_ready)}.")
    elif kind == "back":
        # From "in work" too, like `checked`: a worker sent a version and the Lead sends it back without `reported` first.
        if run.state not in ("working", "reported", "checked"):
            hint = f"It is {run.state}"
            raise Fail(f"{tid} cannot be sent back: {hint}. gantt back is for a task that is in work, reported or checked")
        if not text:
            raise Fail(f"say what failed, so the worker can correct it: gantt back {tid} \"the totals in column D are wrong\"")
        moved = bool(owner) and owner != run.owner
        add_event(state, "back", t, task=tid, text=text, owner=owner or run.owner)
        nxt = run.round + 1
        said.append(f"{tid} sent back {clock(t)} UTC: round {nxt}{of} starts, {owner if moved else run.owner}.")
        if loop and nxt > loop["max_rounds"]:
            said.append(f"That is more than the {loop['max_rounds']} rounds planned. Change something: a clearer task, a "
                        "smaller one, another worker or a stronger model.")
        elif not loop and nxt >= 3:
            said.append("The same task failed twice. Change something: a clearer task, a smaller one, another worker "
                        "or a stronger model.")
    elif kind == "blocked":
        if run.state not in ("working", "waiting"):
            raise Fail(_not_working(tid, run, "blocked"))
        if not text:
            raise Fail(f"say what blocks it: gantt blocked {tid} \"waits for the owner's file\"")
        add_event(state, "blocked", t, task=tid, text=text)
        said.append(f"{tid} blocked since {clock(t)} UTC: {text}. When it can go on: gantt start {tid}")
    elif kind == "note":
        add_event(state, "note", t, task=tid, text=text)
        said.append(f"Noted for {tid} at {clock(t)} UTC.")
    return state, said


def _not_working(tid: str, run: Run, verb: str) -> str:
    if run.state == "waiting":
        return (f"{tid} has not started, so it cannot be {verb}. First: gantt start {tid} --at HH:MM (the time its "
                f"worker got the task), then gantt {verb} {tid}")
    if run.state == "blocked":
        return f"{tid} is blocked. When it can go on: gantt start {tid}, then gantt {verb} {tid}"
    if run.state == "reported":
        return f"{tid} is already reported (round {run.round}). Now: gantt checked {tid} \"what you saw\" or gantt back {tid} \"what failed\""
    return f"{tid} is already checked. To open it again: gantt back {tid} \"why\""


def set_req(state: dict, rid: str, result: str, text: str, now: datetime, at: str | None = None) -> tuple[dict, list[str]]:
    state = json.loads(json.dumps(state))
    t = at_time(at, now)
    result = result.lower().replace("_", "-").replace(" ", "-")
    if result == "notmet":
        result = "not-met"
    if result not in RESULTS:
        raise Fail(f"a requirement's result is passed, not-met or not-checked, not {result!r}")
    for r in state["requirements"]:
        if r["id"].lower() == rid.lower():
            break
    else:
        ids = ", ".join(r["id"] for r in state["requirements"])
        raise Fail(f"there is no requirement {rid}. The requirements are {ids}")
    if r.get("state") == "replaced":
        raise Fail(f"{r['id']} was replaced by a change of the plan. Give the result of a requirement that is in the plan")
    text = " ".join((text or "").split())[:600]
    if result != "passed" and not text:
        raise Fail(f"say why {r['id']} is {result}: gantt req {r['id']} {result} \"what is missing\"")
    last = max((ev["t"] for ev in state["events"] if ev["k"] == "req" and ev.get("req") == r["id"]), default=None)
    if last and t < parse_t(last):
        raise Fail(f"{r['id']}'s last result was at {clock(parse_t(last))}, so --at {clock(t)} is before it. "
                   "Give a later time, or leave --at out")
    r["result"], r["note"] = result, text
    add_event(state, "req", t, req=r["id"], text=f"{result}" + (f": {text}" if text else ""))
    open_ids = [x["id"] for x in state["requirements"] if x.get("state") != "replaced" and x["result"] == "open"]
    said = [f"{r['id']} is {result}." + (f" Still open: {', '.join(open_ids)}." if open_ids else " Every requirement has a result.")]
    return state, said


# -- status as text --------------------------------------------------------------------------------------------------

def counts(state: dict, runs: dict[str, Run]) -> str:
    live = [runs[t["id"]] for t in state["tasks"]]
    n = {s: sum(1 for r in live if r.state == s) for s in ("checked", "working", "reported", "blocked", "waiting", "dropped")}
    total = len(live) - n["dropped"]
    parts = [f"{n['checked']} of {total} tasks checked"]
    for key, word in (("working", "in work"), ("reported", "waiting for a check"), ("blocked", "blocked"),
                      ("waiting", "not started"), ("dropped", "dropped")):
        if n[key]:
            parts.append(f"{n[key]} {word}")
    return ", ".join(parts)


def status_text(state: dict, folder: str, now: datetime) -> str:
    runs = replay(state)
    day0 = parse_t(state["created"])
    lines = [f"Board {folder}, {clock(now)} UTC. {counts(state, runs)}.", f"Goal: {state['goal']}"]

    def row(t: dict) -> str:
        run = runs[t["id"]]
        loop = t.get("loop")
        rnd = f"round {run.round}" + (f" of {loop['max_rounds']}" if loop else "") if run.round else ""
        took = run.elapsed(now)
        timing = f"{took} min of est. {t['est_min']}" if took is not None else f"est. {t['est_min']} min"
        late = "  LATE: past its estimate by half" if run.state != "checked" and run.late(now) else ""
        return f"  {t['id']:<5}{run.owner:<6}{t['name'][:44]:<45}{timing}{', ' + rnd if rnd else ''}{late}"

    def block(title: str, wanted: str, extra=None) -> None:
        rows = [t for t in state["tasks"] if runs[t["id"]].state == wanted]
        if rows:
            lines.append(title)
            for t in rows:
                lines.append(row(t) + (extra(t) if extra else ""))

    block("In work:", "working")
    block("Reported, waiting for your check:", "reported",
          lambda t: f"  (reported {clock(runs[t['id']].reported_at, day0)}"
                    + (f", review by {t['loop']['reviewer']}" if t.get("loop") else "") + ")")
    block("Blocked:", "blocked", lambda t: f"  ({runs[t['id']].last_note})")
    ok = ready(state, runs)
    if ok:
        lines.append("Ready to start (their inputs are checked):")
        lines += [row(t) for t in state["tasks"] if t["id"] in ok]
    waiting = [t for t in state["tasks"] if runs[t["id"]].state == "waiting" and t["id"] not in ok]
    if waiting:
        lines.append("Waiting for inputs:")
        for t in waiting:
            needs = ", ".join(f"{n} ({runs[n].state})" for n in t["needs"] if runs[n].state != "checked")
            lines.append(f"{row(t)}  needs {needs}")
    path, total = longest_chain(state, runs, now)
    if len(path) > 1:
        lines.append(f"Longest chain: {' > '.join(path)}, about {total} est. min of work left. An estimate, not a finish time.")
    reqs = [f"{r['id']} {r['result']}" for r in state["requirements"] if r.get("state") != "replaced"]
    lines.append("Requirements: " + ", ".join(reqs) + ".")
    if all(runs[t["id"]].state in ("checked", "dropped") for t in state["tasks"]):
        still = [r["id"] for r in state["requirements"] if r.get("state") != "replaced" and r["result"] == "open"]
        if still:
            lines.append(f"Every task is checked. Give each requirement its result: gantt req {still[0]} passed|not-met|not-checked")
        else:
            lines.append("Every task is checked and every requirement has a result. For the owner's copy: gantt export FILE.xlsx")
    return "\n".join(lines)


# -- the sheets, as plain data ---------------------------------------------------------------------------------------
# One description of every sheet, drawn by two writers: LibreOffice for the live board, openpyxl for the Excel file.

NAVY, GREY, LINE, WHITE = 0x1F2A44, 0x5B6472, 0xD5DAE1, 0xFFFFFF
C_PLAN, C_WORK, C_DONE, C_REVIEW, C_BLOCK, C_LATE, C_DROP, C_NOW = (
    0xCFDDF0, 0x2F6DB5, 0x3A9D5D, 0xF2B93B, 0xD64545, 0xE8833A, 0xB8BDC6, 0xE9ECF1)
STYLES: dict[str, dict] = {
    "title": {"bold": True, "size": 14, "fg": NAVY},
    "sub": {"size": 9, "fg": GREY},
    "label": {"bold": True, "fg": NAVY},
    "plain": {},
    "wrap": {"wrap": True},
    "txt": {"wrap": True, "border": True},
    "one": {"border": True},
    "mid": {"h": "c", "border": True},
    "midw": {"h": "c", "border": True, "wrap": True},
    "num": {"h": "c", "border": True},
    "head": {"bg": 0x1F3A5F, "fg": WHITE, "bold": True, "border": True},
    "headc": {"bg": 0x1F3A5F, "fg": WHITE, "bold": True, "border": True, "h": "c"},
    "group": {"bg": 0xE8EDF3, "bold": True, "fg": NAVY},
    "s_checked": {"bg": 0xDCF1E3, "h": "c", "border": True},
    "s_working": {"bg": 0xD6E4F5, "h": "c", "border": True},
    "s_reported": {"bg": 0xFBE9BD, "h": "c", "border": True},
    "s_blocked": {"bg": 0xF6D1D1, "h": "c", "border": True},
    "s_late": {"bg": 0xF9D8BF, "h": "c", "border": True},
    "s_dropped": {"fg": 0x8A919C, "italic": True, "h": "c", "border": True},
    "gone": {"fg": 0x8A919C, "italic": True, "wrap": True, "border": True},
    "gone1": {"fg": 0x8A919C, "italic": True, "border": True},
    "tick": {"size": 8, "fg": GREY},
    "day": {"size": 8, "fg": NAVY, "bold": True},
    "nowh": {"bg": NAVY, "fg": WHITE, "size": 7, "bold": True, "h": "c"},
    "g_now": {"bg": C_NOW},
    "g_plan": {"bg": C_PLAN, "size": 8, "fg": NAVY, "cell": True},
    "g_work": {"bg": C_WORK, "size": 8, "fg": WHITE, "bold": True, "cell": True},
    "g_done": {"bg": C_DONE, "size": 8, "fg": WHITE, "bold": True, "cell": True},
    "g_review": {"bg": C_REVIEW, "size": 8, "fg": NAVY, "bold": True, "cell": True},
    "g_blocked": {"bg": C_BLOCK, "size": 8, "fg": WHITE, "bold": True, "cell": True},
    "g_late": {"bg": C_LATE, "size": 8, "fg": WHITE, "bold": True, "cell": True},
    "g_drop": {"bg": C_DROP, "size": 8, "fg": WHITE, "cell": True},
}
STATE_STYLE = {"checked": "s_checked", "working": "s_working", "reported": "s_reported", "blocked": "s_blocked",
               "dropped": "s_dropped"}
STATE_WORD = {"waiting": "waiting", "working": "in work", "reported": "reported", "checked": "checked",
              "blocked": "blocked", "dropped": "dropped"}
LEGEND = (("g_plan", "plan (estimate)"), ("g_work", "in work"), ("g_review", "waiting for a check"),
          ("g_done", "checked"), ("g_late", "late"), ("g_blocked", "blocked"), ("g_drop", "dropped"))


class Sheet:
    def __init__(self, name: str, widths: list[float]):
        self.name = name
        self.widths = list(widths)  # cm
        self.cells: dict[tuple[int, int], tuple[object, str]] = {}
        self.merges: list[tuple[int, int, int]] = []  # row, first column, last column
        self.freeze = (0, 0)  # columns, rows
        self.grid = False
        self.rows = 0

    def put(self, r: int, c: int, value, style: str = "plain") -> None:
        self.cells[(r, c)] = (value, style)
        self.rows = max(self.rows, r + 1)
        while len(self.widths) <= c:
            self.widths.append(self.widths[-1] if self.widths else 2.0)

    def line(self, r: int, values: list, style) -> None:
        for c, v in enumerate(values):
            self.put(r, c, v, style[c] if isinstance(style, (list, tuple)) else style)

    def wide(self, r: int, value, style: str, last: int | None = None, first: int = 0) -> None:
        """A text over several columns. A wrapped text gets merged cells; any other runs over the empty cells."""
        self.put(r, first, value, style)
        if STYLES[style].get("wrap"):
            self.merges.append((r, first, len(self.widths) - 1 if last is None else last))


def _short(text: str, n: int) -> str:
    return text if len(text) <= n else text[: n - 1].rstrip() + "…"


def _job_times(state: dict, runs: dict[str, Run], now: datetime) -> tuple[datetime, datetime]:
    """The first and the last moment of the job so far."""
    times = [parse_t(e["t"]) for e in state["events"]] or [parse_t(state["created"])]
    return min(times + [parse_t(state["created"])]), max(times)


def _header(sh: Sheet, title: str, state: dict, runs: dict[str, Run], now: datetime, final: bool) -> int:
    first, last = _job_times(state, runs, now)
    sh.wide(0, title, "title")
    when = (f"From {first:%d %b %Y %H:%M} to {last:%d %b %H:%M} UTC" if final else f"Drawn {now:%d %b %Y %H:%M} UTC")
    sh.wide(1, f"{counts(state, runs)}. {when}. All times are UTC, from the computer's clock.", "sub")
    return 3


def sheet_scope(state: dict, runs: dict[str, Run], now: datetime, final: bool) -> Sheet:
    sh = Sheet("Scope", [1.5, 9.5, 7.5, 2.6, 6.0, 2.4])
    r = _header(sh, "Scope: what was asked", state, runs, now, final)
    sh.put(r, 0, "Goal", "label")
    sh.wide(r, state["goal"], "wrap", first=1)
    r += 2
    sh.line(r, ["ID", "Requirement", "How it is checked", "Result", "Note", "Tasks"], "head")
    sh.freeze = (0, 0)
    r += 1
    for q in state["requirements"]:
        gone = q.get("state") == "replaced"
        tasks = ", ".join(t["id"] for t in state["tasks"] if q["id"] in t["serves"] and runs[t["id"]].state != "dropped")
        result = "replaced" if gone else q["result"].replace("-", " ")
        style = "gone" if gone else "txt"
        res_style = {"passed": "s_checked", "not-met": "s_blocked", "not-checked": "s_reported"}.get(q["result"], "mid")
        sh.line(r, [q["id"], q["text"], q["check"], result, q.get("note", ""), tasks],
                [style, style, style, "s_dropped" if gone else res_style, style, style])
        r += 1
    r += 1
    sh.put(r, 0, "Not included", "label")
    sh.merges.append((r, 0, 1))
    r += 1
    for item in state["not_included"] or ["Nothing was named."]:
        sh.wide(r, f"- {item}", "wrap")
        r += 1
    return sh


def sheet_tasks(state: dict, runs: dict[str, Run], now: datetime, final: bool) -> Sheet:
    day0 = parse_t(state["created"])
    if final:
        heads = ["ID", "Task", "Worker", "Needs", "For", "How it ended", "Rounds", "Est. min", "Start", "End", "Min",
                 "What went wrong", "What was seen at the check"]
        sh = Sheet("Tasks", [1.2, 6.2, 2.0, 1.6, 1.6, 2.2, 1.5, 1.6, 1.9, 1.9, 1.4, 9.0, 9.0])
    else:
        heads = ["ID", "Task", "Owner", "Needs", "For", "State", "Round", "Est. min", "Start", "Reported", "Checked",
                 "Min", "Last"]
        sh = Sheet("Tasks", [1.2, 6.6, 1.5, 1.5, 1.5, 2.0, 1.5, 1.6, 1.7, 1.9, 1.9, 1.3, 7.3])
    r = _header(sh, "Tasks: who did what, and how it went" if final else "Tasks", state, runs, now, final)
    sh.line(r, heads, ["head", "head"] + ["headc"] * (len(heads) - 3) + ["head"] if not final
            else ["head", "head"] + ["headc"] * 9 + ["head", "head"])
    sh.freeze = (2, r + 1)
    r += 1
    for t in state["tasks"]:
        run = runs[t["id"]]
        loop = t.get("loop")
        rnd = (f"{run.round} of {loop['max_rounds']}" if loop else str(run.round)) if run.round else ""
        took = run.elapsed(now)
        late = took is not None and took > t["est_min"] * LATE
        word = STATE_WORD[run.state]
        if run.state == "waiting" and t["id"] in ready(state, runs):
            word = "ready"
        st = STATE_STYLE.get(run.state, "mid")
        base = "gone" if run.state == "dropped" else "txt"
        num = "s_late" if late else "num"
        if final:
            owners = ", ".join(run.owners) or run.owner
            end = run.checked_at or run.dropped_at
            sh.line(r, [t["id"], t["name"], owners, ", ".join(t["needs"]), ", ".join(t["serves"]), word, run.round or "",
                        t["est_min"], clock(run.first_start, day0), clock(end, day0), "" if took is None else took,
                        "\n".join(run.wrong), run.check_text],
                    [base, base, "midw", "midw", "midw", st, "mid", "num", "mid", "mid", num, base, base])
        else:
            sh.line(r, [t["id"], t["name"], run.owner, ", ".join(t["needs"]), ", ".join(t["serves"]), word, rnd,
                        t["est_min"], clock(run.first_start, day0), clock(run.reported_at, day0),
                        clock(run.checked_at, day0), "" if took is None else took, _short(run.last_note, 110)],
                    [base, base, "mid", "midw", "midw", st, "mid", "num", "mid", "mid", "mid", num, base])
        r += 1
    r += 1
    sh.wide(r, "Min: minutes from the first start to the check (so far, for an open task). Orange: past its estimate "
               "by half. Est. min is the Lead's estimate.", "sub")
    return sh


def axis(first: datetime, last: datetime, most: int) -> tuple[datetime, int, int]:
    """The time columns: where they start, minutes per column, and how many."""
    for step in (1, 2, 5, 10, 15, 20, 30, 60, 120, 180, 240, 360, 720, 1440):
        start = first.replace(hour=0, minute=0) + timedelta(minutes=(first.hour * 60 + first.minute) // step * step)
        if (minutes(start, last) // step) + 2 <= most:
            break
    count = max(minutes(start, last) // step + 2, min(most, 24))
    return start, step, count


def _owner_order(name: str):
    return (0 if name.lower() == "lead" else 1, [int(p) if p.isdigit() else p for p in re.split(r"(\d+)", name)])


def sheet_gantt(state: dict, runs: dict[str, Run], now: datetime, final: bool, most: int = 46) -> Sheet:
    first, last = _job_times(state, runs, now)
    ends = [parse_t(t["plan_end"]) for t in state["tasks"] if t.get("plan_end") and runs[t["id"]].state != "dropped"]
    edge = max([last] + ends + ([] if final else [now]))
    start, step, count = axis(first, edge, most)
    fixed = [1.2, 6.3, 1.8, 1.2, 1.0, 1.0]
    wide = round(min(0.9, max(0.42, 18.4 / count)), 2)  # the time columns fill the width of the screen
    sh = Sheet("Gantt", fixed + [wide] * count)
    base = len(fixed)
    r = _header(sh, "Gantt chart: plan and what really happened", state, runs, now, final)
    path, _ = longest_chain(state, runs, now)
    # The key: coloured cells in the time columns, each with its word beside it.
    sh.put(r - 1, 0, "Key", "label")
    col = base
    key_row = r - 1
    for style, word in LEGEND:
        width = math.ceil((len(word) * 0.13 + 0.45) / wide)
        if col + 1 >= base + count:
            break
        sh.put(key_row, col, "", style)
        sh.put(key_row, col + 1, word, "tick")
        col += width + 1
    sh.put(key_row, 1, "A number in a bar is the round. A name is the worker who took the task over.", "sub")
    sh.merges.append((key_row, 1, base - 1))

    # Two header rows: the day, and the clock time at round moments.
    label_every = next(n for n in (5, 10, 15, 30, 60, 120, 180, 360, 720, 1440, 2880, 5760) if n >= 4 * step)
    head = r
    sh.freeze = (base, head + 2)
    sh.line(head + 1, ["ID", "Task", "State", "Round", "Est.", "Min"], ["head", "head", "headc", "headc", "headc", "headc"])
    for c0 in range(base):
        sh.put(head, c0, "", "head")
    now_col = minutes(start, now) // step if not final and start <= now else None
    # The upper row has the day the chart starts on and the mark of the present time. The lower row has the clock
    # times, and the new day where midnight falls.
    for i in range(count):
        t = start + timedelta(minutes=i * step)
        mins = t.hour * 60 + t.minute
        if mins == 0 and i > 0:
            sh.put(head + 1, base + i, t.strftime("%d %b"), "day")
        elif mins % label_every == 0:
            sh.put(head + 1, base + i, t.strftime("%H:%M"), "tick")
    if now_col is None or now_col > math.ceil(1.6 / wide):
        sh.put(head, base, start.strftime("%d %b %Y"), "day")
    if now_col is not None and now_col < count:
        sh.put(head, base + now_col, "now", "nowh")
        last_col = min(base + now_col + max(0, math.ceil(0.8 / wide) - 1), base + count - 1)
        if last_col > base + now_col:
            sh.merges.append((head, base + now_col, last_col))
    r = head + 2

    def cols(a: datetime, b: datetime) -> range:
        lo = max(0, minutes(start, a) // step)
        hi = max(lo + 1, math.ceil(minutes(start, b) / step))
        return range(lo, min(hi, count))

    owners = sorted({runs[t["id"]].owner for t in state["tasks"]}, key=_owner_order)
    for owner in owners:
        mine = [t for t in state["tasks"] if runs[t["id"]].owner == owner]
        done = sum(1 for t in mine if runs[t["id"]].state == "checked")
        live = sum(1 for t in mine if runs[t["id"]].state != "dropped")
        for c0 in range(base + count):
            sh.put(r, c0, "", "group")
        sh.put(r, 0, f"{owner}: {done} of {live} checked", "group")
        sh.merges.append((r, 0, base - 1))
        r += 1
        for t in mine:
            run = runs[t["id"]]
            loop = t.get("loop")
            rnd = (f"{run.round} of {loop['max_rounds']}" if loop else str(run.round)) if run.round else ""
            took = run.elapsed(now)
            late = took is not None and took > t["est_min"] * LATE
            word = STATE_WORD[run.state]
            if run.state == "waiting" and t["id"] in ready(state, runs):
                word = "ready"
            gone = run.state == "dropped"
            mark = " *" if t["id"] in path and len(path) > 1 else ""
            sh.line(r, [t["id"] + mark, _short(t["name"], 40), word, rnd, t["est_min"], "" if took is None else took],
                    ["gone1" if gone else "one", "gone1" if gone else "one", STATE_STYLE.get(run.state, "mid"), "mid", "num",
                     "s_late" if late else "num"])
            row: dict[int, tuple[str, str]] = {}
            if now_col is not None and now_col < count:
                row[now_col] = ("", "g_now")
            if t.get("plan_start") and not gone:
                for i in cols(parse_t(t["plan_start"]), parse_t(t["plan_end"])):
                    row[i] = ("", "g_plan")
            late_from = run.first_start + timedelta(minutes=int(t["est_min"] * LATE)) if run.first_start else None
            before_owner, before_round = None, 0
            rank = {"g_now": 0, "g_plan": 0, "g_drop": 1, "g_work": 1, "g_late": 1, "g_done": 1, "g_review": 2, "g_blocked": 3}
            for s in run.segs:
                b = s["b"] or now
                span = cols(s["a"], b)
                for i in span:
                    at = start + timedelta(minutes=i * step)
                    if s["kind"] == "blocked":
                        style = "g_blocked"
                    elif gone:
                        style = "g_drop"
                    elif s["kind"] == "review":
                        style = "g_review"
                    elif run.state == "checked":
                        style = "g_done"
                    elif late_from and at + timedelta(minutes=step) > late_from:
                        style = "g_late"
                    else:
                        style = "g_work"
                    # In a column that holds two things, a block shows over a wait for a check, and that over work.
                    text, old = row.get(i, ("", "g_plan"))
                    row[i] = (text, style if rank[style] >= rank[old] else old)
                if s["kind"] == "work" and span:
                    text = ""
                    if s["round"] != before_round and (s["round"] > 1 or loop):
                        text = str(s["round"])
                    if before_owner is not None and s["owner"] != before_owner:
                        text = (text + " " + s["owner"]).strip()
                    if text:
                        had = row[span[0]][0]
                        row[span[0]] = ((had + " " + text).strip(), row[span[0]][1])
                    before_owner, before_round = s["owner"], s["round"]
            for i, (text, style) in row.items():
                sh.put(r, base + i, text, style)
            r += 1
    r += 1
    note = "* on the longest chain of open tasks. " if len(path) > 1 else ""
    sh.wide(r, f"{note}One column is {step} min. The light bar is the plan made at the time (an estimate). "
               "The strong bar is what happened.", "sub")
    return sh


def sheet_risks(state: dict, runs: dict[str, Run], now: datetime, final: bool) -> Sheet:
    sh = Sheet("Risks", [1.0, 9.0, 9.0, 9.0])
    r = _header(sh, "Risks and assumptions", state, runs, now, final)
    sh.line(r, ["No.", "Risk", "The sign that it is happening", "What to do then"], "head")
    r += 1
    for i, risk in enumerate(state["risks"], 1):
        sh.line(r, [i, risk["risk"], risk["sign"], risk["action"]], ["mid", "txt", "txt", "txt"])
        r += 1
    if not state["risks"]:
        sh.wide(r, "No risk was named.", "sub")
        r += 1
    r += 1
    sh.put(r, 0, "Assumptions", "label")
    sh.merges.append((r, 0, 1))
    r += 1
    for item in state["assumptions"] or ["None was named."]:
        sh.wide(r, f"- {item}", "wrap")
        r += 1
    return sh


EVENT_WORD = {"plan": "plan", "start": "started", "reported": "reported", "checked": "checked", "back": "sent back",
              "blocked": "blocked", "note": "note", "req": "requirement", "drop": "dropped", "restore": "back in plan"}


def sheet_log(state: dict, runs: dict[str, Run], now: datetime, final: bool) -> Sheet:
    day0 = parse_t(state["created"])
    sh = Sheet("Log", [2.4, 1.5, 1.6, 2.5, 19.0])
    r = _header(sh, "Log: everything that happened, in order" if final else "Log: newest first", state, runs, now, final)
    sh.line(r, ["Time", "Task", "Who", "What", "Details"], ["headc", "headc", "headc", "head", "head"])
    sh.freeze = (0, r + 1)
    r += 1
    then = {t["id"]: Run(t) for t in state["tasks"]}  # each task as it was at the time of the event
    first: dict[str, str] = {}
    for ev in state["events"]:  # before its first start a task belongs to the worker who then started it
        if ev["k"] == "start" and ev.get("owner"):
            first.setdefault(ev["task"], ev["owner"])
    for tid, who in first.items():
        if tid in then:
            then[tid].owner = who
    rows = []
    for ev in state["events"]:
        tid = ev.get("task", "")
        what = EVENT_WORD.get(ev["k"], ev["k"])
        who = ""
        if tid in then:
            before, started = then[tid].owner, then[tid].first_start
            then[tid].apply(ev)
            who = then[tid].owner
            if ev["k"] == "start":
                what = "moved" if started and who != before else "in work again" if started else "started"
        rows.append([clock(parse_t(ev["t"]), day0), tid or ev.get("req", ""), who, what, ev.get("text", "")])
    for values in (rows if final else reversed(rows)):
        sh.line(r, values, ["mid", "mid", "mid", "txt", "txt"])
        r += 1
    return sh


def sheet_rounds(state: dict, runs: dict[str, Run], now: datetime) -> Sheet:
    day0 = parse_t(state["created"])
    sh = Sheet("Rounds", [1.2, 6.2, 1.5, 2.6, 1.9, 1.9, 1.9, 1.4, 2.4, 12.0])
    r = _header(sh, "Rounds: each try of each task", state, runs, now, True)
    sh.line(r, ["ID", "Task", "Round", "Worker", "Start", "Reported", "End", "Min", "Result", "What was said"],
            ["head", "head"] + ["headc"] * 7 + ["head"])
    sh.freeze = (2, r + 1)
    r += 1
    for t in state["tasks"]:
        for rd in runs[t["id"]].rounds:
            end = rd["end"]
            took = minutes(rd["start"], end) if end else ""
            style = {"checked": "s_checked", "sent back": "s_reported", "dropped": "s_dropped"}.get(rd["result"], "mid")
            sh.line(r, [t["id"], t["name"], rd["n"], rd["owner"], clock(rd["start"], day0), clock(rd["reported"], day0),
                        clock(end, day0), took, rd["result"] or "open", rd["text"]],
                    ["txt", "txt", "mid", "mid", "mid", "mid", "mid", "num", style, "txt"])
            r += 1
    if r == 4:
        sh.wide(r, "No task was started.", "sub")
    return sh


def sheet_summary(state: dict, runs: dict[str, Run], now: datetime) -> Sheet:
    sh = Sheet("Summary", [3.2, 8.4, 6.4, 2.3, 2.3, 2.6, 2.4, 2.6])
    first, last = _job_times(state, runs, now)
    sh.wide(0, "Project record", "title")
    sh.wide(1, f"From {first:%d %b %Y %H:%M} to {last:%d %b %Y %H:%M} UTC ({span_text(minutes(first, last))}). "
               "All times are UTC, taken from the computer's clock when each event was recorded.", "sub")
    r = 3
    sh.put(r, 0, "What was asked", "label")
    sh.wide(r, state["goal"], "wrap", first=1)
    r += 1
    live_reqs = [q for q in state["requirements"] if q.get("state") != "replaced"]
    n = {k: sum(1 for q in live_reqs if q["result"] == k) for k in ("passed", "not-met", "not-checked", "open")}
    parts = [f"{n['passed']} of {len(live_reqs)} requirements passed"]
    parts += [f"{n[k]} {w}" for k, w in (("not-met", "not met"), ("not-checked", "not checked"), ("open", "without a result")) if n[k]]
    sh.put(r, 0, "Was it met", "label")
    sh.wide(r, ", ".join(parts) + ".", "wrap", first=1)
    r += 1
    back = sum(1 for x in runs.values() if any(rd["result"] == "sent back" for rd in x.rounds))
    moved = sum(1 for x in runs.values() if len(x.owners) > 1)
    blocked = sum(1 for x in runs.values() if any(s["kind"] == "blocked" for s in x.segs))
    extra = [f"{k} {w}" for k, w in ((back, "sent back at least once"), (moved, "moved to another worker"), (blocked, "blocked for a time")) if k]
    sh.put(r, 0, "The work", "label")
    sh.wide(r, counts(state, runs) + "." + (" " + ", ".join(extra) + "." if extra else ""), "wrap", first=1)
    r += 2

    sh.line(r, ["Requirement", "What was asked", "How it was checked", "Result", "Note"], "head")
    sh.merges.append((r, 4, 7))
    r += 1
    for q in state["requirements"]:
        gone = q.get("state") == "replaced"
        style = "gone" if gone else "txt"
        res = {"passed": "s_checked", "not-met": "s_blocked", "not-checked": "s_reported"}.get(q["result"], "mid")
        sh.line(r, [q["id"], q["text"], q["check"], "replaced" if gone else q["result"].replace("-", " "), q.get("note", "")],
                [style, style, style, "s_dropped" if gone else res, style])
        sh.merges.append((r, 4, 7))
        r += 1
    r += 1

    sh.line(r, ["Worker", "Tasks", "", "Checked", "Open", "Min in work", "Sent back", "Blocked min"],
            ["head", "head", "head", "headc", "headc", "headc", "headc", "headc"])
    sh.merges.append((r, 1, 2))
    r += 1
    people: dict[str, dict] = {}
    for t in state["tasks"]:
        run = runs[t["id"]]
        # Everyone with time on the task, also a worker it was only blocked under before another one started it.
        for name in (list(dict.fromkeys(s["owner"] for s in run.segs)) or [run.owner]):
            p = people.setdefault(name, {"tasks": [], "checked": 0, "open": 0, "work": 0, "back": 0, "blocked": 0})
            p["tasks"].append(t["id"])
        last_owner = run.owner
        p = people[last_owner] if last_owner in people else people.setdefault(
            last_owner, {"tasks": [t["id"]], "checked": 0, "open": 0, "work": 0, "back": 0, "blocked": 0})
        if run.state == "checked":
            p["checked"] += 1
        elif run.state != "dropped":
            p["open"] += 1
        for name, mins in run.work_by_owner(now).items():
            people[name]["work"] += mins
        for rd in run.rounds:
            if rd["result"] == "sent back":
                worker = next(s["owner"] for s in reversed(run.segs) if s["kind"] == "work" and s["round"] == rd["n"])
                people[worker]["back"] += 1
        for s in run.segs:
            if s["kind"] == "blocked":
                people[s["owner"]]["blocked"] += max(0, minutes(s["a"], s["b"] or now))
    for name in sorted(people, key=_owner_order):
        p = people[name]
        sh.line(r, [name, ", ".join(dict.fromkeys(p["tasks"])), "", p["checked"], p["open"], p["work"], p["back"], p["blocked"]],
                ["txt", "txt", "txt", "num", "num", "num", "num", "num"])
        sh.merges.append((r, 1, 2))
        r += 1
    r += 1
    sh.wide(r, "Min in work: minutes between a start and the report, per worker. Sent back: rounds of that worker "
               "that did not pass the check. A task is counted as checked for the worker who finished it.", "sub")
    r += 2
    for title, items in (("Not included", state["not_included"]), ("Assumptions", state["assumptions"])):
        if items:
            sh.put(r, 0, title, "label")
            for item in items:
                sh.wide(r, f"- {item}", "wrap", first=1)
                r += 1
            r += 1
    sh.wide(r, "The other sheets: Tasks (every task, who did it, how it went), Rounds (each try), Gantt (the chart), "
               "Risks, Log (every event with its time).", "sub")
    return sh


def live_sheets(state: dict, now: datetime) -> list[Sheet]:
    runs = replay(state)
    return [sheet_scope(state, runs, now, False), sheet_tasks(state, runs, now, False),
            sheet_gantt(state, runs, now, False), sheet_risks(state, runs, now, False),
            sheet_log(state, runs, now, False)]


def export_sheets(state: dict, now: datetime) -> list[Sheet]:
    runs = replay(state)
    return [sheet_summary(state, runs, now), sheet_tasks(state, runs, now, True), sheet_rounds(state, runs, now),
            sheet_gantt(state, runs, now, True, most=60), sheet_risks(state, runs, now, True),
            sheet_log(state, runs, now, True)]


# -- the Excel file --------------------------------------------------------------------------------------------------

_BAD_XML = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f]")


def write_xlsx(sheets: list[Sheet], path: str, title: str) -> None:
    try:
        from openpyxl import Workbook
        from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
        from openpyxl.utils import get_column_letter
    except ImportError:
        raise Fail("the Excel file needs the Python library openpyxl, which this computer lacks") from None
    wb = Workbook()
    wb.remove(wb.active)
    wb.properties.creator = wb.properties.lastModifiedBy = "ScrutifAI gantt"
    wb.properties.title = "Project record"
    side = Side(style="thin", color=f"{LINE:06X}")
    white = Side(style="thin", color="FFFFFF")
    made: dict[str, tuple] = {}

    def look(name: str) -> tuple:
        if name not in made:
            s = STYLES[name]
            font = Font(name="Calibri", size=s.get("size", 10), bold=s.get("bold", False), italic=s.get("italic", False),
                        color=f"{s.get('fg', 0x1A1A1A):06X}")
            fill = PatternFill("solid", start_color=f"{s['bg']:06X}") if "bg" in s else None
            align = Alignment(horizontal={"c": "center", "r": "right"}.get(s.get("h"), "left"), vertical="top",
                              wrap_text=s.get("wrap", False))
            edge = side if s.get("border") else white if s.get("cell") else None
            border = Border(left=edge, right=edge if s.get("border") else None, top=edge, bottom=edge) if edge else None
            made[name] = (font, fill, align, border)
        return made[name]

    for sh in sheets:
        ws = wb.create_sheet(sh.name)
        ws.sheet_view.showGridLines = False
        for i, cm in enumerate(sh.widths):
            ws.column_dimensions[get_column_letter(i + 1)].width = round(max(0.5, (cm / 2.54 * 96 - 5) / 7), 2)  # Excel counts in characters
        for (r, c), (value, style) in sh.cells.items():
            cell = ws.cell(row=r + 1, column=c + 1)
            if isinstance(value, str):
                value = _BAD_XML.sub(" ", value)
                cell.value = value
                cell.data_type = "s"  # text stays text, also when it starts with =
            elif value is not None:
                cell.value = value
            font, fill, align, border = look(style)
            cell.font, cell.alignment = font, align
            if fill:
                cell.fill = fill
            if border:
                cell.border = border
        for r, c1, c2 in sh.merges:
            if c2 > c1:
                ws.merge_cells(start_row=r + 1, start_column=c1 + 1, end_row=r + 1, end_column=c2 + 1)
        if sh.freeze != (0, 0):
            ws.freeze_panes = ws.cell(row=sh.freeze[1] + 1, column=sh.freeze[0] + 1)
        ws.page_setup.orientation = "landscape"
        ws.page_setup.fitToWidth, ws.page_setup.fitToHeight = 1, 0
        ws.sheet_properties.pageSetUpPr.fitToPage = True
    wb.active = 0
    tmp = path + ".new"
    wb.save(tmp)
    os.replace(tmp, path)


# -- the live board in LibreOffice -----------------------------------------------------------------------------------

def _connect(start: bool, wait: float):
    """LibreOffice's desktop over its Python bridge, starting LibreOffice (with no window) when it is not running."""
    import uno  # noqa: F401
    from com.sun.star.connection import NoConnectException

    local = uno.getComponentContext()
    resolver = local.ServiceManager.createInstanceWithContext("com.sun.star.bridge.UnoUrlResolver", local)
    started = False
    end = time.monotonic() + wait
    while True:
        try:
            ctx = resolver.resolve(UNO_URL)
            return ctx.ServiceManager.createInstanceWithContext("com.sun.star.frame.Desktop", ctx)
        except NoConnectException:
            if not start or time.monotonic() > end:
                raise RuntimeError("LibreOffice is not running") from None
            if not started:
                exe = "/usr/bin/soffice" if os.path.exists("/usr/bin/soffice") else shutil.which("soffice")
                if not exe:
                    raise RuntimeError("LibreOffice is not installed") from None
                subprocess.Popen([exe, ACCEPT, "--nologo", "--norestore", "--nodefault"], stdin=subprocess.DEVNULL,
                                 stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
                started = True
            time.sleep(0.5)


def _prop(name: str, value):
    from com.sun.star.beans import PropertyValue
    p = PropertyValue()
    p.Name, p.Value = name, value
    return p


def _find(desktop, url: str):
    it = desktop.Components.createEnumeration()
    while it.hasMoreElements():
        doc = it.nextElement()
        try:
            if doc.URL == url:
                return doc
        except Exception:  # noqa: BLE001  (a component that is not a document)
            continue
    return None


def _styles(doc) -> None:
    """The board's looks as cell styles of the document, made once."""
    from com.sun.star.lang import Locale
    from com.sun.star.table import BorderLine2
    from com.sun.star.table.CellHoriJustify import CENTER, LEFT, RIGHT

    family = doc.StyleFamilies.getByName("CellStyles")
    for name, s in STYLES.items():
        full = "gantt_" + name
        if family.hasByName(full):
            continue
        st = doc.createInstance("com.sun.star.style.CellStyle")
        family.insertByName(full, st)
        st.CharFontName = "Carlito"
        st.CharLocale = Locale("zxx", "", "")  # no language: the spelling check leaves names and ids alone
        st.CharHeight = float(s.get("size", 10))
        st.CharColor = s.get("fg", 0x1A1A1A)
        st.CharWeight = 150.0 if s.get("bold") else 100.0
        if s.get("italic"):
            st.CharPosture = uno_enum("com.sun.star.awt.FontSlant", "ITALIC")
        if "bg" in s:
            st.CellBackColor = s["bg"]
        st.HoriJustify = {"c": CENTER, "r": RIGHT}.get(s.get("h"), LEFT)
        st.VertJustify = 1  # top
        st.IsTextWrapped = bool(s.get("wrap"))
        colour = LINE if s.get("border") else WHITE if s.get("cell") else None
        if colour is not None:
            line = BorderLine2()
            line.Color, line.OuterLineWidth, line.LineWidth = colour, 18, 18
            st.TopBorder = st.BottomBorder = st.LeftBorder = line
            if s.get("border"):  # a bar has no line on its right: Calc draws a thin stripe of the bar's colour past it
                st.RightBorder = line


def uno_enum(kind: str, name: str):
    import uno
    return uno.Enum(kind, name)


def _draw_sheet(doc, sh: Sheet, index: int) -> None:
    from com.sun.star.sheet.CellFlags import (ANNOTATION, DATETIME, EDITATTR, FORMATTED, FORMULA, HARDATTR, OBJECTS,
                                              STRING, STYLES as F_STYLES, VALUE)
    sheets = doc.Sheets
    if not sheets.hasByName(sh.name):
        sheets.insertNewByName(sh.name, min(index, sheets.Count))
    s = sheets.getByName(sh.name)
    width = len(sh.widths)
    cur = s.createCursor()
    cur.gotoEndOfUsedArea(False)
    used = cur.RangeAddress
    old = s.getCellRangeByPosition(0, 0, max(used.EndColumn, width - 1), max(used.EndRow, sh.rows))
    old.merge(False)
    old.clearContents(VALUE | DATETIME | STRING | ANNOTATION | FORMULA | HARDATTR | F_STYLES | OBJECTS | EDITATTR | FORMATTED)
    old.CellStyle = "gantt_plain"
    if sh.rows:
        data = [[""] * width for _ in range(sh.rows)]
        for (r, c), (value, _) in sh.cells.items():
            data[r][c] = "" if value is None else float(value) if isinstance(value, (int, float)) else str(value)
        s.getCellRangeByPosition(0, 0, width - 1, sh.rows - 1).setDataArray(tuple(tuple(row) for row in data))
        by_row: dict[int, list[tuple[int, str]]] = {}
        for (r, c), (_, style) in sh.cells.items():
            by_row.setdefault(r, []).append((c, style))
        for r, items in by_row.items():
            items.sort()
            c1, style = items[0]
            c2 = c1
            for c, st in items[1:] + [(-1, "")]:
                if st == style and c == c2 + 1:
                    c2 = c
                    continue
                if style != "plain":
                    s.getCellRangeByPosition(c1, r, c2, r).CellStyle = "gantt_" + style
                c1, c2, style = c, c, st
    for r, c1, c2 in sh.merges:
        if c2 > c1:
            s.getCellRangeByPosition(c1, r, c2, r).merge(True)
    c1 = 0
    for i in range(1, width + 1):  # one call for each run of equal columns
        if i == width or sh.widths[i] != sh.widths[c1]:
            s.getCellRangeByPosition(c1, 0, i - 1, 0).Columns.Width = int(sh.widths[c1] * 1000)
            c1 = i
    s.getCellRangeByPosition(width, 0, width + 60, 0).Columns.Width = 2258  # an earlier, wider drawing made them narrow
    if sh.rows:
        s.getCellRangeByPosition(0, 0, 0, sh.rows - 1).Rows.OptimalHeight = True


def _draw(doc, sheets: list[Sheet]) -> None:
    doc.lockControllers()
    doc.addActionLock()
    try:
        _styles(doc)
        for i, sh in enumerate(sheets):
            _draw_sheet(doc, sh, i)
        ours = {sh.name for sh in sheets}
        for name in list(doc.Sheets.ElementNames):
            if name not in ours and doc.Sheets.Count > len(ours) and re.fullmatch(r"Sheet\d*|Tabelle\d*", name):
                doc.Sheets.removeByName(name)
    finally:
        doc.removeActionLock()
        doc.unlockControllers()


def _view(doc, sheets: list[Sheet], front: str) -> None:
    """Fixed header rows, no grid lines, the window as large as the screen, and one sheet in front."""
    ctl = doc.CurrentController
    if ctl is None:
        return
    for sh in sheets:
        ctl.setActiveSheet(doc.Sheets.getByName(sh.name))
        try:
            ctl.ShowGrid, ctl.ShowPageBreaks = sh.grid, False
            ctl.select(doc.Sheets.getByName(sh.name).getCellByPosition(0, 2))
        except Exception:  # noqa: BLE001
            pass
        if sh.freeze != (0, 0):
            ctl.freezeAtPosition(*sh.freeze)
    ctl.setActiveSheet(doc.Sheets.getByName(front))
    try:
        ctl.Frame.ContainerWindow.IsMaximized = True
    except Exception:  # noqa: BLE001
        pass


def _save(doc, path: str) -> None:
    """Write the document as a file beside the board and move it into place."""
    import uno
    tmp = os.path.join(os.path.dirname(path), f".BOARD.{os.getpid()}.{secrets.token_hex(3)}.ods")
    try:
        doc.storeToURL(uno.systemPathToFileUrl(tmp), (_prop("FilterName", "calc8"),))
        os.replace(tmp, path)
    finally:
        if os.path.exists(tmp):
            os.remove(tmp)


def _window_file(folder: str) -> str:
    """The copy of the board that this computer's window shows. LibreOffice locks a file it has open, and asks
    questions when a file was written by someone else. So the window never has the team's file itself open: it has a
    copy that only this computer uses, and BOARD.ods in the team's folder is only ever written as a whole."""
    key = hashlib.sha1(folder.encode()).hexdigest()[:8]
    for base in (os.path.join(os.path.expanduser("~"), ".cache", "gantt"), os.path.join(tempfile.gettempdir(), "gantt")):
        try:
            os.makedirs(os.path.join(base, key), exist_ok=True)
        except OSError:
            continue
        if os.access(os.path.join(base, key), os.W_OK):
            return os.path.join(base, key, BOOK_NAME)
    raise Fail("no folder on this computer can be written to for the board's window. The record is saved")


class DrawLimit:
    """The time one drawing may take, counted from the moment it has its turn. After it, the alarm ends this process,
    also while it waits for a LibreOffice that does not answer, and the next drawing gets its turn."""

    def __enter__(self):
        if hasattr(signal, "alarm"):
            signal.alarm(DRAW_SECONDS)

    def __exit__(self, *exc):
        if hasattr(signal, "alarm"):
            signal.alarm(0)


def draw_live(folder: str, show: bool, wait: float = 30.0) -> str:
    """Draw the board in LibreOffice and write BOARD.ods. In place when its window is open, so nothing is opened again
    and the front window stays in front. With show, its window is opened when it is closed. Returns a line to say."""
    with Lock(folder, DRAW_LOCK, DRAW_TURN_SECONDS), DrawLimit():
        return _draw_live(folder, show, wait)


def _draw_live(folder: str, show: bool, wait: float) -> str:
    """draw_live, with the drawing lock held. The state is read here, under the lock: of two commands at the same
    moment, the one that draws last then draws the newest record."""
    state = load(folder)
    if state is None:
        raise Fail(f"there is no board in {folder}")
    import uno
    sheets = live_sheets(state, now_utc())
    folder = os.path.realpath(folder)
    path = os.path.join(folder, BOOK_NAME)
    window = _window_file(folder)
    url = uno.systemPathToFileUrl(window)
    desktop = _connect(start=True, wait=wait)
    doc = _find(desktop, url)
    if doc is not None:
        try:
            _draw(doc, sheets)
            _save(doc, path)
            doc.setModified(False)  # closing the window then asks nothing
            return f"Board drawn: {path} (open on screen)."
        except Exception:  # noqa: BLE001  (the window does not take the drawing: the file is still written below)
            pass
    # No window of ours has it: write the file from an invisible new document.
    tmp_doc = desktop.loadComponentFromURL("private:factory/scalc", "_blank", 0, (_prop("Hidden", True),))
    try:
        _draw(tmp_doc, sheets)
        _save(tmp_doc, path)
    finally:
        tmp_doc.close(True)
    if doc is not None:
        return f"Board drawn: {path}. Its window shows an older drawing: close that window and run gantt open."
    if not show:
        return f"Board drawn: {path}. Its window is closed. To show it: gantt open"
    shutil.copyfile(path, window)
    lock = os.path.join(os.path.dirname(window), ".~lock." + BOOK_NAME + "#")
    if os.path.exists(lock):  # left by a LibreOffice of this computer that is gone
        os.remove(lock)
    doc = desktop.loadComponentFromURL(url, "_default", 0, ())
    _view(doc, sheets, "Gantt")
    doc.setModified(False)  # setting the view counts as a change: closing the window must ask nothing
    return f"Board drawn and opened on screen: {path}"


def redraw(folder: str, show: bool) -> str:
    """Draw the live board in a child process and wait for it, but not longer than DRAW_SECONDS, so that a LibreOffice
    that does not answer (a dialog is open, it is still starting) or another drawing cannot hold the command. The child
    is not killed then: it may be waiting for its turn, and it has its own limits (Lock, DrawLimit). The record is
    already saved when this runs."""
    if os.environ.get("GANTT_NO_DRAW"):
        return ""
    try:
        import uno  # noqa: F401
    except ImportError:
        return "No live board here (LibreOffice's Python bridge is missing). The record is saved; gantt export still works."
    cmd = [sys.executable, os.path.abspath(__file__), "--dir", folder, "_draw"] + (["--show"] if show else [])
    child = subprocess.Popen(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
                             start_new_session=True)
    try:
        out, err = child.communicate(timeout=DRAW_SECONDS)
    except subprocess.TimeoutExpired:
        return ("Recorded. The board on screen is not drawn yet: another drawing is still running, or LibreOffice does "
                "not answer (is a dialog open in it?). Look again in a minute. If it is still old: gantt open")
    if child.returncode != 0:
        why = (err.strip().splitlines() or ["LibreOffice did not answer in time"])[-1]
        return f"Recorded. The board on screen was not drawn again ({why[:160]}). To try again: gantt open"
    return out.strip()


# -- a sample, for a person who opens the program with no board ------------------------------------------------------

SAMPLE_PLAN = {
    "goal": "A one-page comparison of three office printers with a recommendation, for a small accounting firm.",
    "requirements": [
        {"id": "R1", "text": "Three printers compared on price, cost per page and speed", "check": "The table has 3 rows and every figure has a source link that opens"},
        {"id": "R2", "text": "One clear recommendation with its reason", "check": "The page names one printer and the reason follows from the table"},
        {"id": "R3", "text": "One page, as a PDF", "check": "The PDF has 1 page in A4"},
    ],
    "not_included": ["Buying the printer", "Printers above 600 pounds"],
    "assumptions": ["Prices are UK list prices with VAT"],
    "risks": [{"risk": "Makers quote cost per page in different ways", "sign": "Figures differ by more than three times",
               "action": "Recompute all three from cartridge price and yield"}],
    "tasks": [
        {"id": "T1", "name": "Collect price, speed and cartridge data for printer A", "owner": "W1", "needs": [], "serves": ["R1"], "est_min": 15},
        {"id": "T2", "name": "Collect the same data for printer B", "owner": "W2", "needs": [], "serves": ["R1"], "est_min": 15},
        {"id": "T3", "name": "Collect the same data for printer C", "owner": "W3", "needs": [], "serves": ["R1"], "est_min": 15},
        {"id": "T4", "name": "Join the three into one table and check the sources", "owner": "Lead", "needs": ["T1", "T2", "T3"], "serves": ["R1"], "est_min": 10},
        {"id": "T5", "name": "Write the recommendation page", "owner": "W1", "needs": ["T4"], "serves": ["R2", "R3"], "est_min": 20,
         "loop": {"reviewer": "Lead", "good": "One page, one printer named, every number equal to the table", "max_rounds": 3}},
    ],
}


def sample_state(now: datetime) -> dict:
    """A small job that is half done, ending at now."""
    def at(mins: int) -> datetime:
        return now - timedelta(minutes=mins)

    state, _ = apply_plan(None, clean_plan(SAMPLE_PLAN), at(52))
    steps = [("start", "T1", "", 50, None), ("start", "T2", "", 50, None), ("start", "T3", "", 50, None),
             ("reported", "T1", "data in printers/a.csv", 37, None), ("checked", "T1", "8 fields, 3 source links open", 35, None),
             ("blocked", "T3", "the maker's site asks for a sign-in", 34, None),
             ("reported", "T2", "data in printers/b.csv", 30, None),
             ("back", "T2", "cost per page is for the starter cartridge, use the standard one", 28, None),
             ("start", "T3", "took the task over from W3, who stopped answering", 26, "W1"),
             ("reported", "T2", "corrected", 21, None), ("checked", "T2", "figure now from the standard cartridge, link opens", 19, None),
             ("reported", "T3", "data in printers/c.csv", 14, None), ("checked", "T3", "8 fields, sources open", 12, None),
             ("start", "T4", "", 12, None), ("checked", "T4", "table has 3 rows, units agree", 6, None),
             ("start", "T5", "", 5, None)]
    for kind, tid, text, mins, owner in steps:
        state, _ = act(state, kind, tid, text, at(mins), owner=owner)
    state["goal"] = "Sample board. " + state["goal"]
    return state


# -- the command line ------------------------------------------------------------------------------------------------

HELP = __doc__.split("\n\n", 1)[1].split("\n\nThe files")[0]


OPTIONS = ("--dir", "--at", "--owner")   # each takes a value
FLAGS = ("--new", "--show", "--version")


def split_options(argv: list[str]) -> tuple[dict, list[str]]:
    """The options, wherever they stand in the command line, and the other words in their order. After a lone --
    every word is text."""
    found: dict = {}
    rest: list[str] = []
    i = 0
    while i < len(argv):
        word = argv[i]
        name, eq, value = word.partition("=")
        if word == "--":
            rest += argv[i + 1:]
            break
        if name in OPTIONS:
            if not eq:
                i += 1
                if i >= len(argv):
                    raise Fail(f"{name} needs a value, for example {name} {'14:05' if name == '--at' else 'W2' if name == '--owner' else '/home/agent/team'}")
                value = argv[i]
            found[name[2:]] = value
        elif word in FLAGS:
            found[word[2:]] = True
        elif word in ("-h", "--help"):
            found["help"] = True
        else:
            rest.append(word)
        i += 1
    return found, rest


# What follows each command: named words, then "*" (any text) or "+" (a text is needed).
SHAPES = {
    "plan": ("file",), "export": ("file",), "status": (), "open": (), "_draw": (),
    "start": ("task", "*"), "reported": ("task", "*"), "checked": ("task", "*"), "back": ("task", "*"),
    "blocked": ("task", "*"), "note": ("+",), "req": ("req", "result", "*"),
}
USAGE = {
    "plan": "gantt plan plan.json", "export": "gantt export result.xlsx", "status": "gantt status",
    "open": "gantt open", "start": "gantt start T1", "reported": 'gantt reported T1 "where the output is"',
    "checked": 'gantt checked T1 "what you saw"', "back": 'gantt back T1 "what failed"',
    "blocked": 'gantt blocked T1 "why"', "note": 'gantt note "what happened"',
    "req": 'gantt req R1 passed "what you saw"', "_draw": "gantt _draw",
}


def parse(words: list[str]) -> SimpleNamespace:
    """The command and its words. Every word after the command is a name or text, also one that starts with -."""
    cmd = words[0]
    if cmd not in SHAPES:
        names = ", ".join(c for c in SHAPES if not c.startswith("_"))
        raise Fail(f"there is no command '{cmd}'. The commands are {names}. For all of it: gantt --help")
    shape = SHAPES[cmd]
    named = [n for n in shape if n not in "*+"]
    args = SimpleNamespace(cmd=cmd, text=[])
    rest = words[1:]
    if len(rest) < len(named):
        raise Fail(f"{cmd} needs {' and '.join('a ' + n for n in named[len(rest):])}, like this: {USAGE[cmd]}")
    for name, word in zip(named, rest):
        setattr(args, name, word)
    text = rest[len(named):]
    if "+" in shape and not text:
        raise Fail(f"{cmd} needs a text, like this: {USAGE[cmd]}")
    if text and "*" not in shape and "+" not in shape:
        raise Fail(f"{cmd} takes no more words after that ({' '.join(text)[:60]}). Like this: {USAGE[cmd]}")
    args.text = text
    return args


def need_board(folder: str) -> dict:
    state = load(folder)
    if state is None:
        raise Fail(f"there is no board in {folder} yet. Make one with: gantt plan plan.json   "
                   "(the plan file's form: gantt --help, or /knowledge/gantt/)")
    return state


def run(argv: list[str]) -> int:
    opts, words = split_options(argv)
    if opts.get("version"):
        print(f"gantt {VERSION}")
        return 0
    if not words or opts.get("help"):
        print(HELP)
        return 0
    args = parse(words)
    args.new, args.show = bool(opts.get("new")), bool(opts.get("show"))
    folder = os.path.abspath(opts.get("dir") or default_dir())
    at, owner = opts.get("at"), opts.get("owner")
    now = now_utc()
    text = " ".join(getattr(args, "text", []) or [])

    if args.cmd == "_draw":
        print(draw_live(folder, args.show))
        return 0
    if args.cmd == "status":
        print(status_text(need_board(folder), folder, now))
        return 0
    if args.cmd == "export":
        state = need_board(folder)
        out = os.path.abspath(args.file)
        if not out.lower().endswith(".xlsx"):
            raise Fail("the export is an Excel file: give a name that ends in .xlsx")
        if not os.path.isdir(os.path.dirname(out)):
            raise Fail(f"the folder {os.path.dirname(out)} does not exist. Make it first, or give another path")
        write_xlsx(export_sheets(state, now), out, state["goal"])
        still = [r["id"] for r in state["requirements"] if r.get("state") != "replaced" and r["result"] == "open"]
        print(f"Written: {out} (sheets Summary, Tasks, Rounds, Gantt, Risks, Log).")
        if still:
            print(f"Note: {', '.join(still)} had no result yet. gantt req {still[0]} passed|not-met|not-checked \"...\", then export again.")
        return 0
    if args.cmd == "open":
        if load(folder) is None:
            if opts.get("dir") or os.environ.get("GANTT_DIR"):
                raise Fail(f"there is no board in {folder} yet. Make one with: gantt plan plan.json")
            folder = os.path.join(os.path.expanduser("~"), "gantt-sample")
            save(folder, sample_state(now))
            print(f"There is no board yet, so this is a sample in {folder}. Make your own with: gantt plan plan.json")
        os.environ.pop("GANTT_NO_DRAW", None)
        print(redraw(folder, show=True))
        return 0

    with Lock(folder):
        if args.cmd == "plan":
            plan = read_plan(args.file)
            old = load(folder)
            if args.new and old is not None:
                keep = os.path.join(folder, "old-boards", now.strftime("%Y%m%d-%H%M"))
                n = 1
                while os.path.exists(keep):  # a second new board in the same minute
                    n += 1
                    keep = os.path.join(folder, "old-boards", now.strftime("%Y%m%d-%H%M") + f"-{n}")
                os.makedirs(keep)
                for name in (STATE_NAME, STATE_NAME + ".bak", BOOK_NAME):
                    if os.path.exists(os.path.join(folder, name)):
                        shutil.move(os.path.join(folder, name), os.path.join(keep, name))
                old = None
            state, said = apply_plan(old, plan, now)
            runs = replay(state)
            ok = ready(state, runs)
            if ok:
                said.append(f"Ready to start: {', '.join(ok)}.")
            path, total = longest_chain(state, runs, now)
            if len(path) > 1:
                said.append(f"Longest chain: {' > '.join(path)}, about {total} est. min. Start it first and check it most often.")
            show = True
        elif args.cmd == "note":
            state = need_board(folder)
            words = args.text
            task = next((t for t in state["tasks"] if t["id"].lower() == words[0].lower()), None) if len(words) > 1 else None
            if task:
                state, said = act(state, "note", task["id"], " ".join(words[1:]), now, at)
            else:
                state = json.loads(json.dumps(state))
                add_event(state, "note", at_time(at, now), text=" ".join(" ".join(words).split())[:600])
                said = [f"Noted at {clock(at_time(at, now))} UTC."]
            show = False
        elif args.cmd == "req":
            state, said = set_req(need_board(folder), args.req, args.result, text, now, at)
            show = False
        else:
            state, said = act(need_board(folder), args.cmd, args.task, text, now, at, owner)
            show = False
        save(folder, state)
    print("\n".join(said))
    line = redraw(folder, show)
    if line:
        print(line)
    return 0


def main() -> None:
    try:
        sys.exit(run(sys.argv[1:]))
    except Fail as e:
        print(f"gantt: {e}", file=sys.stderr)
        sys.exit(2)
    except BrokenPipeError:
        sys.exit(0)


if __name__ == "__main__":
    main()
