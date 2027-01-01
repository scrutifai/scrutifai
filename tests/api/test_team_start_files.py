"""Files given before a team starts (owner 2026-12-31: "adding files before hand, before the run begins").

`POST /teams` takes `files`: paths in the owner's Files, as a computer's start takes them (api/routes/runs.py
`CreateRun.files`). They go to the Lead's computer with its StartRun, so the host puts them in /home/agent/files before
any agent starts. The Lead is told which files and where, the way a later upload is told: an owner line on its run,
which its first tool result brings, and `files_note` in the team's feed for its first prompt."""

import uuid

from sqlalchemy import func, select

from api import teams as team_api
from api.routes import mcp as mcp_mod
from api.routes.runs import MAX_RUN_FILES
from core.hostproto import StartRun
from db.models import Run, RunEvent, Team, User, UserFile
from tests.api.test_mcp import _settings, _token  # noqa: F401  (fixtures)
from tests.api.test_team_continue import H, OWNER, _host, _open_edition, hub  # noqa: F401  (fixtures)

A = "teams/ab12cd34/brief.pdf"
B = "teams/ab12cd34/data/sales.csv"
NOTE = f"The owner added these files: {A}, {B}. They are in /home/agent/files."


async def _own(db, client, *paths, email=OWNER):
    await client.get("/me", headers={"X-Dev-User": email})  # the account exists
    uid = (await db.execute(select(User.id).where(User.email == email))).scalar_one()
    for p in paths:
        db.add(UserFile(user_id=uid, path=p, object_key=f"users/{uid}/blobs/{uuid.uuid4().hex}", size_bytes=3))
    await db.commit()


async def _start(client, db, headers=H, **body):
    await _host(db)
    return await client.post("/teams", json={"name": "Grants", "task": "Find grants", **body}, headers=headers)


async def _feed(client, team) -> dict:
    return (await client.get(f"/teams/{team['id']}", headers=H)).json()


async def _owner_lines(db, run_id) -> list[dict]:
    rows = (await db.execute(
        select(RunEvent).where(RunEvent.run_id == uuid.UUID(run_id), RunEvent.kind == "user_message").order_by(RunEvent.id)
    )).scalars().all()
    return [dict(r.payload) for r in rows]


async def test_the_leads_computer_starts_with_the_files(client, db, hub):
    await _own(db, client, A, B)
    r = await _start(client, db, workers=1, files=[A, B])
    assert r.status_code == 201, r.text
    by_run = {m.run_id: m for m in hub.sent(StartRun)}
    members = {m["label"]: m["run_id"] for m in r.json()["members"]}
    assert by_run[members["Lead"]].files == [A, B]
    assert by_run[members["W1"]].files == []
    lead = await db.get(Run, uuid.UUID(members["Lead"]), populate_existing=True)
    assert lead.input_files == [A, B]


async def test_the_lead_is_told_which_files_and_where(client, db, hub):
    await _own(db, client, A, B)
    team = (await _start(client, db, workers=1, files=[A, B])).json()
    members = {m["label"]: m["run_id"] for m in team["members"]}
    assert await _owner_lines(db, members["Lead"]) == [{"text": NOTE, "system": True}]
    assert await _owner_lines(db, members["W1"]) == []
    # The Lead's first tool result brings it, as it brings a later upload's note.
    [told] = await mcp_mod.take_owner_messages(db, uuid.UUID(members["Lead"]))
    assert told["text"] == NOTE


async def test_the_feed_has_the_note_for_the_first_prompt_and_the_chat_line(client, db, hub):
    await _own(db, client, A, B)
    team = (await _start(client, db, workers=1, files=[A, B])).json()
    feed = await _feed(client, team)
    notes = {m["label"]: m["files_note"] for m in feed["members"]}
    assert notes == {"Lead": NOTE, "W1": None}
    [line] = [m for m in feed["messages"] if m["to"] == "Lead"]
    assert (line["text"], line["system"], line["from"]) == (NOTE, True, "owner")


async def test_a_team_with_no_files_is_as_before(client, db, hub):
    r = await _start(client, db)
    assert r.status_code == 201, r.text
    [start] = hub.sent(StartRun)
    assert start.files == []
    lead = r.json()["members"][0]["run_id"]
    assert await _owner_lines(db, lead) == []
    assert [m["files_note"] for m in (await _feed(client, r.json()))["members"]] == [None]


async def test_an_empty_list_is_no_files(client, db, hub):
    r = await _start(client, db, files=[])
    assert r.status_code == 201, r.text
    assert await _owner_lines(db, r.json()["members"][0]["run_id"]) == []


async def test_a_file_named_twice_goes_in_once(client, db, hub):
    await _own(db, client, A)
    r = await _start(client, db, files=[A, A])
    assert r.status_code == 201, r.text
    [start] = hub.sent(StartRun)
    assert start.files == [A]


async def test_the_launchers_token_gives_files_too(client, db, hub):
    await _own(db, client, A)
    _, headers = await _token(db)
    r = await _start(client, db, headers=headers, files=[A])
    assert r.status_code == 201, r.text
    [start] = hub.sent(StartRun)
    assert start.files == [A]


async def _refused(client, db, hub, files) -> str:
    r = await _start(client, db, files=files)
    assert r.status_code == 422, r.text
    assert hub.sent(StartRun) == []
    assert await db.scalar(select(func.count()).select_from(Team)) == 0  # no team is made
    detail = r.json()["detail"]
    assert isinstance(detail, str)  # plain words, never a list of field errors
    return detail


async def test_a_file_that_is_not_in_the_owners_files_refuses_the_start(client, db, hub):
    await _own(db, client, A)
    assert await _refused(client, db, hub, [A, "teams/ab12cd34/gone.txt"]) == "not in your files: teams/ab12cd34/gone.txt"


async def test_another_persons_file_is_not_in_your_files(client, db, hub):
    await _own(db, client, A, email="b@example.com")
    assert await _refused(client, db, hub, [A]) == f"not in your files: {A}"


async def test_more_files_than_a_computer_starts_with_are_refused(client, db, hub):
    paths = [f"teams/ab12cd34/f{i}.txt" for i in range(MAX_RUN_FILES + 1)]
    await _own(db, client, *paths)
    assert await _refused(client, db, hub, paths) == f"a team starts with at most {MAX_RUN_FILES} files: add the rest after it starts"


async def test_exactly_the_most_files_start(client, db, hub):
    paths = [f"teams/ab12cd34/f{i}.txt" for i in range(MAX_RUN_FILES)]
    await _own(db, client, *paths)
    r = await _start(client, db, files=paths)
    assert r.status_code == 201, r.text
    [start] = hub.sent(StartRun)
    assert start.files == paths


async def test_files_that_are_not_a_list_of_paths_are_refused(client, db, hub):
    words = "files must be a list of paths in your Files"
    assert await _refused(client, db, hub, "a.txt") == words
    assert await _refused(client, db, hub, [1]) == words
    assert await _refused(client, db, hub, ["../etc/passwd"]) == words
    assert await _refused(client, db, hub, ["/abs.txt"]) == words


def test_the_note_names_twenty_files_and_counts_the_rest():
    assert team_api.files_note([]) is None
    assert team_api.files_note(None) is None
    assert team_api.files_note(["a.txt"]) == "The owner added these files: a.txt. They are in /home/agent/files."
    many = [f"f{i}.txt" for i in range(23)]
    assert team_api.files_note(many) == (
        f"The owner added these files: {', '.join(many[:20])} and 3 more. They are in /home/agent/files."
    )
