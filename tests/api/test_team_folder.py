"""Open folder on the person's own PC (api/team_folder.py, api/routes/local.py): the owner's page asks with ids only,
the host helper gets the files of the scope with signed links, and the owner can stop the copy. Open edition only."""

import time
import uuid

import pytest
from sqlalchemy import update

from api import team_folder
from api.routes import local
from core.extensions import ext
from core.settings import settings
from core.storage import get_storage, live_copy_key
from db.models import LocalRequest, Run, RunEvent, RunFile, Team
from tests.api.test_mcp import FakeHub, _settings, _token, hub  # noqa: F401  (fixtures)
from tests.api.test_team_results import _chunks, _ids, _save, _stopped, _zip_team
from tests.api.test_teams_v2 import H, _new, _running, _teams_on  # noqa: F401

pytestmark = pytest.mark.usefixtures("_teams_on")

SECRET = "local-secret-for-tests-0123456789abcdef"
HELPER = {"Authorization": f"Bearer {SECRET}"}
OTHER = {"X-Dev-User": "b@example.com"}


@pytest.fixture(autouse=True)
def _open(monkeypatch):
    monkeypatch.setattr(settings, "addon", None)
    monkeypatch.setattr(ext, "loaded", None)
    monkeypatch.setattr(ext, "identity", None)
    monkeypatch.setattr(settings, "local_token", SECRET)
    monkeypatch.setattr(settings, "file_link_secret", "a-secret-for-file-links")


async def _ask(client, team, scope="all", headers=H, claim=True) -> str:
    r = await client.post("/local/requests", json={"kind": "open_folder", "payload": {"team": team["id"], "scope": scope}}, headers=headers)
    assert r.status_code == 201, r.text
    rid = r.json()["id"]
    if claim:
        got = (await client.post("/local/helper/claim", headers=HELPER)).json()
        assert got == {"id": rid, "kind": "open_folder", "payload": {"team": team["id"], "scope": scope}}
    return rid


async def _files(client, rid, after=None):
    r = await client.get(f"/local/helper/{rid}/files", params={"after": after} if after else None, headers=HELPER)
    assert r.status_code == 200, r.text
    return r.json()


def _paths(body) -> list[str]:
    return sorted("/".join(f["path"]) for f in body["files"])


async def test_the_helper_gets_every_saved_file_of_the_team_with_a_link_to_its_bytes(client, db, hub):
    team = await _zip_team(client, db)
    rid = await _ask(client, team)
    body = await _files(client, rid)
    # the team's start is a number (milliseconds), never a text: the helper makes the day in a folder's name itself
    started = body["team"].pop("started")
    assert type(started) is int and abs(started - time.time() * 1000) < 3_600_000
    assert body["team"] == {"id": team["id"], "name": "Grants"}
    assert body["open"] == [] and body["next"] is None
    # what the zip of everything holds: each computer's folder, without the hidden backup
    assert _paths(body) == [
        "Lead/report.md", "Lead/team/final/car.png", "Lead/team/renders/f1.png", "Lead/team/renders/f2.png", "W1/w1.txt",
    ]
    by = {"/".join(f["path"]): f for f in body["files"]}
    assert by["Lead/report.md"]["size"] == 6 and by["Lead/report.md"]["time"] > 1_600_000_000_000
    for f in body["files"]:
        assert f["url"].startswith("/runs/") and "sig=" in f["url"]  # a link of this install: a path, no host
    # the link gives the bytes with no sign-in header
    r = await client.get(by["Lead/team/renders/f2.png"]["url"])
    assert r.status_code == 200 and r.content == b"png2"


async def test_one_computer_one_folder_and_the_results(client, db, hub):
    team = await _zip_team(client, db)
    body = await _files(client, await _ask(client, team, "W1"))
    assert body["open"] == ["W1"] and _paths(body) == ["W1/w1.txt"]
    body = await _files(client, await _ask(client, team, "Lead/team/renders"))
    assert body["open"] == ["Lead", "team", "renders"]
    assert _paths(body) == ["Lead/team/renders/f1.png", "Lead/team/renders/f2.png"]
    body = await _files(client, await _ask(client, team, "results"))
    assert body["open"] == ["Results"] and _paths(body) == ["Results/car.png"]
    r = await client.get(body["files"][0]["url"])
    assert r.status_code == 200 and r.content == b"car"


