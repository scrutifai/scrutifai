"""Team auto start (docs/superpowers/specs/2026-12-21-team-autostart-design.md): with the owner's set-up saved, a Lead's
or sub-Lead's proposal that fits it starts at once, through the same `accept_proposal` as the owner's Start workers
press. One that does not fit stays pending and its proposer is told what would fit.

The set-up is the team's `layout` JSON: the shape {"sub_leads", "workers_each", "lead_workers", "gpu"} plus
"auto_start" (bool) and "models" (allowed model ids, or absent for any connected model). A layout without
"auto_start" (a team made before this) counts as off. A team with the experimental third level (api/teams.py
DEEP_KEYS) also has "group_leads" and "group_workers" in its shape: a sub-Lead's proposal is checked against both
its workers and its group Leads, a group Lead's against "group_workers".

`check` holds the fit rules (F1-F6) and touches no database. `after_proposal`, `run_pending` and `save_setup` are what
api/teams.py and the routes call.
"""

import re
import uuid
from dataclasses import dataclass, field

from fastapi import HTTPException
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from api import teams as team_api
from api.events import record_event
from core.compute.pool import is_gpu
from core.sessions.lifecycle import LIVE
from db.models import Run, Team, TeamMessage, TeamProposal, User

SHAPE_KEYS = ("sub_leads", "workers_each", "lead_workers", "gpu", *team_api.DEEP_KEYS)
_W = re.compile(r"^W\d+$")


@dataclass
class Fit:
    ok: bool
    why: str = ""  # for the proposer and the owner: what does not fit and what would
    full: bool = False  # nothing more fits where the proposer proposes
    gpu: dict = field(default_factory=dict)  # label -> the worker gets the set-up's GPU
    no_gpu: list = field(default_factory=list)  # asked for a GPU the set-up has none left of


def is_on(layout) -> bool:
    return isinstance(layout, dict) and layout.get("auto_start") is True


def shape(layout) -> dict | None:
    """The layout as the owner's shape only (what the feed's `layout` always was)."""
    if not isinstance(layout, dict):
        return None
    return {k: layout[k] for k in SHAPE_KEYS if k in layout}


def setup(layout) -> dict:
    """The feed's `setup`: {"auto_start", "models"}."""
    models = layout.get("models") if isinstance(layout, dict) else None
    return {"auto_start": is_on(layout), "models": list(models) if isinstance(models, list) else None}


def _norm(task) -> str:
    return " ".join(str(task or "").split()).casefold()


def describe(layout: dict, models: list[dict]) -> str:
    """"2 sub-Leads with 3 workers each, one worker with a GPU (9 computers); models: Opus 5.5"."""
    text = team_api.layout_text(shape(layout))
    allowed = setup(layout)["models"]
    if allowed:
        text += "; models: " + ", ".join(team_api.model_name(models, i) or i for i in allowed)
    return text


def _room_text(who: str, kind: str, have: int, most: int) -> str:
    if most == 0:
        return f"the set-up gives {who} no {kind}s"
    return f"{who} has {have} of {most} {kind}s in the set-up: propose at most {most - have} more"


def _model_reasons(entries: list[dict], layout, models: list[dict]) -> list[str]:
    allowed = setup(layout)["models"]
    if not allowed:
        return []
    out = []
    for e in entries:
        if e.get("model") not in allowed:
            name = team_api.model_name(models, e.get("model")) or e.get("model")
            names = ", ".join(team_api.model_name(models, i) or i for i in allowed)
            uses = f"uses {name}" if name else "names no model"
            out.append(f"{e['label']} {uses}: the set-up allows only {names}")
    return out


def _duplicate_reasons(entries: list[dict], members: list[dict]) -> list[str]:
    tasks = {_norm(x.get("task")): x["label"] for x in members if x.get("task")}
    seen: dict[str, str] = {}
    out = []
    for e in entries:
        key = _norm(e.get("task"))
        if key in tasks:
            out.append(f"{e['label']}'s task is the same as {tasks[key]}'s, which is already in the team")
        elif key in seen:
            out.append(f"{seen[key]} and {e['label']} have the same task")
        seen.setdefault(key, e["label"])
    return out


