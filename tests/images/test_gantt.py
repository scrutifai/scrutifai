"""The gantt tool (images/linux-desktop-v1/gantt.py): the project board of a job, kept by commands.

These tests run the tool's commands on a folder, with the clock set, and read the record and the Excel export back.
The live board (LibreOffice) is not drawn here: the image's own test starts it (images/base/smoke.sh, base-apps)."""

import importlib.machinery
import importlib.util
import json
import os
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
PATH = ROOT / "images" / "linux-desktop-v1" / "gantt.py"

PLAN = {
    "goal": "A market report as a PDF",
    "requirements": [
        {"id": "R1", "text": "A price table of 8 models", "check": "8 rows, every price has a source"},
        {"id": "R2", "text": "Two charts", "check": "Each chart equals the table"},
    ],
    "not_included": ["Installation costs"],
    "assumptions": ["UK prices"],
    "risks": [{"risk": "No prices published", "sign": "Under 5 prices in 15 minutes", "action": "Use resellers"}],
    "tasks": [
        {"id": "T1", "name": "Collect the prices", "owner": "W1", "needs": [], "serves": ["R1"], "est_min": 20},
        {"id": "T2", "name": "Draw the charts", "owner": "W3", "needs": ["T1"], "serves": ["R2"], "est_min": 20},
        {"id": "T3", "name": "Write the text", "owner": "W2", "needs": ["T1"], "serves": ["R1"], "est_min": 10,
         "loop": {"reviewer": "Lead", "good": "Each reason points to a number", "max_rounds": 3}},
    ],
}


@pytest.fixture(scope="module")
def gantt():
    loader = importlib.machinery.SourceFileLoader("gantt_under_test", str(PATH))
    module = importlib.util.module_from_spec(importlib.util.spec_from_loader("gantt_under_test", loader))
    loader.exec_module(module)
    return module


class Board:
    """One board in a folder. `at` sets the clock for a command, as HH:MM of 30 December or with its own date."""

    def __init__(self, gantt, folder: Path, monkeypatch, capsys):
        self.g, self.folder, self.patch, self.capsys = gantt, folder, monkeypatch, capsys
        monkeypatch.setenv("GANTT_NO_DRAW", "1")

    def plan(self, at: str, plan: dict, *more: str) -> str:
        path = self.folder / "plan.json"
        path.write_text(json.dumps(plan), encoding="utf-8")
        return self.do(at, "plan", str(path), *more)

    def do(self, at: str, *args: str) -> str:
        self.patch.setenv("GANTT_TEST_NOW", at if "T" in at else f"2026-12-30T{at}Z")
        self.capsys.readouterr()
        assert self.g.run(["--dir", str(self.folder / "board"), *args]) == 0
        return self.capsys.readouterr().out

    def fails(self, at: str, *args: str) -> str:
        """The message of a command that must be refused. The record must stay as it was, byte for byte."""
        before = self.record_bytes()
        with pytest.raises(self.g.Fail) as e:
            self.do(at, *args)
        assert self.record_bytes() == before, "a refused command changed the record"
        assert "\n" not in str(e.value), "an error is one line"
        return str(e.value)

    def record_bytes(self) -> bytes | None:
        path = self.folder / "board" / "BOARD.json"
        return path.read_bytes() if path.exists() else None

    @property
    def state(self) -> dict:
        return json.loads((self.folder / "board" / "BOARD.json").read_text(encoding="utf-8"))

    def runs(self):
        return self.g.replay(self.state)


@pytest.fixture
def board(gantt, tmp_path, monkeypatch, capsys):
    return Board(gantt, tmp_path, monkeypatch, capsys)


def test_the_version_answers(gantt, capsys):
    assert gantt.run(["--version"]) == 0
    assert capsys.readouterr().out.strip() == f"gantt {gantt.VERSION}"