async def test_a_result_saved_under_a_cleaned_name_is_in_the_results_folder(client, db, hub):
    # A file whose own name Windows cannot keep is saved under a cleaned one (host_agent/supervisor.py). The results
    # zip finds it by that name, and so does the folder: all four results, as the page shows them.
    team = await _zip_team(client, db)
    lead = _ids(team)["Lead"]
    delivered = [
        "/home/agent/team/final/car.png", "/home/agent/output/pictures/Screenshot 10:22:33.png",
        "/home/agent/team/Screenshot 10:22:33.png", "/home/agent/output/a:b.txt", "/home/agent/output/gone*.txt",
    ]
    items = [{"label": "Lead", "path": p, "note": None, "size": 1} for p in delivered]
    await db.execute(update(Team).where(Team.id == uuid.UUID(team["id"])).values(deliverables=items))
    await _save(db, lead, "pictures/Screenshot 10_22_33.png", b"PNG")
    await _save(db, lead, "team/Screenshot 10_22_33.png", b"SHARED")
    await _save(db, lead, "a_b.txt", b"the other file")
    await _save(db, lead, "a_b (2).txt", b"colon")
    # what the stop said (_send_renamed): only a name that is not the plain cleaned one needs it
    db.add(RunEvent(run_id=lead, kind="files_renamed", payload={"renamed": {"a:b.txt": "a_b (2).txt"}}))
    await db.commit()
    body = await _files(client, await _ask(client, team, "results"))
    assert body["open"] == ["Results"]
    assert _paths(body) == [
        "Results/Screenshot 10_22_33 (2).png", "Results/Screenshot 10_22_33.png", "Results/a_b (2).txt", "Results/car.png",
    ]
    by = {"/".join(f["path"]): f for f in body["files"]}
    assert (await client.get(by["Results/Screenshot 10_22_33.png"]["url"])).content == b"PNG"
    assert (await client.get(by["Results/Screenshot 10_22_33 (2).png"]["url"])).content == b"SHARED"
    assert (await client.get(by["Results/a_b (2).txt"]["url"])).content == b"colon"


async def test_a_folder_name_with_a_sign_of_a_search_pattern_matches_only_itself(client, db, hub):
    team = await _zip_team(client, db)
    ids = _ids(team)
    await _save(db, ids["W1"], "a_b/x.txt", b"1")
    await _save(db, ids["W1"], "axb/y.txt", b"2")
    await _save(db, ids["W1"], "a%/z.txt", b"3")
    assert _paths(await _files(client, await _ask(client, team, "W1/a_b"))) == ["W1/a_b/x.txt"]
    assert _paths(await _files(client, await _ask(client, team, "W1/a%"))) == ["W1/a%/z.txt"]


async def test_a_big_scope_comes_in_pages(client, db, hub, monkeypatch):
    monkeypatch.setattr(team_folder, "PAGE", 2)
    team = await _zip_team(client, db)
    rid = await _ask(client, team)
    seen, after, pages = [], None, 0
    while True:
        body = await _files(client, rid, after)
        seen += ["/".join(f["path"]) for f in body["files"]]
        pages += 1
        after = body["next"]
        if after is None:
            break
    assert pages >= 3
    assert sorted(seen) == [
        "Lead/report.md", "Lead/team/final/car.png", "Lead/team/renders/f1.png", "Lead/team/renders/f2.png", "W1/w1.txt",
    ]
    assert len(seen) == len(set(seen))
    for bad in ("x", "not-an-id/a.txt", f"{uuid.uuid4()}/", "/a"):
        r = await client.get(f"/local/helper/{rid}/files", params={"after": bad}, headers=HELPER)
        assert r.status_code == 422, bad


async def test_a_live_team_gives_its_save_files_now_copy_and_nothing_before_one(client, db, hub):
    team = await _new(client, db, workers=1)
    await _running(db, team["id"])
    ids = _ids(team)
    rid = await _ask(client, team)
    r = await client.get(f"/local/helper/{rid}/files", headers=HELPER)
    assert r.status_code == 409 and r.json()["detail"] == team_folder.NOT_SAVED
    db.add(RunFile(run_id=ids["Lead"], kind="live_copy", path="team/plan.md", size_bytes=4))
    await db.commit()
    await get_storage().put(live_copy_key(str(ids["Lead"]), "team/plan.md"), _chunks(b"plan"))
    body = await _files(client, rid)
    assert _paths(body) == ["Lead/team/plan.md"]
    assert body["files"][0]["url"].startswith(f"/teams/{team['id']}/copy/Lead/")
    r = await client.get(body["files"][0]["url"])
    assert r.status_code == 200 and r.content == b"plan"
    # W1 runs and has no copy yet: its own folder is not saved
    r = await client.get(f"/local/helper/{await _ask(client, team, 'W1')}/files", headers=HELPER)
    assert r.status_code == 409