def check(layout: dict, members: list[dict], entries: list[dict], proposer: str, seats: int,
          models: list[dict]) -> Fit:
    """Does a proposal fit the owner's set-up? `members`: the team's computers ever, [{"label", "role", "task",
    "gpu"}] (a stopped one still counts, as for seats). `entries`: the proposal's [{"label", "role"?, "task", "model",
    "gpu"}]. `seats`: the team's seats (`seats_max`). A misfit's `why` names what does fit; `full` only when the
    proposer has no room of any kind left."""
    lay = shape(layout)
    reasons: list[str] = []  # what does not fit
    subs_new = [e for e in entries if e.get("role") == "lead"]
    workers_new = [e for e in entries if e.get("role") != "lead"]
    cap = min(seats, team_api.layout_size(lay) + _past(lay, members))
    seat_room = cap - len(members)
    # F1 structure, F5 full
    if proposer == team_api.LEAD:
        subs_have = sum(1 for x in members if x["role"] == team_api.SUBLEAD and team_api.lead_level(x["label"]) == 1)
        own_have = sum(1 for x in members if _W.match(str(x["label"])))
        subs_room, own_room = lay["sub_leads"] - subs_have, lay["lead_workers"] - own_have
        if subs_new and len(subs_new) > subs_room:
            if subs_room <= 0:
                reasons.append(f"the team already has all {team_api._plural(lay['sub_leads'], 'sub-Lead')} of the set-up")
            else:
                reasons.append(_room_text("the team", "sub-Lead", subs_have, lay["sub_leads"]))
        if workers_new and len(workers_new) > own_room:
            if lay["lead_workers"] == 0:
                reasons.append("the set-up gives the Lead no workers of its own: its sub-Leads propose the workers")
            elif own_room <= 0:
                reasons.append(f"the Lead's own workers are full ({own_have} of {lay['lead_workers']})")
            else:
                reasons.append(_room_text("the Lead", "worker", own_have, lay["lead_workers"]))
        full = seat_room <= 0 or (subs_room <= 0 and own_room <= 0)
    else:
        # A sub-Lead (its workers and, with the experimental third level, its group Leads) or a group Lead (workers).
        most_w, most_l = _group_caps(lay, proposer)
        have, leads_have = _group_has(members, proposer)
        group_room, leads_room = most_w - have, most_l - leads_have
        if len(workers_new) > group_room:
            if group_room <= 0:
                reasons.append(f"{proposer}'s group is full ({have} of {most_w} workers)")
            else:
                reasons.append(_room_text(proposer, "worker", have, most_w))
        if subs_new and len(subs_new) > leads_room:
            if most_l == 0:
                reasons.append(f"the set-up gives {proposer} no group Leads")
            elif leads_room <= 0:
                reasons.append(f"{proposer} already has all {team_api._plural(most_l, 'group Lead')} of the set-up")
            else:
                reasons.append(_room_text(proposer, "group Lead", leads_have, most_l))
        full = seat_room <= 0 or (group_room <= 0 and leads_room <= 0)
    # F2 count
    if len(entries) > seat_room:
        reasons.append(f"the team has {team_api._plural(max(seat_room, 0), 'free seat')} (at most {cap} computers)")
    reasons += _model_reasons(entries, layout, models)  # F3
    reasons += _duplicate_reasons(entries, members)  # F4
    # F6 GPU: never a misfit
    left = (1 if lay.get("gpu") else 0) - sum(1 for x in members if x.get("gpu"))
    gpu, no_gpu = {}, []
    for e in workers_new:
        give = bool(e.get("gpu")) and left > 0
        gpu[e["label"]] = give
        if give:
            left -= 1
        elif e.get("gpu"):
            no_gpu.append(e["label"])
    if not reasons:
        return Fit(True, gpu=gpu, no_gpu=no_gpu)
    who = "the Lead" if proposer == team_api.LEAD else proposer
    why = f"Auto start: this proposal does not fit the owner's set-up ({describe(layout, models)}): {'; '.join(reasons)}."
    if full:
        why += f" Nothing more to propose for {who}: carry on with the computers you have."
    else:
        why += " " + _what_fits(proposer, subs_new, workers_new, seat_room,
                                *((subs_room, own_room) if proposer == team_api.LEAD else (leads_room, group_room)))
        why += " Propose again so it fits, and it starts at once."
    return Fit(False, why=why, full=full, gpu=gpu, no_gpu=no_gpu)