def test_a_plan_makes_the_board_and_names_what_can_start(board):
    out = board.plan("22:35", PLAN)
    assert "Plan made: 3 tasks for 2 requirements." in out
    assert "Ready to start: T1." in out
    assert "Longest chain: T1 > T2" in out
    status = board.do("22:36", "status")
    assert "0 of 3 tasks checked" in status and "T1" in status


def test_every_event_is_stamped_from_the_clock_in_utc(board):
    board.plan("22:35", PLAN)
    board.do("22:36", "start", "T1")
    board.do("23:03", "reported", "T1", "table in prices.csv", "--at", "23:00")
    events = [(e["k"], e["t"]) for e in board.state["events"] if e.get("task") == "T1"]
    assert events == [("start", "2026-12-30T22:36Z"), ("reported", "2026-12-30T23:00Z")]


def test_a_task_does_not_start_while_its_inputs_are_not_checked(board):
    board.plan("22:35", PLAN)
    board.do("22:36", "start", "T1")
    message = board.fails("22:40", "start", "T2")
    assert "T2 cannot start" in message and "T1 (working)" in message
    board.do("22:50", "reported", "T1", "done")
    assert "T1 (reported)" in board.fails("22:51", "start", "T2")
    out = board.do("22:55", "checked", "T1", "8 rows, 4 links opened")
    assert "Ready to start now: T2, T3." in out
    board.do("22:56", "start", "T2")


def test_options_stand_anywhere_in_the_command_line(board):
    board.plan("22:35", PLAN)
    board.do("22:40", "--at", "22:36", "start", "T1", "first", "words")
    board.do("22:50", "checked", "T1", "--at=22:45", "seen", "it")
    board.do("22:51", "start", "T2", "--owner", "W2", "W3", "is", "busy")
    board.do("22:52", "note", "--", "--at", "is", "an", "option")
    events = [(e["k"], e["t"][11:16], e.get("text", "")) for e in board.state["events"] if e["k"] != "plan"]
    assert events == [("start", "22:36", "first words"), ("checked", "22:45", "seen it"),
                      ("start", "22:51", "W3 is busy"), ("note", "22:52", "--at is an option")]
    assert board.runs()["T2"].owner == "W2"
    assert "--owner needs a value" in board.fails("22:53", "start", "T3", "--owner")


def test_wrong_ids_and_wrong_steps_are_refused_in_one_line(board):
    board.plan("22:35", PLAN)
    assert "there is no task T9" in board.fails("22:36", "start", "T9")
    assert "there is no requirement R9" in board.fails("22:36", "req", "R9", "passed")
    assert "passed, not-met or not-checked" in board.fails("22:36", "req", "R1", "fine")
    assert board.fails("22:36", "reported", "T1", "done")      # not started
    assert board.fails("22:36", "back", "T1", "bad")           # nothing to send back
    board.do("22:36", "start", "T1")
    assert board.fails("22:37", "start", "T1")                 # already in work
    assert board.fails("22:38", "checked", "T1")               # a check needs what was seen
    assert board.fails("22:38", "start", "T1", "--at", "21:00") == board.fails("22:38", "start", "T1", "--at", "21:00")
    assert "before" in board.fails("22:39", "reported", "T1", "x", "--at", "22:30")  # earlier than its start


