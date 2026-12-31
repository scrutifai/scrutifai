"""Which subagents each team computer's agent runs (api/agent_helpers.py), for the green squares on the team page:
the launcher names them in its report (`POST /teams/{id}/agents` with `helpers`), and a list nobody repeated for 90
seconds is gone (docs/superpowers/specs/2026-12-30-subagents-design.md)."""

import uuid

from api import agent_helpers as ah
from tests.api.test_mcp import _settings, _token  # noqa: F401  (fixtures)
from tests.api.test_team_continue import H, _end, _open_edition, _team, hub  # noqa: F401  (fixtures)


def _rid():
    return uuid.uuid4()


def test_none_by_default():
    assert ah.current(_rid()) == []


def test_note_and_current():
    rid = _rid()
    ah.note(rid, [{"n": 2, "text": "convert the PDFs"}, {"n": 1, "text": "check the price table"}], now=1000.0)
    assert ah.current(rid, now=1001.0) == [{"n": 1, "text": "check the price table"}, {"n": 2, "text": "convert the PDFs"}]
    assert ah.current(str(rid).upper(), now=1001.0) == ah.current(rid, now=1001.0)  # the id as text, in any case
    assert ah.current(_rid(), now=1001.0) == []


def test_gone_after_90_seconds():
    rid = _rid()
    ah.note(rid, [{"n": 1, "text": "x"}], now=1000.0)
    assert ah.KEEP_SECONDS == 90.0
    assert ah.current(rid, now=1090.0) == [{"n": 1, "text": "x"}]
    assert ah.current(rid, now=1090.1) == []
    ah.note(rid, [{"n": 1, "text": "x"}], now=2000.0)  # said again: there again
    assert ah.current(rid, now=2050.0) == [{"n": 1, "text": "x"}]


def test_an_empty_list_clears_at_once():
    rid = _rid()
    ah.note(rid, [{"n": 1, "text": "x"}], now=1000.0)
    ah.note(rid, [], now=1001.0)
    assert ah.current(rid, now=1001.0) == []


def test_text_is_one_line_and_cut_to_120():
    rid = _rid()
    ah.note(rid, [{"n": 1, "text": "  a\n\tb   c\r\n" + "x" * 300}], now=1000.0)
    [h] = ah.current(rid, now=1000.0)
    assert h["text"].startswith("a b c x") and len(h["text"]) == ah.TEXT_MAX == 120
    assert "\n" not in h["text"] and "\t" not in h["text"]


def test_text_is_kept_as_written_never_as_markup():
    rid = _rid()
    ah.note(rid, [{"n": 1, "text": "<b>bold</b> & <script>x</script>"}], now=1000.0)
    assert ah.current(rid, now=1000.0) == [{"n": 1, "text": "<b>bold</b> & <script>x</script>"}]


def test_empty_text_is_kept_as_empty():
    rid = _rid()
    ah.note(rid, [{"n": 1, "text": "   "}, {"n": 2, "text": ""}], now=1000.0)
    assert ah.current(rid, now=1000.0) == [{"n": 1, "text": ""}, {"n": 2, "text": ""}]


def test_the_same_number_twice_keeps_the_later_one_and_at_most_8_are_kept():
    rid = _rid()
    ah.note(rid, [{"n": 1, "text": "first"}, {"n": 1, "text": "second"}], now=1000.0)
    assert ah.current(rid, now=1000.0) == [{"n": 1, "text": "second"}]
    ah.note(rid, [{"n": n, "text": str(n)} for n in range(1, 12)], now=1000.0)
    assert [h["n"] for h in ah.current(rid, now=1000.0)] == list(range(1, ah.MOST + 1)) == list(range(1, 9))


async def _report(client, team, body, headers):
    return await client.post(f"/teams/{team['id']}/agents", json=body, headers=headers)


async def _member(client, team, label) -> dict:
    feed = (await client.get(f"/teams/{team['id']}", headers=H)).json()
    return next(m for m in feed["members"] if m["label"] == label)


async def test_report_with_helpers_shows_in_the_feed(client, db, hub):
    team = await _team(client, db)
    _, headers = await _token(db)
    assert (await _member(client, team, "W1"))["helpers"] == []
    body = {"label": "W1", "state": "started", "activity": "thinking",
            "helpers": [{"n": 1, "text": "check the price table"}, {"n": 2, "text": ""}]}
    r = await _report(client, team, body, headers)
    assert r.status_code == 200, r.text
    assert (await _member(client, team, "W1"))["helpers"] == [{"n": 1, "text": "check the price table"}, {"n": 2, "text": ""}]
    assert (await _member(client, team, "W2"))["helpers"] == []
    assert (await _member(client, team, "W1"))["activity"] == "thinking"
    # a report that names none clears them; one without the field leaves them as they are
    await _report(client, team, {**body, "helpers": [{"n": 3, "text": "last one"}]}, headers)
    await _report(client, team, {"label": "W1", "state": "started", "activity": "thinking"}, headers)
    assert (await _member(client, team, "W1"))["helpers"] == [{"n": 3, "text": "last one"}]
    await _report(client, team, {**body, "helpers": []}, headers)
    assert (await _member(client, team, "W1"))["helpers"] == []


async def test_nine_helpers_and_bad_ones_are_refused(client, db, hub):
    team = await _team(client, db)
    _, headers = await _token(db)
    base = {"label": "W1", "state": "started", "activity": "thinking"}
    for bad in (
        [{"n": n, "text": "x"} for n in range(1, 10)], [{"n": 0, "text": "x"}], [{"n": 9, "text": "x"}], [{"n": 1}],
        [{"n": 1, "text": "x" * 2001}], [{"n": "one", "text": "x"}], "three",
    ):
        r = await _report(client, team, {**base, "helpers": bad}, headers)
        assert r.status_code == 422, bad
    assert (await _member(client, team, "W1"))["helpers"] == []


async def test_stopped_computer_has_no_helpers(client, db, hub):
    team = await _team(client, db)
    _, headers = await _token(db)
    await _report(client, team, {"label": "W1", "state": "started", "activity": "thinking", "helpers": [{"n": 1, "text": "x"}]}, headers)
    assert (await _member(client, team, "W1"))["helpers"] == [{"n": 1, "text": "x"}]
    await _end(db, team)  # every computer has ended
    assert (await _member(client, team, "W1"))["helpers"] == []


async def test_an_agent_that_failed_or_lost_its_connection_has_no_helpers(client, db, hub):
    team = await _team(client, db)
    _, headers = await _token(db)
    running = {"label": "W1", "state": "started", "activity": "thinking", "helpers": [{"n": 1, "text": "x"}]}
    for state in ("failed", "reconnecting"):
        await _report(client, team, running, headers)
        assert (await _member(client, team, "W1"))["helpers"] == [{"n": 1, "text": "x"}]
        r = await _report(client, team, {"label": "W1", "state": state, "detail": "the agent stopped (exit code 1)"}, headers)
        assert r.status_code == 200, r.text
        member = await _member(client, team, "W1")
        assert member["helpers"] == [], state  # an agent that does not run, runs no subagents
        assert member["agent"]["state"] == state