def _past(lay: dict, members: list[dict]) -> int:
    """The main Lead's computers past the set-up (the owner added them, or pressed Start workers by hand): they take no
    room from the sub-Leads' groups."""
    subs = sum(1 for x in members if x["role"] == team_api.SUBLEAD and team_api.lead_level(x["label"]) == 1)
    own = sum(1 for x in members if _W.match(str(x["label"])))
    return max(subs - lay["sub_leads"], 0) + max(own - lay["lead_workers"], 0)


def check_added(entries: list[dict], members: list[dict], asked: int, layout, models: list[dict]) -> Fit:
    """Does the main Lead's proposal fit what the owner added with Add computers (`asked`)? The shape does not matter,
    the number, the allowed models and the duplicates do."""
    reasons = []
    if len(entries) > asked:
        reasons.append(f"the owner added {team_api._plural(asked, 'computer')} and this proposes {len(entries)}")
    reasons += _model_reasons(entries, layout, models) + _duplicate_reasons(entries, members)
    if not reasons:
        return Fit(True)
    return Fit(False, why=f"This proposal does not start by itself: {'; '.join(reasons)}. Propose at most "
                          f"{team_api._plural(asked, 'worker')} for the computers the owner added, and they start at once.")


def _group_caps(lay: dict, lead: str) -> tuple[int, int]:
    """(workers, Leads) the set-up gives a Lead below the main one: a sub-Lead "workers_each" and "group_leads", a
    group Lead "group_workers" and no Leads."""
    if team_api.lead_level(lead) == 1:
        return lay["workers_each"], lay.get("group_leads", 0)
    return lay.get("group_workers", 0), 0


def _group_has(members: list[dict], lead: str) -> tuple[int, int]:
    """(workers, Leads) a Lead has had under it: a stopped one still counts."""
    mine = [str(x["label"]) for x in members if team_api.lead_of(x["label"]) == lead]
    leads = sum(1 for label in mine if team_api.lead_level(label) is not None)
    return len(mine) - leads, leads


def _what_fits(proposer: str, subs_new: list, workers_new: list, seat_room: int, subs_room: int, own_room: int) -> str:
    """The room the proposer has left, as advice: "Propose sub-Leads (2 left) instead of workers." For a sub-Lead
    `own_room` is its group's room and `subs_room` its group Leads' (0 without the experimental third level)."""
    subs, own = min(max(subs_room, 0), seat_room), min(max(own_room, 0), seat_room)
    if proposer != team_api.LEAD:
        if subs:
            return (f"What fits now: up to {team_api._plural(subs, 'group Lead')} (role lead)"
                    + (f" and up to {team_api._plural(own, 'worker')} of your own." if own else "."))
        return f"What fits now: up to {team_api._plural(own, 'worker')} in your group."
    if workers_new and own == 0 and subs:
        return f"Propose sub-Leads ({subs} left) instead of workers: each sub-Lead proposes its own workers."
    if subs_new and subs == 0 and own:
        return f"Propose workers of your own ({own} left) instead of sub-Leads."
    offers = ([f"up to {team_api._plural(subs, 'sub-Lead')} (role lead)"] if subs else []) + (
        [f"up to {team_api._plural(own, 'worker')} of your own"] if own else [])
    return f"What fits now: {' and '.join(offers)}."