@pytest.mark.parametrize("change, said", [
    (lambda p: p["tasks"][0].update(needs=["T2"]), "need each other in a circle"),
    (lambda p: p["tasks"][0].update(needs=["T1"]), "needs itself"),
    (lambda p: p["tasks"][1].update(needs=["T7"]), "T7, which is not a task"),
    (lambda p: p["tasks"][1].update(id="T1"), "used twice"),
    (lambda p: p["tasks"][1].update(serves=["R7"]), "R7, which is not a requirement"),
    (lambda p: p["tasks"][1].update(est_min="soon"), "est_min of T2"),
    (lambda p: p["tasks"][1].update(minutes=5), "unknown key 'minutes'"),
    (lambda p: p["tasks"][2]["loop"].update(max_rounds=40), "max_rounds of T3"),
    (lambda p: p.update(requirements=[]), "no requirements"),
    (lambda p: p.update(tasks=[]), "no tasks"),
    (lambda p: p.pop("goal"), "goal"),
])
def test_a_wrong_plan_is_refused_and_the_board_stays(board, change, said):
    board.plan("22:35", PLAN)
    board.do("22:36", "start", "T1")
    wrong = json.loads(json.dumps(PLAN))
    change(wrong)
    path = board.folder / "wrong.json"
    path.write_text(json.dumps(wrong), encoding="utf-8")
    assert said in board.fails("22:40", "plan", str(path))


def test_broken_json_and_a_missing_file_are_refused(board):
    board.plan("22:35", PLAN)
    path = board.folder / "broken.json"
    path.write_text('{"goal": "x", "tasks": [', encoding="utf-8")
    assert "is not valid JSON" in board.fails("22:40", "plan", str(path))
    assert "cannot be opened" in board.fails("22:40", "plan", str(board.folder / "none.json"))


def test_commands_without_a_board_say_how_to_make_one(board):
    assert "gantt plan plan.json" in board.fails("22:35", "status")
    assert "gantt plan plan.json" in board.fails("22:35", "start", "T1")


def test_a_version_sent_back_without_reported_counts_as_a_round(board):
    """A real Lead looked at the first version and sent it back at once. That was refused, and the record then showed
    one round where there were two."""
    board.plan("22:35", PLAN)
    board.do("22:36", "start", "T1")
    assert "T1 sent back 22:40 UTC: round 2 starts" in board.do("22:40", "back", "T1", "uneven spacing")
    board.do("22:45", "reported", "T1", "version 2")
    assert "2 rounds" in board.do("22:46", "checked", "T1", "spacing is even")
    run = board.runs()["T1"]
    assert [r["result"] for r in run.rounds] == ["sent back", "checked"]
    assert [(r["start"].strftime("%H:%M"), r["end"].strftime("%H:%M")) for r in run.rounds] == [
        ("22:36", "22:40"), ("22:40", "22:46")]


def test_a_feedback_loop_counts_its_rounds(board):
    board.plan("22:35", PLAN)
    board.do("22:36", "start", "T1")
    board.do("22:50", "checked", "T1", "fine")
    assert "round 1 of 3" in board.do("22:51", "start", "T3")
    out = board.do("23:00", "reported", "T3", "text.md")
    assert "Review by Lead" in out and "Each reason points to a number" in out
    assert "round 2 of 3" in board.do("23:02", "back", "T3", "one reason has no number")
    board.do("23:10", "reported", "T3", "corrected")
    assert "round 3 of 3" in board.do("23:12", "back", "T3", "a claim has no source")
    board.do("23:20", "reported", "T3", "claim removed")
    out = board.do("23:22", "back", "T3", "still one claim")
    assert "round 4 of 3" in out and "more than the 3 rounds planned" in out
    board.do("23:30", "checked", "T3", "all reasons point to numbers")
    run = board.runs()["T3"]
    assert run.state == "checked" and run.round == 4
    assert [r["result"] for r in run.rounds] == ["sent back", "sent back", "sent back", "checked"]
    assert [(r["start"].strftime("%H:%M"), r["end"].strftime("%H:%M")) for r in run.rounds] == [
        ("22:51", "23:02"), ("23:02", "23:12"), ("23:12", "23:22"), ("23:22", "23:30")]
    assert run.elapsed(gantt_now(board, "23:40")) == 39


def gantt_now(board, hhmm: str):
    return board.g.parse_t(f"2026-12-30T{hhmm}Z")


