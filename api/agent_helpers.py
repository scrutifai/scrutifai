"""Which subagents a team computer's agent runs right now, for the green squares on the team page
(docs/superpowers/specs/2026-12-30-subagents-design.md).

The launcher reads them from the agent's log and names them in its report (`POST /teams/{id}/agents` with `helpers`:
[{"n", "text"}], n the subagent's number and text the short description its agent gave it). It says the list again
with every heartbeat while one runs, so a list nobody repeated for KEEP_SECONDS is gone: a closed launcher or a
sleeping PC leaves no squares. Kept in this process only, like api/agent_activity.py.
"""

import time
import uuid

TEXT_MAX = 120
MOST = 8
KEEP_SECONDS = 90.0

_lists: dict[str, tuple[float, list[dict]]] = {}


def _key(run_id) -> str:
    try:
        return str(uuid.UUID(str(run_id)))
    except ValueError:
        return str(run_id)


def _clean(text) -> str:
    """One line of plain text, at most TEXT_MAX long. It is shown as text, never as markup."""
    return " ".join(str(text or "").split())[:TEXT_MAX].rstrip()


def note(run_id, helpers: list[dict], now: float | None = None) -> None:
    """The launcher's list for this computer, in place of the one before. An empty list clears it at once."""
    k = _key(run_id)
    by_n: dict[int, dict] = {}
    for h in helpers:
        by_n[int(h["n"])] = {"n": int(h["n"]), "text": _clean(h.get("text"))}  # the same number twice: the later one
    kept = [by_n[n] for n in sorted(by_n)][:MOST]
    if kept:
        _lists[k] = (time.monotonic() if now is None else now, kept)
    else:
        _lists.pop(k, None)


def current(run_id, now: float | None = None) -> list[dict]:
    k = _key(run_id)
    entry = _lists.get(k)
    if entry is None:
        return []
    at, kept = entry
    if (time.monotonic() if now is None else now) - at > KEEP_SECONDS:
        _lists.pop(k, None)
        return []
    return [dict(h) for h in kept]