def room(layout, members: list[dict], seats: int, models: list[dict]) -> dict | None:
    """What the owner's set-up still has room for, for team_status: seats, sub-Leads, the Lead's own workers, each
    sub-Lead's workers, the GPU and the allowed models. None without a layout. Stopped members count, as in `check`.
    With the experimental third level: "group_leads_left" per sub-Lead, and each group Lead's workers are in
    "group_workers_left" beside the sub-Leads'."""
    lay = shape(layout)
    if not lay:
        return None
    leads = sorted((x["label"] for x in members if x["role"] == team_api.SUBLEAD), key=team_api._order)
    subs = [s for s in leads if team_api.lead_level(s) == 1]
    allowed = setup(layout)["models"]
    left = {s: (_group_caps(lay, s), _group_has(members, s)) for s in leads}
    deep = {"group_leads_left": {s: max(left[s][0][1] - left[s][1][1], 0) for s in subs}} if team_api.is_deep(lay) else {}
    return {
        "auto_start": is_on(layout),
        "layout": team_api.layout_text(lay),
        "seats_left": max(min(seats, team_api.layout_size(lay) + _past(lay, members)) - len(members), 0),
        "sub_leads_left": max(lay["sub_leads"] - len(subs), 0),
        "lead_workers_left": max(lay["lead_workers"] - sum(1 for x in members if _W.match(str(x["label"]))), 0),
        "group_workers_left": {s: max(left[s][0][0] - left[s][1][0], 0) for s in leads},
        **deep,
        "gpu_left": max((1 if lay.get("gpu") else 0) - sum(1 for x in members if x.get("gpu")), 0),
        "models": [team_api.model_name(models, i) or i for i in allowed] if allowed else "any connected model",
    }


# -- the database side -----------------------------------------------------------------------------


def member_rows(runs: list[Run]) -> list[dict]:
    return [{"label": r.team_label, "role": r.team_role, "task": r.team_task, "gpu": is_gpu(r.config)} for r in runs]


def entries_of(p: TeamProposal) -> list[dict]:
    return [dict(w) for w in p.workers or []]


async def fit_of(db: AsyncSession, team: Team, p: TeamProposal) -> Fit:
    runs = await team_api.members(db, team.id)
    seats = await team_api.seats_max(db, team)
    return check(team.layout, member_rows(runs), entries_of(p), p.proposer or team_api.LEAD, seats, list(team.models or []))


def _verb(names: list[str]) -> str:
    return "is" if len(names) == 1 else "are"


ALREADY = "The owner already started this proposal with Start workers: you got (or get) a message saying which start."
REPLACED = "This proposal was replaced by a newer one while it was being checked: the newer proposal counts."


@dataclass
class Outcome:
    kind: str  # started | misfit | failed | already | replaced | off
    message: str = ""  # for the proposer
    names: list = field(default_factory=list)
    new: bool = True  # misfit: not told before for this proposal (M7)


async def _start(db: AsyncSession, hub, team: Team, p: TeamProposal, fit: Fit, added: bool = False) -> Outcome:
    """Start a fitting proposal as the owner's press would; the caller holds the team's lock. An HTTPException from
    the start comes through: the proposal is back to pending (accept_proposal's _abandon). `added`: it fits what the
    owner added with Add computers, not the set-up."""
    proposer = p.proposer or team_api.LEAD
    pid = p.id
    out = await team_api.accept_proposal(db, hub, team.user_id, team.id, p.id, gpu=fit.gpu, auto=True, locked=True)
    started = out["members"]
    names = [m["label"] for m in started]
    if not names:  # nothing started here (M1): never an empty "are starting"
        await db.commit()
        return Outcome("already", ALREADY)
    no_free = [m["label"] for m in started if fit.gpu.get(m["label"]) and not m["gpu"]]  # G4: no GPU free on a host
    if added:
        p = await db.get(TeamProposal, pid, populate_existing=True)
        p.workers = [{**dict(w), "added": True} for w in p.workers or []]  # the card says who started it
        team_api.add_system_line(db, team.id, f"{', '.join(names)} {_verb(names)} starting: you added {'it' if len(names) == 1 else 'them'}")
    else:
        team_api.add_system_line(db, team.id, f"Auto start: {', '.join(names)} {_verb(names)} starting ({proposer}'s proposal fits your set-up)")
    for label in fit.no_gpu:
        team_api.add_system_line(db, team.id, f"{label} asked for a GPU, but the set-up has none left. It runs without one.")
    await db.commit()
    channel = "" if proposer == team_api.LEAD else f" in #{proposer}"
    because = ("The owner added computers, so your proposal started at once" if added
               else "Your proposal fits the owner's set-up, so it started at once (auto start)")
    text = (f"{because}: {', '.join(names)} {_verb(names)} "
            f"starting. Each one's task is pinned (team_pins{channel}). Combine their results when they report.")
    if lead := next((m["label"] for m in started if m["role"] == team_api.SUBLEAD), None):
        text += f" Each {team_api.lead_name(lead)} proposes its own workers; " + (
            "the owner starts them, unless they fit a set-up with auto start on." if added
            else "those that fit the set-up start at once too.")
    text += "".join(f" {label} asked for a GPU, but the set-up has none left: it runs without one." for label in fit.no_gpu)
    text += "".join(f" {label} {team_api.GPU_NONE_FREE}" for label in no_free)
    return Outcome("started", text, names)