def test_a_task_moves_to_another_worker_and_the_first_worker_keeps_its_time(board):
    board.plan("22:35", PLAN)
    board.do("22:36", "start", "T1")
    board.do("22:50", "checked", "T1", "fine")
    board.do("22:51", "start", "T2")
    out = board.do("23:11", "start", "T2", "--owner", "W2", "W3 did not answer for 12 minutes")
    assert "T2 moved from W3 to W2 at 23:11 UTC. W3's time is kept." in out
    board.do("23:31", "reported", "T2", "charts/")
    board.do("23:33", "checked", "T2", "2 charts equal the table")
    run = board.runs()["T2"]
    now = gantt_now(board, "23:40")
    assert run.owners == ["W3", "W2"] and run.owner == "W2"
    assert run.work_by_owner(now) == {"W3": 20, "W2": 20}
    assert any("moved from W3 to W2" in line for line in run.wrong)


def test_a_change_of_goal_keeps_history_and_drops_tasks_without_deleting_them(board):
    board.plan("22:35", PLAN)
    board.do("22:36", "start", "T1")
    board.do("22:50", "checked", "T1", "fine")
    board.do("22:51", "start", "T2")
    board.do("22:52", "req", "R2", "passed", "seen early")
    new = json.loads(json.dumps(PLAN))
    new["requirements"][1]["text"] = "One chart and a payback table"
    new["tasks"] = [t for t in new["tasks"] if t["id"] != "T2"]
    new["tasks"].append({"id": "T4", "name": "Payback table", "owner": "W3", "needs": ["T1"], "serves": ["R2"],
                         "est_min": 15})
    out = board.plan("23:00", new)
    assert "R2 changed" in out and "T4 added" in out and "T2 dropped" in out
    runs = board.runs()
    assert runs["T2"].state == "dropped" and runs["T2"].first_start is not None
    assert runs["T1"].state == "checked", "measured history is kept"
    assert next(r for r in board.state["requirements"] if r["id"] == "R2")["result"] == "open", \
        "a changed requirement loses its result"
    assert "T2" not in board.do("23:01", "status").split("Requirements:")[0].split("Ready to start")[-1]
    # Back in the plan, the task has its history again.
    out = board.plan("23:10", PLAN)
    assert board.runs()["T2"].state != "dropped"


def test_a_job_across_midnight_has_right_times_and_minutes(board):
    board.plan("23:40", PLAN)
    board.do("23:50", "start", "T1")
    board.do("2026-12-31T00:20Z", "reported", "T1", "done", "--at", "00:10")
    out = board.do("2026-12-31T00:25Z", "checked", "T1", "fine", "--at", "00:15")
    assert "25 min in all" in out
    events = {e["k"]: e["t"] for e in board.state["events"] if e.get("task") == "T1"}
    assert events == {"start": "2026-12-30T23:50Z", "reported": "2026-12-31T00:10Z", "checked": "2026-12-31T00:15Z"}
    # 23:58 typed a little after midnight is yesterday's 23:58, not a time still to come.
    board.do("2026-12-31T00:30Z", "start", "T2", "--at", "00:28")
    board.do("2026-12-31T00:31Z", "note", "T2", "asked at 23:58", "--at", "00:29")
    day0 = board.g.parse_t(board.state["created"])
    assert board.g.clock(board.g.parse_t("2026-12-31T00:15Z"), day0) == "00:15 +1d"


def test_blocked_time_is_counted_apart_and_work_goes_on(board):
    board.plan("22:35", PLAN)
    board.do("22:36", "start", "T1")
    assert "gantt start T1" in board.do("22:40", "blocked", "T1", "site asks for a sign-in")
    assert "in work again" in board.do("22:50", "start", "T1")
    board.do("23:00", "checked", "T1", "fine")
    run = board.runs()["T1"]
    now = gantt_now(board, "23:10")
    assert run.blocked_min(now) == 10 and run.work_by_owner(now) == {"W1": 14}