@pytest.mark.parametrize("scope", ["W7", "all/x", "results/x", "Lead/../x", "", 7, None, "x" * 1001])
async def test_a_scope_the_team_does_not_have_gives_no_files(client, db, hub, scope):
    team = await _zip_team(client, db)
    r = await client.post("/local/requests", json={"kind": "open_folder", "payload": {"team": team["id"], "scope": scope}}, headers=H)
    rid = r.json()["id"]
    await client.post("/local/helper/claim", headers=HELPER)
    r = await client.get(f"/local/helper/{rid}/files", headers=HELPER)
    assert r.status_code in (400, 404, 422), r.text


async def test_only_the_askers_own_team(client, db, hub):
    team = await _zip_team(client, db)
    # another signed-in person names the owner's team: the helper gets nothing for that request
    rid = await _ask(client, team, headers=OTHER, claim=False)
    await client.post("/local/helper/claim", headers=HELPER)
    assert (await client.get(f"/local/helper/{rid}/files", headers=HELPER)).status_code == 404
    for bad in ("not-an-id", str(uuid.uuid4()), None, 5):
        r = await client.post("/local/requests", json={"kind": "open_folder", "payload": {"team": bad, "scope": "all"}}, headers=H)
        rid = r.json()["id"]
        await client.post("/local/helper/claim", headers=HELPER)
        assert (await client.get(f"/local/helper/{rid}/files", headers=HELPER)).status_code == 404, bad


async def test_the_files_are_only_for_the_helper_and_only_while_it_works_on_that_request(client, db, hub, monkeypatch):
    team = await _zip_team(client, db)
    rid = await _ask(client, team, claim=False)
    # not claimed yet
    assert (await client.get(f"/local/helper/{rid}/files", headers=HELPER)).status_code == 409
    await client.post("/local/helper/claim", headers=HELPER)
    # the owner's own page, a wrong token and no token: never
    for headers in (H, {}, {"Authorization": "Bearer wrong"}, {"Authorization": SECRET}):
        assert (await client.get(f"/local/helper/{rid}/files", headers=headers)).status_code == 401
    # an agent's or the connector's scr_ token is not the helper
    _, auth = await _token(db, "a@example.com")
    assert (await client.get(f"/local/helper/{rid}/files", headers=auth)).status_code == 401
    assert (await client.get(f"/local/helper/{uuid.uuid4()}/files", headers=HELPER)).status_code == 404
    # another kind of request copies no files
    other = (await client.post("/local/requests", json={"kind": "agent_status", "payload": {"team": team["id"], "scope": "all"}}, headers=H)).json()["id"]
    await client.post("/local/helper/claim", headers=HELPER)
    assert (await client.get(f"/local/helper/{other}/files", headers=HELPER)).status_code == 409
    # finished: no more files
    await client.post(f"/local/helper/{rid}/done", json={"ok": True, "message": "Opened."}, headers=HELPER)
    assert (await client.get(f"/local/helper/{rid}/files", headers=HELPER)).status_code == 409


async def test_an_agents_token_cannot_ask_for_a_folder_or_stop_a_copy(client, db, hub, monkeypatch):
    team = await _zip_team(client, db)
    rid = await _ask(client, team)
    _, auth = await _token(db, "a@example.com")
    monkeypatch.setattr(settings, "dev_auth", False)
    body = {"kind": "open_folder", "payload": {"team": team["id"], "scope": "all"}}
    assert (await client.post("/local/requests", json=body, headers=auth)).status_code == 401
    assert (await client.post("/local/requests", json=body, headers={**auth, "X-ScrutifAI-Member": team["members"][0]["run_id"]})).status_code == 401
    assert (await client.post("/local/requests", json=body)).status_code == 401
    assert (await client.post(f"/local/requests/{rid}/stop", headers=auth)).status_code == 401
    assert (await client.post(f"/local/requests/{rid}/stop")).status_code == 401
    row = await db.get(LocalRequest, uuid.UUID(rid), populate_existing=True)
    assert row.status == "running"


