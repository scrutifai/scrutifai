# gantt: the project board of a job

`gantt` keeps the plan and the history of a job that is split into tasks. You tell it what happens. It draws the
board again each time: a Calc workbook (`BOARD.ods`) that stays open on the desktop, with the sheets Scope, Tasks,
Gantt, Risks and Log. At the end it writes the record of the job as an Excel file for the owner.

Every event gets its time from this computer's clock, in UTC. You never type a duration.

## The commands

```
gantt plan plan.json                  make the board, or change the plan (history is kept)
gantt start T1                        T1 is in work now
gantt reported T1 "file is in ..."    its worker says it is done
gantt checked T1 "what you saw"       you checked the output yourself: done
gantt back T1 "what failed"           not good: the next round starts
gantt blocked T1 "why"                it cannot go on (gantt start T1 when it can)
gantt note "..."                      a line for the log (gantt note T1 "..." for one task)
gantt req R1 passed "..."             a requirement's result: passed, not-met or not-checked
gantt status                          where every task stands, as text
gantt export /home/agent/output/project-record.xlsx
gantt open                            show the board on screen (a sample when there is none)
```

Options, before or after the command:

- `--at 14:05`: the event happened at this UTC time, for example the stamp of the message that reported it. Without
  it the time is now.
- `--owner W2`, with `start` or `back`: the task moves to another worker. The earlier worker's time is kept.
- `--dir FOLDER`: the board's folder. The default is `/home/agent/team`, which every computer of a team shares.
- `gantt plan plan.json --new`: a new job. The old board goes to `old-boards/` in the same folder.

## The plan file

```json
{"goal": "A 10-page market report as a PDF, for an installer who picks two brands",
 "requirements": [{"id": "R1", "text": "Price table of 8 models", "check": "8 rows, every price has a source link"}],
 "not_included": ["Installation costs"],
 "assumptions": ["Prices are UK retail prices with VAT"],
 "risks": [{"risk": "Makers publish no prices", "sign": "Fewer than 5 prices after 15 minutes",
            "action": "Use prices from two large resellers and say so"}],
 "tasks": [{"id": "T1", "name": "Collect the prices", "owner": "W1", "needs": [], "serves": ["R1"], "est_min": 25},
           {"id": "T2", "name": "Write the recommendation", "owner": "W2", "needs": ["T1"], "serves": ["R1"],
            "est_min": 20,
            "loop": {"reviewer": "Lead", "good": "Each reason points to a number in the table", "max_rounds": 3}}]}
```

- `goal`, `requirements` and `tasks` are needed. The other lists can be left out.
- `needs`: the tasks whose checked output this task uses. A task starts only when all of them are checked.
- `serves`: the requirements the task is for.
- `est_min`: your estimate in minutes, for agents and not for people: a simple file takes a few minutes. A task is shown as late when it is past its estimate by half.
- `loop`: for a task that will likely need more than one try. It names who reviews, what a good result looks like
  and the most rounds you plan (2 to 9, 3 when left out).

## How to work with it

- When the goal or the split of the work changes, change the plan file and run `gantt plan` again. A task you take
  out is shown as dropped, with its history. A task you add is new. A changed requirement loses its result.
- `reported` is the worker's word. `checked` is yours, after you opened the output. Write what you saw.
- `back` opens the next round of a task, from "in work" too when you looked at a version before it was reported. The
  board shows the round number in the Tasks sheet and in the bar of the
  Gantt chart. Past the planned rounds, `gantt` tells you to change something.
- A task whose inputs are not checked does not start. Check them first, or take them out of its `needs` in the plan.
- `gantt status` is the fast way to see what is in work, what is ready, what is late and the longest chain of
  tasks still open. Read it before you write to the owner.
- Give each requirement its result with `gantt req` before the export.
- The export has the sheets Summary, Tasks, Rounds, Gantt, Risks and Log. Deliver it with the result.

## The files

In the board's folder:

- `BOARD.json`: the plan and every event. This is the record.
- `BOARD.json.bak`: the record before the last command.
- `BOARD.ods`: the drawing of the record. Do not edit it by hand: the next command draws it again.

The window on the desktop shows this computer's own copy of `BOARD.ods`, so two computers of a team never lock the
file for each other.

## Known problems

- "The board on screen was not drawn again": the event is recorded. LibreOffice did not answer in time, most often
  because a dialog is open in it. Close the dialog. The next command draws the board, or run `gantt open`.
- The board's window was closed: commands still write `BOARD.ods`. `gantt open` shows it again.
- "the stored board cannot be read": copy `BOARD.json.bak` over `BOARD.json`.
- A message that starts with `gantt:` is an error. Nothing was changed. The message says what to do.