def test_status_names_late_tasks_and_the_longest_chain(board):
    board.plan("22:35", PLAN)
    board.do("22:36", "start", "T1")
    assert "LATE" not in board.do("23:05", "status")              # 29 min of an estimate of 20: not past by half
    status = board.do("23:07", "status")                           # 31 min: late
    assert "LATE: past its estimate by half" in status and "Longest chain" in status
    assert "%" not in status, "no percentages"


def test_the_record_before_the_last_command_is_kept(board):
    board.plan("22:35", PLAN)
    before = board.record_bytes()
    board.do("22:36", "start", "T1")
    assert (board.folder / "board" / "BOARD.json.bak").read_bytes() == before
    (board.folder / "board" / "BOARD.json").write_text('{"broken', encoding="utf-8")
    with pytest.raises(board.g.Fail) as e:
        board.do("22:40", "status")
    assert "BOARD.json.bak" in str(e.value)


def test_a_new_job_puts_the_old_board_aside(board):
    board.plan("22:35", PLAN)
    board.do("22:36", "start", "T1")
    board.plan("22:50", PLAN, "--new")
    assert board.runs()["T1"].state == "waiting"
    kept = list((board.folder / "board" / "old-boards").iterdir())
    assert len(kept) == 1 and (kept[0] / "BOARD.json").exists()
    board.plan("22:50", PLAN, "--new")
    assert len(list((board.folder / "board" / "old-boards").iterdir())) == 2


def test_the_export_tells_the_job_and_holds_no_formula(board, tmp_path):
    openpyxl = pytest.importorskip("openpyxl")
    board.plan("22:35", PLAN)
    board.do("22:36", "start", "T1")
    board.do("22:50", "checked", "T1", "=SUM(A1:A9) is what the sheet shows")   # must stay text
    board.do("22:51", "start", "T3")
    board.do("23:00", "reported", "T3", "text.md")
    board.do("23:02", "back", "T3", "one reason has no number")
    board.do("23:10", "checked", "T3", "fine")
    board.do("23:11", "start", "T2", "--owner", "W2")
    board.do("2026-12-31T00:05Z", "checked", "T2", "2 charts")
    board.do("2026-12-31T00:06Z", "req", "R1", "passed")
    board.do("2026-12-31T00:06Z", "req", "R2", "not-met", "one chart differs")
    out = tmp_path / "record.xlsx"
    assert "Written" in board.do("2026-12-31T00:10Z", "export", str(out))

    book = openpyxl.load_workbook(out)
    assert book.sheetnames == ["Summary", "Tasks", "Rounds", "Gantt", "Risks", "Log"]
    cells = {ws.title: [c for row in ws.iter_rows() for c in row if c.value is not None] for ws in book}
    for name, found in cells.items():
        assert found, f"the sheet {name} is empty"
        for c in found:
            assert c.data_type != "f", f"{name}!{c.coordinate} is a formula"
            assert not (isinstance(c.value, str) and c.value.startswith("#")), f"{name}!{c.coordinate}: {c.value}"
    text = {name: " | ".join(str(c.value) for c in found) for name, found in cells.items()}
    assert "A market report as a PDF" in text["Summary"]
    assert "1 of 2 requirements passed, 1 not met" in text["Summary"]
    assert "one chart differs" in text["Summary"]
    for worker in ("W1", "W2"):
        assert worker in text["Summary"]
    assert "one reason has no number" in text["Tasks"] and "one reason has no number" in text["Rounds"]
    assert "00:05 +1d" in text["Tasks"], "a time after midnight carries its day"
    assert "31 Dec" in text["Gantt"]
    assert "=SUM(A1:A9)" in text["Log"]
    assert "%" not in text["Summary"] + text["Tasks"]
    props = book.properties
    assert props.creator == "ScrutifAI gantt" and props.lastModifiedBy == "ScrutifAI gantt"
    assert str(tmp_path) not in " ".join(text.values()), "no path of this computer in the file"