async def _told(db: AsyncSession, team_id: uuid.UUID, p: TeamProposal, line: str) -> bool:
    """This exact grey line was already written for this proposal (M7: tell a misfit once per fit result)."""
    n = await db.scalar(
        select(func.count()).select_from(TeamMessage).where(
            TeamMessage.team_id == team_id, TeamMessage.sender == team_api.SYSTEM, TeamMessage.text == line,
            TeamMessage.created_at >= p.created_at,
        )
    )
    return bool(n)


# For the main Lead only, after a misfit: the owner's own words in the chat are more than the set-up.
OWNER_ASKED = (
    " If the owner asked for these computers in the chat, do not propose fewer: this proposal waits on the team page as "
    "it is. Tell the owner to press Start workers on it."
)


async def auto_one(db: AsyncSession, hub, team_id: uuid.UUID, proposal_id: uuid.UUID) -> Outcome:
    """Check one proposal and start it when it fits, all under the team's lock (M2, M3): the main Lead's against what
    the owner added with Add computers (`teams.extra_computers`) first, then each one against the set-up."""
    async with team_api.team_lock(db, team_id):
        team = await db.get(Team, team_id, populate_existing=True)
        p = await db.get(TeamProposal, proposal_id, populate_existing=True)
        asked = team.extra_computers if team is not None and (p.proposer or team_api.LEAD) == team_api.LEAD else 0
        if team is None or team.stopped_at is not None or not (is_on(team.layout) or asked):
            await db.commit()
            return Outcome("off")
        if p.status == "accepted":
            await db.commit()
            return Outcome("already", ALREADY)
        if p.status != "pending":
            await db.commit()
            return Outcome("replaced", REPLACED)
        proposer = p.proposer or team_api.LEAD
        fit, added = Fit(False), False
        if asked:
            rows = member_rows(await team_api.members(db, team_id))
            fit = check_added(entries_of(p), rows, asked, team.layout, list(team.models or []))
            added = fit.ok
        if not fit.ok and is_on(team.layout):
            by_setup = await fit_of(db, team, p)
            fit = fit if asked and not by_setup.ok else by_setup  # a misfit while computers were added: say how many
        if not fit.ok:
            line = f"{proposer}'s proposal waits for you. {fit.why}"
            new = not await _told(db, team_id, p, line)
            if new:
                team_api.add_system_line(db, team_id, line)
            await db.commit()
            hint = OWNER_ASKED if proposer == team_api.LEAD and not asked else ""
            return Outcome("misfit", fit.why + hint, new=new)
        try:
            return await _start(db, hub, team, p, fit, added)
        except HTTPException as e:
            await db.rollback()
            if e.status_code == 409 and "replaced" in str(e.detail):  # M4
                return Outcome("replaced", REPLACED)
            team_api.add_system_line(
                db, team_id, f"Auto start could not start {proposer}'s proposal: {e.detail}. Press Start workers to try again."
            )
            await db.commit()
            return Outcome("failed", f"Auto start could not start your proposal: {e.detail}. It waits for the owner's "
                                     "Start workers on the team page; carry on with your own part meanwhile.")