async def test_the_connector_has_no_tool_that_opens_a_folder(client, db, hub):
    from api.routes import mcp as mcp_mod

    text = repr(mcp_mod.TOOLS).lower() if hasattr(mcp_mod, "TOOLS") else ""
    assert "open_folder" not in text and "/local/" not in text
    import inspect

    assert "LocalRequest" not in inspect.getsource(mcp_mod)


async def test_hosted_has_no_open_folder(client, db, hub, monkeypatch):
    team = await _zip_team(client, db)
    rid = await _ask(client, team)
    monkeypatch.setattr(settings, "addon", "hosted")
    body = {"kind": "open_folder", "payload": {"team": team["id"], "scope": "all"}}
    assert (await client.post("/local/requests", json=body, headers=H)).status_code == 404
    assert (await client.get(f"/local/helper/{rid}/files", headers=HELPER)).status_code == 404
    assert (await client.post(f"/local/requests/{rid}/stop", headers=H)).status_code == 404


async def test_the_owner_stops_a_copy_and_the_helper_learns_it(client, db, hub):
    team = await _zip_team(client, db)
    rid = await _ask(client, team)
    assert (await client.post(f"/local/helper/{rid}/progress", json={"message": "Copying 1 of 5 files"}, headers=HELPER)).status_code == 200
    assert (await client.post(f"/local/requests/{rid}/stop", headers=OTHER)).status_code == 404  # the asker only
    r = await client.post(f"/local/requests/{rid}/stop", headers=H)
    assert r.status_code == 200, r.text
    assert r.json() == {"id": rid, "kind": "open_folder", "status": "failed", "message": local.ASKER_STOPPED, "result": None}
    # every later call of the helper for it is refused, and a sign of life does not bring it back
    assert (await client.post(f"/local/helper/{rid}/progress", json={"message": "Copying 2 of 5 files"}, headers=HELPER)).status_code == 409
    assert (await client.post(f"/local/helper/{rid}/beat", headers=HELPER)).status_code == 409
    assert (await client.get(f"/local/helper/{rid}/files", headers=HELPER)).status_code == 409
    assert (await client.post(f"/local/helper/{rid}/done", json={"ok": True, "message": "Opened."}, headers=HELPER)).status_code == 409
    assert (await client.get(f"/local/requests/{rid}", headers=H)).json()["message"] == local.ASKER_STOPPED
    # a second stop changes nothing
    assert (await client.post(f"/local/requests/{rid}/stop", headers=H)).json()["status"] == "failed"


async def test_a_press_nobody_took_up_is_stopped_and_never_claimed_later(client, db, hub):
    team = await _zip_team(client, db)
    rid = await _ask(client, team, claim=False)
    assert (await client.post(f"/local/requests/{rid}/stop", headers=H)).json()["status"] == "failed"
    r = await client.post("/local/helper/claim", headers=HELPER)
    assert r.status_code == 204


async def test_a_finished_request_stays_as_it_ended_and_other_kinds_are_not_stopped(client, db, hub):
    team = await _zip_team(client, db)
    rid = await _ask(client, team)
    await client.post(f"/local/helper/{rid}/done", json={"ok": True, "message": "Opened."}, headers=HELPER)
    r = await client.post(f"/local/requests/{rid}/stop", headers=H)
    assert (r.json()["status"], r.json()["message"]) == ("done", "Opened.")
    other = (await client.post("/local/requests", json={"kind": "install_agent", "payload": {"tool": "codex"}}, headers=H)).json()["id"]
    assert (await client.post(f"/local/requests/{other}/stop", headers=H)).status_code == 409
    assert (await client.get(f"/local/requests/{other}", headers=H)).json()["status"] == "queued"
    assert (await client.post(f"/local/requests/{uuid.uuid4()}/stop", headers=H)).status_code == 404
    assert (await client.post("/local/requests/not-an-id/stop", headers=H)).status_code == 404


async def test_a_computer_that_still_saves_after_the_stop_is_not_ready(client, db, hub):
    team = await _zip_team(client, db)
    lead = _ids(team)["Lead"]
    await db.execute(update(Run).where(Run.id == lead).values(status="finishing"))
    await db.commit()
    r = await client.get(f"/local/helper/{await _ask(client, team, 'Lead')}/files", headers=HELPER)
    assert r.status_code == 409
    body = await _files(client, await _ask(client, team, "results"))
    assert body["files"] == []  # as the results zip: nothing until the Lead has saved