def test_export_wants_an_xlsx_name_in_a_folder_that_exists(board, tmp_path):
    board.plan("22:35", PLAN)
    assert ".xlsx" in board.fails("22:36", "export", str(tmp_path / "record.ods"))
    assert "does not exist" in board.fails("22:36", "export", str(tmp_path / "none" / "record.xlsx"))


def test_the_live_sheets_are_scope_tasks_gantt_risks_log(gantt, board):
    board.plan("22:35", PLAN)
    board.do("22:36", "start", "T1")
    sheets = gantt.live_sheets(board.state, gantt_now(board, "22:40"))
    assert [s.name for s in sheets] == ["Scope", "Tasks", "Gantt", "Risks", "Log"]
    chart = next(s for s in sheets if s.name == "Gantt")
    widths_cm = sum(chart.widths)
    assert widths_cm <= 31.0, "the Gantt sheet fits a 1280 pixel screen at 100%"
    assert any(style == "g_work" for _, style in chart.cells.values()), "a task in work has a bar"
    assert any(style == "g_plan" for _, style in chart.cells.values()), "a task not started has its planned bar"


def test_the_sample_board_is_a_job_half_done(gantt):
    state = gantt.sample_state(gantt.parse_t("2026-12-30T14:00Z"))
    runs = gantt.replay(state)
    assert {r.state for r in runs.values()} == {"checked", "working"}
    assert runs["T3"].owners == ["W3", "W1"], "the sample shows a task that moved"
    assert runs["T2"].round == 2, "and a task that went back once"


def test_open_shows_a_sample_when_there_is_no_board(gantt, tmp_path, monkeypatch, capsys):
    """`gantt open` is what the app list starts. With no board it makes a sample in the home folder and shows that.
    With a folder named it makes nothing."""
    shown = []
    monkeypatch.setattr(gantt, "redraw", lambda folder, show: shown.append((folder, show)) or "drawn")
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("USERPROFILE", str(tmp_path))
    monkeypatch.setenv("GANTT_DIR", "")
    monkeypatch.setattr(gantt, "default_dir", lambda: str(tmp_path / "team"))
    assert gantt.run(["open"]) == 0
    assert "sample" in capsys.readouterr().out
    assert shown == [(str(tmp_path / "gantt-sample"), True)]
    assert json.loads((tmp_path / "gantt-sample" / "BOARD.json").read_text(encoding="utf-8"))["goal"].startswith("Sample")
    with pytest.raises(gantt.Fail):
        gantt.run(["open", "--dir", str(tmp_path / "none")])
    assert not (tmp_path / "none").exists()


def test_a_very_long_plan_is_drawn_and_exported(gantt, board, tmp_path):
    """Eight tasks of 6000 minutes for one worker: one column is a day, and the export stopped with an error."""
    tasks = [{"id": f"T{n}", "name": f"Part {n}", "owner": "W1", "needs": [], "serves": ["R1", "R2"], "est_min": 6000}
             for n in range(1, 9)]
    board.plan("22:35", {**PLAN, "tasks": tasks})
    assert gantt.live_sheets(board.state, gantt_now(board, "22:36"))
    out = tmp_path / "long.xlsx"
    board.do("22:36", "export", str(out))
    assert out.stat().st_size > 0


def test_a_task_put_back_in_the_plan_starts_a_new_round(board):
    board.plan("22:35", PLAN)
    board.do("22:36", "start", "T1")
    without = {**PLAN, "tasks": [{**t, "needs": []} for t in PLAN["tasks"][1:]]}
    board.plan("22:40", without)
    board.plan("22:50", PLAN)
    board.do("22:55", "start", "T1")
    board.do("23:05", "reported", "T1", "prices.csv")
    board.do("23:06", "checked", "T1", "8 rows")
    rounds = board.runs()["T1"].rounds
    assert [r["result"] for r in rounds] == ["dropped", "checked"]
    assert [(r["start"].strftime("%H:%M"), r["end"].strftime("%H:%M")) for r in rounds] == [
        ("22:36", "22:40"), ("22:55", "23:06")]