async def after_proposal(db: AsyncSession, hub, team_id: uuid.UUID, proposal_id: uuid.UUID) -> dict | None:
    """Right after a proposal is stored: None when auto start is off, else {"message"[, "started"]} for the proposer's
    tool result. A misfit stays pending with a grey line for the owner."""
    out = await auto_one(db, hub, team_id, proposal_id)
    if out.kind == "off":
        return None
    return {"started": out.names, "message": out.message} if out.kind == "started" else {"message": out.message}


async def _tell(db: AsyncSession, team_id: uuid.UUID, label: str, text: str) -> None:
    """A system note in a live member's owner block (no tool call of its is waiting). Commits."""
    member = team_api.find_member(await team_api.members(db, team_id), label)
    if member is None or member.status not in {s.value for s in LIVE}:
        await db.commit()
        return
    run = await db.get(Run, member.id, with_for_update=True, populate_existing=True)
    await record_event(db, run, "user_message", {"text": text, "system": True})  # commits


async def run_pending(db: AsyncSession, hub, team: Team) -> list[str]:
    """Each Lead's pending proposal, checked and started when it fits (the owner just saved the set-up). The proposer
    is told as a system note: what started, why it failed to start (M5), or a misfit's reply when its fit result is
    new (C5, M7). Returns the labels started."""
    team_id = team.id
    started: list[str] = []
    pending = [(p.id, p.proposer or team_api.LEAD) for p in await team_api.latest_proposals(db, team_id) if p.status == "pending"]
    await db.commit()
    for pid, proposer in pending:
        out = await auto_one(db, hub, team_id, pid)
        if out.kind == "started":
            started += out.names
        if out.kind in ("started", "failed") or (out.kind == "misfit" and out.new):
            await _tell(db, team_id, proposer, out.message)
    return started


async def save_setup(db: AsyncSession, hub, team: Team, raw_layout, auto_start: bool) -> dict:
    """The owner's Set-up panel (S4): the shape, the GPU, the models and the auto start switch. Tells the Lead when the
    shape changed, then starts each pending proposal that fits when auto start is on. Returns {"layout", "setup",
    "started"}. 409 stopped, 422 malformed or bigger than the team may have."""
    if team.stopped_at is not None:
        await db.rollback()
        raise HTTPException(409, "the team has stopped")
    try:
        if raw_layout is None:
            raise HTTPException(422, "the set-up needs a layout: sub_leads, workers_each, lead_workers and gpu")
        layout = team_api.setup_layout(team_api.clean_layout(raw_layout), list(team.models or []), auto_start)
        owner = await db.get(User, team.user_id)
        most = await team_api.owner_seats(db, owner, layout)  # by the new layout: it may add or drop the group Leads
        if why := team_api.too_big(team_api.layout_size(layout), most):
            raise HTTPException(422, why)
    except HTTPException:
        await db.rollback()
        raise
    before = shape(team.layout)
    team.layout = layout
    text = team_api.layout_text(shape(layout))
    team_api.add_system_line(
        db, team.id, f"You saved the set-up: {describe(layout, list(team.models or []))}. Auto start {'on' if auto_start else 'off'}."
    )
    await db.commit()
    if shape(layout) != before:
        how = ("Proposals that fit it start at once." if auto_start
               else "The owner starts each proposal with Start workers.")
        await _tell(db, team.id, team_api.LEAD, f"The owner saved the team's set-up: {text}. Propose exactly that. {how}")
    started = await run_pending(db, hub, team) if auto_start else []
    team = await db.get(Team, team.id, populate_existing=True)
    out = {"layout": shape(team.layout), "setup": setup(team.layout), "started": started}
    await db.commit()
    return out