def test_a_new_owner_in_the_plan_does_not_start_a_blocked_task(board):
    """T2 waits for T1 and is blocked before it ever started. A new owner in the plan file must not start it."""
    board.plan("22:35", PLAN)
    board.do("22:36", "blocked", "T2", "waits for the owner's file")
    plan = {**PLAN, "tasks": [{**t, "owner": "W1"} if t["id"] == "T2" else t for t in PLAN["tasks"]]}
    board.plan("22:40", plan)
    run = board.runs()["T2"]
    assert run.state == "blocked" and run.first_start is None and run.owner == "W1"
    assert "it needs T1 (waiting)" in board.fails("22:41", "start", "T2")


def test_a_start_in_the_past_wants_its_inputs_checked_by_then(board):
    board.plan("22:35", PLAN)
    board.do("22:36", "start", "T1")
    board.do("23:10", "checked", "T1", "8 rows")
    said = board.fails("23:15", "start", "T2", "--at", "23:05")
    assert "at 23:05" in said and "T1 (checked at 23:10)" in said
    assert "T2 started 23:10 UTC" in board.do("23:15", "start", "T2", "--at", "23:10")


def test_a_task_blocked_under_one_worker_and_started_by_another_is_exported(board, tmp_path):
    openpyxl = pytest.importorskip("openpyxl")
    board.plan("22:35", PLAN)
    board.do("22:36", "blocked", "T1", "no access")
    board.do("22:46", "start", "T1", "--owner", "W2")
    board.do("22:56", "checked", "T1", "8 rows")
    out = tmp_path / "moved.xlsx"
    board.do("23:00", "export", str(out))
    rows = {r[0]: r for r in openpyxl.load_workbook(out)["Summary"].iter_rows(values_only=True) if r[0]}
    assert rows["W1"][7] == 10 and rows["W2"][5] == 10


def test_a_worker_name_with_a_comma_is_exported(board, tmp_path):
    openpyxl = pytest.importorskip("openpyxl")
    plan = {**PLAN, "tasks": [{**t, "owner": "Doe, Jane"} if t["id"] == "T1" else t for t in PLAN["tasks"]]}
    board.plan("22:35", plan)
    board.do("22:36", "start", "T1")
    board.do("22:40", "back", "T1", "uneven spacing")
    out = tmp_path / "comma.xlsx"
    board.do("22:45", "export", str(out))
    rows = {r[0]: r for r in openpyxl.load_workbook(out)["Summary"].iter_rows(values_only=True) if r[0]}
    assert rows["Doe, Jane"][6] == 1


def test_a_requirement_result_takes_the_time_it_is_given(board):
    board.plan("22:35", PLAN)
    board.do("22:50", "req", "R1", "passed", "--at", "22:45")
    ev = next(e for e in board.state["events"] if e["k"] == "req")
    assert ev["t"].endswith("T22:45Z")
    assert "R1's last result was at 22:45" in board.fails("22:51", "req", "R1", "not-met", "too late", "--at", "22:40")
    assert "is not a time" in board.fails("22:51", "req", "R2", "passed", "--at", "soon")


def test_the_board_is_drawn_by_one_command_at_a_time(gantt, tmp_path, monkeypatch):
    """The state is read after the drawing lock is held, so the last drawing always shows the newest record."""
    seen = []

    class Watch(gantt.Lock):
        def __enter__(self):
            seen.append(("lock", os.path.basename(self.path)))
            return super().__enter__()

    monkeypatch.setattr(gantt, "Lock", Watch)
    monkeypatch.setattr(gantt, "load", lambda folder: seen.append(("load", "")))
    with pytest.raises(gantt.Fail, match="there is no board"):
        gantt.draw_live(str(tmp_path), show=False)
    assert seen == [("lock", ".BOARD.draw.lock"), ("load", "")]


def test_a_task_put_back_in_the_plan_is_not_counted_as_sent_back(board, tmp_path):
    openpyxl = pytest.importorskip("openpyxl")

    def summary(name: str) -> str:
        board.do("23:30", "export", str(tmp_path / name))
        cells = openpyxl.load_workbook(tmp_path / name)["Summary"].iter_rows(values_only=True)
        return "\n".join(str(c) for row in cells for c in row if c)

    board.plan("22:35", PLAN)
    board.do("22:36", "start", "T1")
    board.plan("22:40", {**PLAN, "tasks": [{**t, "needs": []} for t in PLAN["tasks"][1:]]})
    board.plan("22:50", PLAN)
    board.do("22:55", "start", "T1")
    assert board.runs()["T1"].round == 2
    assert "sent back at least once" not in summary("restored.xlsx")
    board.do("23:00", "back", "T1", "2 rows are missing")
    assert "1 sent back at least once" in summary("back.xlsx")


def test_a_drawing_that_takes_long_is_left_to_finish(gantt, tmp_path, monkeypatch):
    """The command stops waiting after its time. The drawing may only be waiting for its turn, so it is not killed."""
    asked = {}

    class Child:
        returncode = None

        def __init__(self, cmd, **how):
            asked.update(how)

        def communicate(self, timeout):
            raise gantt.subprocess.TimeoutExpired("gantt", timeout)

        def kill(self):
            raise AssertionError("the drawing was killed")

    monkeypatch.delenv("GANTT_NO_DRAW", raising=False)
    monkeypatch.setitem(sys.modules, "uno", object())
    monkeypatch.setattr(gantt.subprocess, "Popen", Child)
    assert "Recorded. The board on screen is not drawn yet" in gantt.redraw(str(tmp_path), show=False)
    assert asked["start_new_session"] is True and asked["stdin"] == gantt.subprocess.DEVNULL


def test_the_images_carry_the_tool_and_its_notes():
    """Both images copy the same file to /usr/local/bin/gantt, and its notes are in the Knowledge Database."""
    base = (ROOT / "images" / "base" / "Dockerfile").read_text(encoding="utf-8")
    hosted = (ROOT / "images" / "linux-desktop-v1" / "Dockerfile").read_text(encoding="utf-8")
    assert "COPY linux-desktop-v1/gantt.py /usr/local/bin/gantt" in base
    assert "COPY linux-desktop-v1/knowledge/gantt /knowledge/gantt" in base
    assert "COPY gantt.py /usr/local/bin/gantt" in hosted
    assert "COPY knowledge /knowledge" in hosted
    assert (ROOT / "images" / "linux-desktop-v1" / "knowledge" / "gantt" / "project-board.md").read_text(
        encoding="utf-8").startswith("# gantt")
    assert b"\r" not in PATH.read_bytes(), "Unix line endings: the file is a program on Linux"
    apps = json.loads((ROOT / "images" / "base" / "base.json").read_text(encoding="utf-8"))["apps"]
    entry = next(a for a in apps if a["command"].startswith("gantt"))
    assert entry["check"] == "gantt --version" and entry["window"]


def test_the_copy_in_the_community_list_is_the_same_file():
    """The community pack "gantt" carries a copy of this file for computers whose image lacks the tool. Set
    SCRUTIFAI_PACKS to a checkout of the community list to compare the two."""
    packs = os.environ.get("SCRUTIFAI_PACKS")
    if not packs:
        pytest.skip("SCRUTIFAI_PACKS is not set")
    copy = Path(packs) / "packs" / "gantt" / "gantt.py"
    assert copy.read_bytes() == PATH.read_bytes(), "run: cp images/linux-desktop-v1/gantt.py <packs>/packs/gantt/"
