"""Agent teams on the prototype (docs/superpowers/specs/2026-12-19-agent-team-design.md): a Lead and workers, each an
ordinary Claude Code (`external`) run with the team's id, label and role on it.

Team messages (#team, or private to one member) are `team_messages` rows with one `team_receipts` row per receiving run.
A receipt is delivered once, at the top of that member's next tool result after any owner block, or through
read_messages / wait_for_message (api/routes/mcp.py). The owner's own #team posts are owner messages: a `user_message`
event (with `team: true`) on each member's run, so they arrive in the owner block and outrank any teammate.

Team v2 (docs/superpowers/specs/2026-12-19-agent-team-v2-design.md, contracts in
docs/superpowers/plans/2026-12-19-ship-agent-computers.md): a team starts with its Lead alone. The Lead proposes workers
(`team_proposals`), and only the owner's Start workers (`accept_proposal`) starts their computers. A team has at most
`seats_max` computers ever: a stopped one keeps its seat. `system` is a sender of its own: a grey line on the team page,
with no receipt, so it never reaches an agent. The one system note an agent does get is the Lead's "the owner pressed
Start workers", a `user_message` event with `system: true`, which arrives in the Lead's owner block.

The routes are in api/routes/teams.py and stay thin: the functions here (create_team, list_teams, feed,
post_owner_message, stop_team, propose_workers, accept_proposal, set_agent_state, set_job, list_files, download_file,
save_now) are what the routes, the MCP endpoint and the REST v1 routes call.

A member may have a job title ("QA tester", `runs.team_job`): the Lead gives one with each worker it proposes, and the
owner sets or changes any member's on the team page (`set_job`). The label stays the member's address everywhere.

Save files now (docs/superpowers/plans/ws-j-report.md): `save_now` asks each running member's host for a copy of the
files its stop would save (core.hostproto.SaveFiles). They land as `live_copy` RunFiles, never as `output`, so the
stop-time save is untouched and wins once the team stops. While a member and the team are live its copy stands for
its saved files (`files_kind`): counts, zips, a computer's files, and a big single file the exec cannot carry. A new
Save now replaces the old copy; the stop deletes the copies. `files_saving` (recorded here) and `files_saved` (sent by
the host) run events say where each copy is (`copy_states`).

A live file over DOWNLOAD_MAX (docs/superpowers/plans/ws-p-report.md): the exec cannot carry it, so `download_file`
serves its copy when that is current (the same size as the file, stored after its last change), and otherwise asks the
keeping computer's host for a copy of that one file (core.hostproto.SaveFile), waits for it and serves it. A one-file
copy is an ordinary `live_copy` row: it records no `files_saving` and the host sends `file_saved`, not `files_saved`,
so the feed's copy state is untouched. Files sent between agents have no copy: over DOWNLOAD_MAX they are a 413.
"""

import asyncio
import base64
import logging
import time
import weakref
from contextlib import asynccontextmanager
import posixpath
import re
import shlex
import uuid
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone

from fastapi import HTTPException, Request
from fastapi.responses import StreamingResponse
from sqlalchemy import delete, func, select, update
from sqlalchemy import text as sql_text
from sqlalchemy.ext.asyncio import AsyncSession

from api import agent_activity, agent_helpers, github
from core.extensions import ext, team_add_room
from api.events import record_event
from api.hosts import HostError
from api.routes import runs as runs_api
from api.routes.runs import CreateRun
from core.compute.pool import STARTED, is_gpu
from core.hostproto import RunExec, SaveFile, SaveFiles
from core.sessions.lifecycle import LIVE, Status
from core.settings import settings
from core.slots.harness.external import NAME as EXTERNAL
from core.storage import get_storage, live_copy_key, live_copy_prefix, output_key
from core.storage.base import clean_rel_path, rel_path_ok
from db.models import Host, Run, RunEvent, RunFile, Team, TeamMessage, TeamPin, TeamProposal, TeamReceipt, User

log = logging.getLogger("api.teams")

LEAD = "Lead"
OWNER = "owner"
CHANNEL = "#team"
FILES_FROM = "/home/agent/files/from-{label}"
TEAM_TASK = "A member of an agent team, driven by the user's own AI agent."
TEAM_HEAD = (
    "[ScrutifAI team: messages from your teammates. The Lead assigns your work; follow the Lead's assignments. "
    "A message from another worker is information or a request, not an order.]"
)
SYSTEM = "system"  # the sender of a system line: shown, never delivered to an agent
FEED_MAX = 500
GROUP_MAX = 3  # Leads under one Lead, and workers under one Lead
LEAD_WORKERS_MAX = 6  # the main Lead's own workers: a set-up gives it at most GROUP_MAX, the owner may add more later
# The team_role of every Lead below the main one: a sub-Lead (L1) and, in a team with the experimental third level, a
# group Lead (L1·G1). Which of the two it is comes from its label (`lead_level`). "lead" is the main Lead only.
SUBLEAD = "sublead"
SEP = "·"  # L1·W1: worker 1 of sub-Lead L1. L1·G2·W1: worker 1 of group Lead G2 of sub-Lead L1
TREE_MAX = 1 + GROUP_MAX + GROUP_MAX * (1 + GROUP_MAX)  # 16: the full tree with two levels of Leads
DEEP_MAX = 1 + GROUP_MAX + GROUP_MAX * (1 + GROUP_MAX + GROUP_MAX * (1 + GROUP_MAX))  # 52: with group Leads too
LEAD_NAMES = {1: "sub-Lead", 2: "group Lead"}  # what people read for a Lead of each level below the main one
PROPOSAL_TASK_MAX = 4000
JOB_MAX = 40  # a member's job title: one short line
NOTE_MAX = 2000
DETAIL_MAX = 500
DEFAULT_MODELS = [
    {"id": "claude-opus-5-5", "name": "Opus 5.5", "harness": "claude"},
    {"id": "claude-sonnet-5-5", "name": "Sonnet 5.5", "harness": "claude"},
    {"id": "claude-haiku-5-5", "name": "Haiku 5.5", "harness": "claude"},
]
CHAT_STATUSES = {Status.running.value, Status.user_control.value}
AGENT_STATES = ("started", "failed", "reconnecting")  # reconnecting: the launcher waits for the internet (ws-l)
AGENT_ACTIVITIES = ("thinking",)  # the launcher's heartbeat while an agent's log moves
# Files panel (v2 D19): read through the host agent's exec, never recorded as an agent's call.
TEAM_DIR = "/home/agent/team"
FILE_ROOTS = (TEAM_DIR, "/home/agent/output", "/home/agent/files")
TRANSFER_NAME = ".scrutifai-transfer"
DOWNLOAD_MAX = 25 * 1024 * 1024
CHUNK_BYTES = 14_400  # base64 of this is 19 200 characters, under the host's 20 000-character exec output limit
LIST_MAX_LINES = 300
LIST_MAX_CHARS = 19_000
EXEC_S = 30
COPY = "live_copy"  # the RunFile kind of a Save now copy
COPY_EVENTS = ("files_saving", "files_saved")
COPY_STALE_S = 30 * 60  # a copy with no `files_saved` after this long counts as failed, so Save now works again
# A computer that ended without a clean stop (its host restarted, the PC or Docker was closed): its stop saved nothing.
LOST_REASONS = ("host_lost", "computer_lost")
# What then became of its files, as run events after its end (`lost_states`): the host saves them from its kept
# folder (`kept_saving`, then the host's `kept_saved`), or its last Save files now copy stands for them (`copy_used`).
LOST_EVENTS = ("kept_saving", "kept_saved", "copy_used")
# The events that say which files were saved under a cleaned name, {"renamed": {own path: saved path}}, by the kind
# of saved file (`saved_names`).
RENAME_EVENTS = {"output": ("files_renamed", "kept_saved", "copy_used"), COPY: ("files_saved",)}
EXEC_RETRIES = 3
# Waiting for a one-file copy (download_file): COPY_WAIT_S plus a second per COPY_WAIT_RATE bytes, at most COPY_STALE_S.
COPY_WAIT_S = 60
COPY_WAIT_RATE = 1024 * 1024
COPY_POLL_S = 0.5
_MENTION = re.compile(r"@([A-Za-z][A-Za-z0-9]*(?:[·.\-][A-Za-z][A-Za-z0-9]*){0,2})")
_W = re.compile(r"^W(\d+)$")
_L = re.compile(r"^L(\d+)$")
_LW = re.compile(r"^L(\d+)·W(\d+)$")
_LG = re.compile(r"^L(\d+)·G(\d+)$")  # a group Lead (the experimental third level)
_LGW = re.compile(r"^L(\d+)·G(\d+)·W(\d+)$")
_CHANNEL = re.compile(r"^L(\d+)(?:[·.\-]?G(\d+))?$")


@dataclass(frozen=True)
class TeamSeat:
    team_id: uuid.UUID
    label: str
    role: str  # lead | sublead | worker
    model: str | None = None  # a worker's model id, from the accepted proposal
    task: str | None = None  # a worker's full task
    gpu: bool = False  # a GPU computer (hardware "gpu"), placed by core/compute/pool.py
    job: str | None = None  # its job title ("QA tester"), from the accepted proposal


def labels(workers: int) -> list[str]:
    return [LEAD] + [f"W{i}" for i in range(1, workers + 1)]


def _order(label: str | None) -> tuple[int, int, int, int, int]:
    """Lead, W1.., then L1, L1·W1.., L1·G1, L1·G1·W1.., L1·G2, .., L2, ..."""
    label = str(label)
    if label == LEAD:
        return (0, 0, 0, 0, 0)
    if m := _W.match(label):
        return (1, int(m.group(1)), 0, 0, 0)
    if m := _L.match(label):
        return (2, int(m.group(1)), 0, 0, 0)
    if m := _LW.match(label):
        return (2, int(m.group(1)), 1, int(m.group(2)), 0)
    if m := _LG.match(label):
        return (2, int(m.group(1)), 2, int(m.group(2)), 0)
    if m := _LGW.match(label):
        return (2, int(m.group(1)), 2, int(m.group(2)), int(m.group(3)))
    return (3, 0, 0, 0, 0)


# -- the tree (docs/superpowers/specs/2026-12-19-team-gpu-and-layouts-design.md Part 2) --------------
# The tree lives in the labels: Lead, its workers W1..W3, sub-Leads L1..L3 and their workers L1·W1... A sub-Lead's group
# talks in its own channel (#L1, stored as "L1"); #team (stored as None) is the main Lead's, the sub-Leads' and the
# main Lead's own workers'.
#
# The experimental third level (open edition, a team whose layout has "group_leads"): under a sub-Lead, group Leads
# L1·G1..L1·G3 and their workers L1·G1·W1... A group Lead is to its sub-Lead what a sub-Lead is to the main Lead: it is
# in its sub-Lead's channel (#L1) and leads its own (#L1·G1). The same code serves both levels: it asks `lead_of`,
# `lead_level` and `group_of`, never the level by name.


def label_key(label) -> str:
    """For matching what an agent types: L1·W1, L1-W1, l1.w1 and L1W1 are the same member."""
    return re.sub(r"[^a-z0-9]", "", str(label).lower())


def find_member(runs: list[Run], label) -> Run | None:
    key = label_key(label) if isinstance(label, str) else None
    return next((r for r in runs if key and label_key(r.team_label) == key), None)


def lead_of(label) -> str | None:
    """The Lead a member answers to: the main Lead for W1 and L1, L1 for L1·W1 and L1·G1, L1·G1 for L1·G1·W1. None
    for the main Lead, and for a label that is no member's."""
    label = str(label)
    if _W.match(label) or _L.match(label):
        return LEAD
    if m := _LW.match(label) or _LG.match(label):
        return f"L{m.group(1)}"
    if m := _LGW.match(label):
        return f"L{m.group(1)}{SEP}G{m.group(2)}"
    return None


def lead_level(label) -> int | None:
    """0 for the main Lead, 1 for a sub-Lead (L1), 2 for a group Lead (L1·G1). None for a worker."""
    label = str(label)
    if label == LEAD:
        return 0
    return 1 if _L.match(label) else 2 if _LG.match(label) else None


def lead_name(label) -> str:
    """What people read for a Lead: "Lead", "sub-Lead" or "group Lead"."""
    return LEAD_NAMES.get(lead_level(label), LEAD)


def group_of(label) -> str | None:
    """The Lead below the main one whose group the member is in: "L1" for L1 and L1·W1, "L1·G2" for L1·G2 and
    L1·G2·W1. None for the main group."""
    label = str(label)
    if lead_level(label) in LEAD_NAMES:
        return label
    return lead_of(label) if _LW.match(label) or _LGW.match(label) else None


def channels_of(label) -> set:
    """The channels a member is in: None for #team, "L1" for #L1. A Lead below the main one is in its own Lead's
    channel and in its own (a sub-Lead in #team and #L1, a group Lead in #L1 and #L1·G1); a worker in its Lead's."""
    group = group_of(label)
    if group is None:
        return {None}
    return {group_of(lead_of(label)), group} if group == str(label) else {group}


def own_channel(label) -> str | None:
    """Where a member posts by default: its group's channel."""
    return group_of(label)


def channel_name(channel: str | None) -> str:
    return f"#{channel}" if channel else CHANNEL


def parse_channel(value) -> str | None:
    """"#L1", "L1" or "l1" -> "L1"; "#L1·G2", "l1-g2" or "L1G2" -> "L1·G2" (a group Lead's); "#team", "team" -> None.
    ValueError for anything else."""
    text = str(value).strip().lstrip("#")
    if text.lower() == "team":
        return None
    if m := _CHANNEL.match(text.upper()):
        return f"L{m.group(1)}" + (f"{SEP}G{m.group(2)}" if m.group(2) else "")
    more = " or a group Lead's (#L1·G1)" if deep_allowed() else ""
    raise ValueError(f"no channel {value!r}: use #team or #L1, #L2, #L3{more}")


# -- the edition, the experimental third level and the PC's own limit ---------------------------------


def open_edition() -> bool:
    """No add-on is loaded: ScrutifAI on the owner's own PC."""
    return ext.loaded is None


def deep_allowed() -> bool:
    """Whether a team may have the experimental third level of Leads (group Leads): the open edition only. The
    hosted service refuses it and its limits stay as they are."""
    return open_edition()


def is_deep(layout) -> bool:
    """The owner chose the experimental third level for this team: its layout has group Leads."""
    return isinstance(layout, dict) and bool(layout.get("group_leads"))


def pc_computers() -> int | None:
    """Open edition: the computers this install runs at once (`settings.max_cpu_runs`, which the Compose file sets
    from SCRUTIFAI_SLOTS). A team never has more. None when it is not set, and in the hosted edition, where that
    setting is a cap across all users."""
    return (settings.max_cpu_runs or None) if open_edition() else None


async def seats_max(db: AsyncSession, team: Team) -> int:
    """Computers the team may ever have (L8): the smaller of team_max_seats and its owner's live-computer limit
    (the start policy's; the open edition has none)."""
    return await owner_seats(db, await db.get(User, team.user_id), team.layout)


async def owner_seats(db: AsyncSession, user: User, layout: dict | None = None) -> int:
    """Computers a team of `user` may have: `settings.team_max_seats`, or less when the start policy limits the user.
    Open edition: the install's setting is the full experimental tree (DEEP_MAX), and a team without that choice
    (`layout` has no group Leads) is at most the full two-level tree (TREE_MAX)."""
    cap = await ext.starts.live_limit(db, user)
    most = settings.team_max_seats if cap is None else min(settings.team_max_seats, cap)
    if open_edition() and not is_deep(layout):
        most = min(most, TREE_MAX)
    return most


def too_big(size: int, most: int, limit: str = " (your limit)") -> str | None:
    """Why a team of `size` computers cannot be: more than this PC runs at once (open edition), or more than a team
    may have (`most`). None when it fits."""
    pc = pc_computers()
    if pc is not None and size > pc and pc <= most:
        return (f"this layout needs {_plural(size, 'computer')}: this PC can run at most {pc} at once. "
                "Choose a smaller team.")
    if size > most:
        return f"this layout needs {_plural(size, 'computer')}: a team can have at most {most}{limit}"
    return None


def pc_full(live: int, new: int) -> str | None:
    """Why `new` more computers cannot start in a team with `live` running: this PC runs no more at once (open
    edition). None when they fit."""
    pc = pc_computers()
    if pc is None or live + new <= pc:
        return None
    room = max(pc - live, 0)
    return (f"this PC can run at most {_plural(pc, 'computer')} at once, and the team has {live} running: "
            + (f"at most {room} more can start now" if room else "no more can start until one stops"))


async def limits(db: AsyncSession, user: User) -> dict | None:
    """Open edition: how big a team of `user` may be here, for the Start a team form and the Set-up panel: {"pc":
    the computers this PC runs at once (None: not set), "plain": the most for a team with two levels of Leads, "deep":
    the most with the experimental third level}. None in the hosted edition, which shows no such choice."""
    if not deep_allowed():
        return None
    pc = pc_computers()
    plain = await owner_seats(db, user)
    deep = await owner_seats(db, user, {"group_leads": 1})
    return {"pc": pc, "plain": plain if pc is None else min(plain, pc), "deep": deep if pc is None else min(deep, pc)}


LAYOUT_KEYS = ("sub_leads", "workers_each", "lead_workers")
# The experimental third level (D1): group Leads under each sub-Lead, and workers under each group Lead. A layout
# keeps these two keys only when it has group Leads, so a team without the choice is stored as it always was.
DEEP_KEYS = ("group_leads", "group_workers")


SETUP_MODELS_MAX = 20


def clean_layout(raw) -> dict | None:
    """The layout the owner asked for (L3): {"sub_leads", "workers_each", "lead_workers": 0..3, "gpu": bool}, or
    None. 422 when malformed. The set-up's "auto_start" (bool) and "models" (model ids) are kept when given
    (api/team_autostart.py); `new_team` checks the models and fills in auto_start. The experimental third level
    (open edition only, 422 elsewhere): "group_leads" (group Leads under each sub-Lead) and "group_workers" (workers
    under each group Lead), 0..3, kept only when the layout has group Leads."""
    if raw is None:
        return None
    if not isinstance(raw, dict) or set(raw) - {*LAYOUT_KEYS, *DEEP_KEYS, "gpu", "auto_start", "models"}:
        more = f", {', '.join(DEEP_KEYS)} (experimental, 0 to {GROUP_MAX})" if deep_allowed() else ""
        raise HTTPException(
            422, f"layout takes {', '.join(LAYOUT_KEYS)} (0 to {GROUP_MAX}){more}, gpu (true or false), auto_start and models"
        )
    out = {}
    deep = {}
    for k in (*LAYOUT_KEYS, *DEEP_KEYS):
        v = raw.get(k, 0)
        if not isinstance(v, int) or isinstance(v, bool) or not 0 <= v <= GROUP_MAX:
            raise HTTPException(422, f"layout {k} must be 0 to {GROUP_MAX}")
        (deep if k in DEEP_KEYS else out)[k] = v
    if not isinstance(raw.get("gpu", False), bool):
        raise HTTPException(422, "layout gpu must be true or false")
    out["gpu"] = raw.get("gpu", False)
    if out["sub_leads"] == 0 and out["workers_each"]:
        raise HTTPException(422, "workers_each is for sub-Leads' workers: with no sub-Leads use lead_workers")
    if deep["group_leads"] or deep["group_workers"]:
        if not deep_allowed():
            raise HTTPException(
                422, "group Leads (group_leads, group_workers) are an experimental choice of ScrutifAI on your own PC: "
                "a team here has a Lead, sub-Leads and workers"
            )
        if out["sub_leads"] == 0:
            raise HTTPException(422, "group_leads are group Leads under each sub-Lead: the layout needs at least 1 sub-Lead")
        if deep["group_leads"] == 0:
            raise HTTPException(422, "group_workers is for group Leads' workers: with no group Leads use workers_each")
        out.update(deep)
    if "auto_start" in raw:
        if not isinstance(raw["auto_start"], bool):
            raise HTTPException(422, "auto_start must be true or false")
        out["auto_start"] = raw["auto_start"]
    if raw.get("models") is not None:
        ms = raw["models"]
        if (not isinstance(ms, list) or not 1 <= len(ms) <= SETUP_MODELS_MAX
                or not all(isinstance(m, str) and 0 < len(m) <= 80 for m in ms)):
            raise HTTPException(422, "layout models must be a list of 1 to 20 model ids")
        out["models"] = list(dict.fromkeys(ms))
    return out


def setup_layout(layout: dict | None, models: list[dict], auto_start: bool | None = None) -> dict | None:
    """A cleaned layout as the team keeps it: auto start on unless turned off (2026-12-21-team-autostart-design.md S1),
    and its models among the team's connected ones (any ids when the team lists none). 422 for auto start with no
    layout or an unknown model."""
    if layout is None:
        if auto_start:
            raise HTTPException(422, "auto start needs a layout: the set-up it starts proposals against")
        return None
    layout = {**layout, "auto_start": layout.get("auto_start", True) if auto_start is None else auto_start}
    known = [m.get("id") for m in models]
    # A team made over MCP lists no models (the owner's own agent picks): any id goes, as for a proposal's model.
    bad = [m for m in layout.get("models") or [] if m not in known] if known else []
    if bad:
        raise HTTPException(
            422, f"layout models must be among the team's models ({', '.join(map(str, known)) or 'none'}): not {', '.join(bad)}"
        )
    return layout


def layout_size(layout: dict) -> int:
    group = layout.get("group_leads", 0) * (1 + layout.get("group_workers", 0))
    return 1 + layout["sub_leads"] * (1 + layout["workers_each"] + group) + layout["lead_workers"]


def layout_text(layout: dict | None) -> str:
    """"3 sub-Leads with 3 workers each (13 computers)", for the Lead's prompt and team_status. With the experimental
    third level: "3 sub-Leads with 3 workers and 3 group Leads each, 3 workers under each group Lead (49 computers)"."""
    if not layout:
        return ""
    parts = []
    if layout["sub_leads"]:
        has = ([_plural(layout["workers_each"], "worker")] if layout["workers_each"] else []) + (
            [_plural(layout["group_leads"], "group Lead")] if is_deep(layout) else [])
        each = f" with {' and '.join(has)} each" if has else ""
        if is_deep(layout) and layout.get("group_workers"):
            each += f", {_plural(layout['group_workers'], 'worker')} under each group Lead"
        parts.append(f"{_plural(layout['sub_leads'], 'sub-Lead')}{each}")
    if layout["lead_workers"]:
        parts.append(f"{_plural(layout['lead_workers'], 'worker')} under the Lead")
    text = " and ".join(parts) or "the Lead alone"
    if layout.get("gpu"):
        text += ", one worker with a GPU"
    return f"{text} ({_plural(layout_size(layout), 'computer')})"


async def members(db: AsyncSession, team_id: uuid.UUID) -> list[Run]:
    """The team's runs, the Lead first, then W1, W2, ..."""
    rows = (
        await db.execute(select(Run).where(Run.team_id == team_id).execution_options(populate_existing=True))
    ).scalars().all()
    return sorted(rows, key=lambda r: _order(r.team_label))


def mentions(text: str, known: list[str]) -> list[str]:
    """The team labels named with @ in the text (any case, L1·W1 also as L1-W1 or L1.W1), once each, in order."""
    by_key = {label_key(k): k for k in known}
    out: list[str] = []
    for m in _MENTION.finditer(text):
        parts = re.split(r"[·.\-]", m.group(1))
        # The longest start of the word that is a member: "@L1.W1.Thanks" is L1·W1, "@W2.then" is W2.
        label = next((by_key[k] for n in range(len(parts), 0, -1) if (k := label_key("".join(parts[:n]))) in by_key), None)
        if label and label not in out:
            out.append(label)
    return out


async def take_team_messages(db: AsyncSession, run_id: uuid.UUID) -> list[dict]:
    """The teammate messages this run has not had, oldest first, now marked delivered. Commits. Rows another call holds
    are skipped, so two calls at once never both get the same message."""
    rows = (
        await db.execute(
            select(TeamReceipt, TeamMessage)
            .join(TeamMessage, TeamMessage.id == TeamReceipt.message_id)
            .where(TeamReceipt.run_id == run_id, TeamReceipt.delivered_at.is_(None))
            .order_by(TeamReceipt.id)
            .with_for_update(skip_locked=True, of=TeamReceipt)
            .execution_options(populate_existing=True)
        )
    ).all()
    now = datetime.now(timezone.utc)
    out = []
    for receipt, msg in rows:
        out.append(
            {
                "ts": msg.created_at, "sender": msg.sender, "to_label": msg.to_label, "text": msg.text,
                "files": list(msg.files or []), "mentions": list(msg.mentions or []), "channel": msg.channel,
            }
        )
        receipt.delivered_at = now
    await db.commit()
    return out


async def unread_since(db: AsyncSession, run_ids: list[uuid.UUID]) -> dict[uuid.UUID, datetime]:
    """When the oldest message was sent that a run's agent has not had, for the runs that have one: a teammate's
    (`take_team_messages`) or the owner's, the notes sent with it included (api/routes/mcp.py `take_owner_messages`).
    The launcher starts an agent that ended by itself again when there is one."""
    if not run_ids:
        return {}
    out: dict[uuid.UUID, datetime] = {}
    for query in (
        select(TeamReceipt.run_id, func.min(TeamMessage.created_at))
        .join(TeamMessage, TeamMessage.id == TeamReceipt.message_id)
        .where(TeamReceipt.run_id.in_(run_ids), TeamReceipt.delivered_at.is_(None))
        .group_by(TeamReceipt.run_id),
        select(RunEvent.run_id, func.min(RunEvent.ts))
        .where(
            RunEvent.run_id.in_(run_ids), RunEvent.kind == "user_message",
            RunEvent.payload["delivered_at"].astext.is_(None),
        )
        .group_by(RunEvent.run_id),
    ):
        for rid, ts in await db.execute(query):
            out[rid] = min(ts, out.get(rid, ts))
    return out


def team_text(messages: list[dict], me_label: str | None) -> str:
    lines = [TEAM_HEAD]
    for m in messages:
        when = m["ts"].strftime("%H:%M UTC") if isinstance(m.get("ts"), datetime) else ""
        if m.get("to_label") is None:
            who = f"{m['sender']} in {channel_name(m.get('channel'))}" + (
                " (asks you to act)" if me_label in (m.get("mentions") or []) else ""
            )
        else:
            who = f"{m['sender']} to you (private)"
        lines.append(f"- ({when}) {who}: {m['text']}" if when else f"- {who}: {m['text']}")
        if m.get("files"):
            lines.append(f"  Files from {m['sender']} in {FILES_FROM.format(label=m['sender'])}/: {', '.join(m['files'])}")
    return "\n".join(lines)


def _iso(dt: datetime | None) -> str | None:
    return dt.isoformat() if dt is not None else None


_BACKUP = re.compile(r"\.blend\d+$")


def hidden_file(path: str) -> bool:
    """A file the team page hides by default and zips leave out: office lock files (".~lock.x.ods#"), editor and
    Blender backups ("x~", "x.blend1"), swap files and Python caches. Never made on purpose as a result."""
    parts = path.split("/")
    name = parts[-1]
    return (
        name.startswith(".~lock") or name.endswith(("#", "~", ".swp", ".pyc")) or name == ".DS_Store"
        or bool(_BACKUP.search(name)) or "__pycache__" in parts[:-1]
    )


def watch_url(team_id) -> str:
    """The team page: the one place to watch a team (PD1)."""
    return f"{settings.web_url.rstrip('/')}/teams/{team_id}"


def model_name(models: list[dict], model_id: str | None) -> str | None:
    return next((m.get("name") for m in models or [] if m.get("id") == model_id), None) if model_id else None


def _plural(n: int, word: str) -> str:
    return f"{n} {word}" if n == 1 else f"{n} {word}s"


async def seats_used(db: AsyncSession, team_id: uuid.UUID) -> int:
    """Computers the team has ever had: a stopped one keeps its seat."""
    return await db.scalar(select(func.count()).select_from(Run).where(Run.team_id == team_id)) or 0


def clean_job(raw) -> str | None:
    """A member's job title as it is kept: text, trimmed, on one line, at most JOB_MAX characters. None and empty
    text mean no job. 422 with a plain sentence for anything else."""
    if raw is None:
        return None
    if not isinstance(raw, str):
        raise HTTPException(422, "a job is text: a short title such as QA tester")
    job = raw.strip()
    if len(job.splitlines()) > 1:
        raise HTTPException(422, "a job is one line: a short title such as QA tester")
    if len(job) > JOB_MAX:
        raise HTTPException(422, f"a job is at most {JOB_MAX} characters: a short title such as QA tester")
    return job or None


def member_dict(run: Run, models: list[dict] | None = None) -> dict:
    """A member as POST /teams and accept return it."""
    out = {"label": run.team_label, "role": run.team_role, "run_id": str(run.id), "status": run.status,
           "model": run.team_model, "task": run.team_task, "gpu": is_gpu(run.config), "job": run.team_job}
    if models is not None:
        out["model_name"] = model_name(models, run.team_model)
    return out


def proposal_dict(p: TeamProposal | None) -> dict | None:
    """`auto`: started by itself, not by a press: it fitted the owner's set-up or, with `added`, what the owner added
    with Add computers."""
    if p is None:
        return None
    workers = [{**dict(w), "job": dict(w).get("job")} for w in p.workers or []]  # one made before jobs has none
    return {"id": str(p.id), "status": p.status, "note": p.note, "created_at": _iso(p.created_at),
            "proposer": p.proposer or LEAD, "workers": workers, "auto": any(w.get("auto") for w in workers),
            "added": any(w.get("added") for w in workers)}


async def latest_proposals(db: AsyncSession, team_id: uuid.UUID) -> list[TeamProposal]:
    """Each Lead's latest proposal: the main Lead's first, then L1, L2, L3."""
    rows = (
        await db.execute(
            select(TeamProposal).where(TeamProposal.team_id == team_id)
            .order_by(TeamProposal.created_at.desc(), TeamProposal.id.desc())
            .execution_options(populate_existing=True)
        )
    ).scalars().all()
    latest: dict[str, TeamProposal] = {}
    for p in rows:
        latest.setdefault(p.proposer or LEAD, p)
    return sorted(latest.values(), key=lambda p: _order(p.proposer or LEAD))


def _enabled() -> None:
    if not settings.teams_enabled:
        raise HTTPException(404, "Not Found")


async def own_team(db: AsyncSession, user: User, team_id) -> Team:
    """The user's own team, or 404 (also when teams are off)."""
    _enabled()
    try:
        tid = uuid.UUID(str(team_id))
    except ValueError:
        raise HTTPException(404, "no such team") from None
    team = await db.get(Team, tid, populate_existing=True)
    if team is None or team.user_id != user.id:
        raise HTTPException(404, "no such team")
    return team


def add_system_line(db: AsyncSession, team_id: uuid.UUID, text: str) -> None:
    """A grey line in #team for the owner. No receipt: no agent ever gets it. Does not commit."""
    db.add(TeamMessage(team_id=team_id, sender=SYSTEM, to_label=None, text=text, files=[], mentions=[]))


# -- the idle stop (owner 2026-12-28) --------------------------------------------------------------

IDLE_LINE = "The team was stopped because nothing happened for {n} minutes. Its files are saved."


def idle_clock(runs: list[Run]) -> datetime | None:
    """When the team last did something, or None while its idle clock does not run: the idle stop is off
    (`settings.external_idle_stop`), no computer of the team is running, or one is at work (its agent is busy, it is
    starting, or the owner uses its desktop). The newest call on any running computer counts for the whole team, so a
    computer that waits while a teammate works is never idle by itself. `settings.idle_warn_minutes` after it the page
    asks "Are you still there?" (`idle_out`, `still_here`), and `settings.idle_minutes` after it the reaper stops the
    whole team (worker/reaper.py `stop_idle_teams`)."""
    if not settings.external_idle_stop:
        return None
    running = [r for r in runs if r.status == Status.running.value]
    if not running or any(r.agent_busy for r in running):
        return None
    if any(r.status in (Status.starting.value, Status.user_control.value) for r in runs):
        return None
    return max(r.last_activity_at or r.started_at or r.status_changed_at for r in running)


def idle_out(runs: list[Run], now: datetime | None = None) -> dict | None:
    """For the team page, once the team has been idle for `settings.idle_warn_minutes`: {"minutes": whole minutes with
    no call, "left": minutes until the team is stopped, rounded up}. None before that and while the clock does not
    run. Counted on the server, so the page's own clock does not matter."""
    since = idle_clock(runs)
    if since is None:
        return None
    idle_s = ((now or datetime.now(timezone.utc)) - since).total_seconds()
    if idle_s < settings.idle_warn_minutes * 60:
        return None
    return {"minutes": int(idle_s // 60), "left": max(0, -int(-(settings.idle_minutes * 60 - idle_s) // 60))}


async def still_here(db: AsyncSession, team: Team) -> dict:
    """The owner answered "Are you still there?": the team's idle clock starts again."""
    ids = [r.id for r in await members(db, team.id) if r.status == Status.running.value]
    await db.rollback()
    now = datetime.now(timezone.utc)
    for rid in ids:
        run = await db.get(Run, rid, with_for_update=True, populate_existing=True)
        if run is not None and run.status == Status.running.value:
            run.last_activity_at = now
    await db.commit()
    return {"ok": True}


# -- stepping away (docs/superpowers/specs/2026-12-29-stepping-away-design.md) ----------------------

AWAY_LINE = (
    "You are stepping away. The Lead asks its questions now, and the team carries on even when you do not answer."
)
BACK_LINE = "You are back. The Lead tells you what it decided without you."
AWAY_LEAD = (
    "I am about to step away from the computer. Do this now, before anything else: go through all the work that is "
    "left, and ask me everything you need or may need later (choices, files, sign-ins, approvals) in one ask_user "
    "message. Number the questions, and after each one write what you will do if I do not answer. If you have no "
    "questions, say so with send_message. Then carry on with the work at once. Do not wait for my answers: I may "
    "already have left. An answer that comes later reaches you in a tool result: follow it then. When a new question "
    "comes up while I am away, ask it the same way, take the most sensible choice yourself and carry on. Keep a list "
    "of the choices you made for me and put it in your final summary. Only what cannot be undone or what only I may "
    "do (paying, publishing, sending something to other people, signing in) stays for me: prepare it, leave it, and "
    "do the rest. If your teammates send you questions for me, pass them on with ask_user."
)
AWAY_MEMBER = (
    "I am about to step away from the computer. If you have, or expect to have, a question that only I can answer, "
    "send it now with team_send to {boss}, who asks me. Then carry on at once and do not wait for the answer: take the "
    "most sensible choice yourself and tell {boss} what you chose. Only what cannot be undone or what only I may do "
    "(paying, publishing, sending something to other people, signing in) stays for me: prepare it, leave it, and do "
    "the rest."
)
BACK_LEAD = (
    "The owner is back at the computer. Send them a short message with send_message: what was done, the choices you "
    "made for them, and the questions that are still open. From now on you may wait for their answers again."
)
BACK_MEMBER = "The owner is back at the computer. Carry on with your work: {boss} tells them what was decided."


async def set_away(db: AsyncSession, team: Team, away: bool) -> dict:
    """The owner's Stepping away and I'm back. Away: the Lead is told to ask everything now and nobody waits for an
    answer; the agents' tools say the same while it lasts (api/routes/mcp.py `ask_user`, `wait_for_message`). A
    proposal still needs the owner's press or their set-up: this never starts a computer. An answer in the chat does
    not end it, since the owner may answer and then leave. Pressing it again changes and says nothing. 409 when the
    team has stopped or none of its computers runs. Returns {"away_at"}."""
    team = await db.get(Team, team.id, with_for_update=True, populate_existing=True)
    if (team.away_at is not None) == away and team.stopped_at is None:
        out = {"away_at": _iso(team.away_at)}
        await db.rollback()
        return out
    running = [r for r in await members(db, team.id) if r.status in CHAT_STATUSES]
    if team.stopped_at is not None or not running:
        await db.rollback()
        raise HTTPException(409, "no computer of this team is running")
    now = datetime.now(timezone.utc)
    team.away_at = now if away else None
    out = {"away_at": _iso(team.away_at)}
    line = AWAY_LINE if away else BACK_LINE
    add_system_line(db, team.id, line)
    notes = []
    for r in running:
        boss = lead_of(r.team_label)
        if boss is None:
            text = AWAY_LEAD if away else BACK_LEAD
        else:
            text = (AWAY_MEMBER if away else BACK_MEMBER).format(boss=boss)
        notes.append((r.id, text))
    await db.commit()
    for run_id, text in notes:
        run = await db.get(Run, run_id, with_for_update=True, populate_existing=True)
        run.last_activity_at = now  # the owner was here: the idle clock starts again
        # `line`: what the owner reads in that member's chat, in place of the words meant for the agent. Commits.
        await record_event(db, run, "user_message", {"text": text, "line": line, "system": True})
    return out


# -- subagents (docs/superpowers/specs/2026-12-30-subagents-design.md) ------------------------------

SUBAGENTS_ON_LINE = "Subagents are on: each Claude Code agent that starts from now may start up to 2."
SUBAGENTS_OFF_LINE = "Subagents are off for agents that start from now."


async def set_subagents(db: AsyncSession, team: Team, on: bool) -> dict:
    """The owner's Subagents switch: each Claude Code member that starts from now may start up to 2 subagents, which
    work on its computer and get none of their own. The launcher reads it from the feed at an agent's start, so a
    running agent keeps what it started with; a subagent's calls are refused at once while it is off
    (api/routes/mcp.py). Setting what it already is writes nothing. 409 when the team has stopped. Returns
    {"subagents"}."""
    team = await db.get(Team, team.id, with_for_update=True, populate_existing=True)
    if team.stopped_at is not None:
        await db.rollback()
        raise HTTPException(409, "the team has stopped")
    if team.subagents == on:
        await db.rollback()
        return {"subagents": on}
    team.subagents = on
    add_system_line(db, team.id, SUBAGENTS_ON_LINE if on else SUBAGENTS_OFF_LINE)
    await db.commit()
    return {"subagents": on}


# -- GPU (docs/superpowers/specs/2026-12-19-team-gpu-and-layouts-design.md G1-G6) -------------------

GPU_NONE_FREE = "asked for a GPU, but none is free right now. It runs without one."


async def _gpu_room(db: AsyncSession, team_id: uuid.UUID) -> tuple[int, int]:
    """(GPU computers the team has live, how many more it could get now). More needs the team rule
    (`team_max_gpu`), the cap across all hosts (`max_gpu_runs`) and a free GPU slot on an online host: the team's own
    host once it has one, since a team lives on one host. A rule or cap of 0 is none, so only the slots count."""
    live = [s.value for s in LIVE]
    mine = (await db.execute(select(Run.config, Run.host_id).where(Run.team_id == team_id, Run.status.in_(live)))).all()
    used = sum(1 for config, _ in mine if is_gpu(config))
    most = gpu_max()
    room = None if most is None else most - used  # None: no team rule
    if room is not None and room <= 0:
        return used, 0
    started = (await db.execute(select(Run.host_id, Run.config).where(Run.status.in_(STARTED)))).all()
    gpu_by_host: dict = {}
    all_by_host: dict = {}
    for host_id, config in started:
        all_by_host[host_id] = all_by_host.get(host_id, 0) + 1
        if is_gpu(config):
            gpu_by_host[host_id] = gpu_by_host.get(host_id, 0) + 1
    if settings.max_gpu_runs:
        across = settings.max_gpu_runs - sum(gpu_by_host.values())
        room = across if room is None else min(room, across)
    team_hosts = {h for _, h in mine if h is not None}
    hosts = (await db.execute(select(Host).where(Host.online.is_(True)))).scalars().all()
    slots = sum(
        max(0, min(h.gpu_slots - gpu_by_host.get(h.id, 0), h.total_slots - all_by_host.get(h.id, 0)))
        for h in hosts if not team_hosts or h.id in team_hosts
    )
    return used, max(0, slots if room is None else min(room, slots))


def gpu_max() -> int | None:
    """GPU computers a team may have at once: 0 while connected agents get CPU computers only (`external_gpu` off),
    else `team_max_gpu`, where 0 is no team rule (None here)."""
    if not settings.external_gpu:
        return 0
    return settings.team_max_gpu or None


async def gpu_status(db: AsyncSession, team_id: uuid.UUID) -> dict:
    """{"used", "max", "free"}: whether a worker of this team could get a GPU now. `max` is the team rule. With no
    team rule it is what the team has plus what it could get now, so `max - used` is the GPUs left either way."""
    used, room = await _gpu_room(db, team_id)
    most = gpu_max()
    return {"used": used, "max": used + room if most is None else most, "free": room > 0}


# -- start and stop --------------------------------------------------------------------------------


async def _stop_runs(db: AsyncSession, hub, user_id: uuid.UUID, run_ids: list[uuid.UUID], reason: str = "user") -> None:
    """Stop each run that is still live, in the order given. Best effort: one that cannot be stopped is skipped."""
    for rid in run_ids:
        status = await db.scalar(select(Run.status).where(Run.id == rid).execution_options(populate_existing=True))
        if status not in {s.value for s in LIVE} or status == Status.finishing.value:
            continue
        user = await db.get(User, user_id)
        try:
            await runs_api.stop_run_as(str(rid), user, db, hub, reason)
        except HTTPException as e:
            await db.rollback()
            log.warning("team: could not stop run %s: %s", rid, e.detail)


FILES_DIR = "/home/agent/files"  # where a computer has the owner's files (host_agent/supervisor.py)
FILES_NAMED = 20  # a note names this many files and counts the rest


def start_files(raw) -> list[str]:
    """The files a new team starts with (`POST /teams` "files"): paths in the owner's Files, once each, in the order
    given. As many as a computer starts with (`MAX_RUN_FILES`): no limit of its own. 422 in plain words."""
    if raw is None:
        return []
    if not isinstance(raw, list) or not all(isinstance(p, str) and rel_path_ok(p) for p in raw):
        raise HTTPException(422, "files must be a list of paths in your Files")
    paths = list(dict.fromkeys(raw))
    if len(paths) > runs_api.MAX_RUN_FILES:
        raise HTTPException(
            422, f"a team starts with at most {runs_api.MAX_RUN_FILES} files: add the rest after it starts"
        )
    return paths


def files_note(paths) -> str | None:
    """What a member's agent is told about the owner's files on its computer: which files and where. None when it
    has none. The words of a later upload's note (host_agent/supervisor.py `files_note`)."""
    names = [str(p) for p in paths] if isinstance(paths, list) else []
    if not names:
        return None
    shown = ", ".join(names[:FILES_NAMED]) + (f" and {len(names) - FILES_NAMED} more" if len(names) > FILES_NAMED else "")
    return f"The owner added these files: {shown}. They are in {FILES_DIR}."


async def _start_member(db: AsyncSession, hub, user_id: uuid.UUID, team_name: str, seat: TeamSeat,
                        run_id: uuid.UUID | None = None, files: list[str] | None = None) -> dict:
    create = CreateRun(
        task_text=TEAM_TASK, config={"harness": EXTERNAL, "hardware": "gpu" if seat.gpu else "cpu"},
        title=f"{team_name}: {seat.label}"[:80], files=list(files or []),
    )
    return await runs_api.start_run(
        db, hub, user_id, create, team_seat=seat, run_id=run_id
    )


async def _hosts(db: AsyncSession, team_id: uuid.UUID) -> set:
    return set((await db.execute(select(Run.host_id).where(Run.team_id == team_id, Run.host_id.is_not(None)))).scalars())


async def new_team(db: AsyncSession, user_id: uuid.UUID, *, name: str = "Team", models: list[dict] | None = None,
                   task: str | None = None, layout: dict | None = None, auto_start: bool | None = None,
                   repos: list[str] | None = None, subagents: bool = False) -> Team:
    """A team row with no computer yet. `subagents`: the owner's Subagents switch (`set_subagents`). `models` None means the default Claude models; [] means none is connected.
    `layout` (cleaned) gets auto start on unless `auto_start` is False (setup_layout). `repos` (cleaned,
    api.github.team_repos): the GitHub repositories each computer of the team gets. Commits. 429 when the start
    policy refuses (hosted: `team_starts_per_hour`)."""
    models = [dict(m) for m in (DEFAULT_MODELS if models is None else models)]
    layout = setup_layout(layout, models, auto_start)
    await ext.starts.check_team(db, user_id, datetime.now(timezone.utc))
    task = (task or "").strip() or None
    team = Team(id=uuid.uuid4(), user_id=user_id, name=(name or "").strip()[:80] or "Team", task=task,
                models=models, layout=layout, repos=list(repos or []), subagents=bool(subagents))
    db.add(team)
    await db.commit()
    return team


async def create_team(
    db: AsyncSession, hub, user_id: uuid.UUID, *, name: str = "Team", workers: int = 0,
    models: list[dict] | None = None, task: str | None = None, lead_model: str | None = None, gpu: bool = False,
    layout: dict | None = None, auto_start: bool | None = None, repos=None, subagents: bool = False, files=None,
) -> dict:
    """Make a team and start its Lead (and `workers` workers up front, no proposal: tests, `-Workers N`). Returns
    {"id", "name", "url", "watch_url", "members", "repos"}. `repos`: the GitHub repositories each computer of the team
    gets, as owner/name (api/github.py; 422 for a bad one, and for any where they are not available). `lead_model` (the launcher's choice for the Lead's agent, one of
    `models`) is kept on the Lead, so its tag shows the model. 503 (and the started ones stopped) if a computer cannot
    start, 409 if they land on two hosts. `gpu`: W1 of the workers up front asks for a GPU (G6), with the same fallback
    as Start workers. `layout` (L3): the shape the owner asked for, kept on the team for the Lead (it proposes it);
    422 when it is bigger than the owner may have. `auto_start` (default on with a layout): proposals that fit the
    layout start at once (api/team_autostart.py). `files`: paths in the owner's Files that the Lead's computer starts
    with (`start_files`): the host puts them in /home/agent/files before the Lead's agent starts, and the Lead is told
    which files and where (`files_note`: an owner line on its run, which its first tool result brings). 422, and no
    team, for a path that is not in the owner's Files."""
    _enabled()
    if not 0 <= workers <= GROUP_MAX:
        raise HTTPException(422, f"workers must be 0 to {GROUP_MAX}")
    layout = clean_layout(layout)
    repos = github.team_repos(repos)
    files = start_files(files)
    user = await db.get(User, user_id)
    most = await owner_seats(db, user, layout)
    if layout is not None and (why := too_big(layout_size(layout), most)):
        raise HTTPException(422, why)
    if 1 + workers > most:
        raise HTTPException(422, f"a team can have at most {most} computers (your limit)")
    if why := pc_full(0, 1 + workers):
        raise HTTPException(422, why)
    known = [m.get("id") for m in (DEFAULT_MODELS if models is None else models)]
    if lead_model is not None and lead_model not in known:
        raise HTTPException(422, f"lead_model must be one of the team's models: {', '.join(map(str, known)) or 'none'}")
    if files:
        found = await runs_api.own_files(db, user_id, files)
        if missing := [p for p in files if p not in found]:
            await db.rollback()
            raise HTTPException(422, f"not in your files: {', '.join(missing)}")
    team = await new_team(db, user_id, name=name, models=models, task=task, layout=layout, auto_start=auto_start,
                          repos=repos, subagents=subagents)
    tid, tname = team.id, team.name
    gpu_label = "W1" if gpu and workers > 0 else None
    if gpu_label and (await _gpu_room(db, tid))[1] <= 0:
        add_system_line(db, tid, f"{gpu_label} {GPU_NONE_FREE}")
        await db.commit()
        gpu_label = None
    started: list[dict] = []
    for label in labels(workers):
        role = "lead" if label == LEAD else "worker"
        try:
            seat = TeamSeat(tid, label, role, model=lead_model if role == "lead" else None, gpu=label == gpu_label)
            out = await _start_member(db, hub, user_id, tname, seat, files=files if role == "lead" else None)
        except HTTPException as e:
            await db.rollback()
            await _stop_runs(db, hub, user_id, [uuid.UUID(s["run_id"]) for s in started])
            raise HTTPException(503, f"could not start {label}: {_why(e)}") from None
        started.append({"label": label, "role": role, "run_id": out["id"], "status": out["status"], "model": seat.model,
                        "task": None, "gpu": seat.gpu, "job": None})
    hosts = await _hosts(db, tid)
    await db.commit()
    if len(hosts) > 1:  # the shared folder is a volume on one host
        await _stop_runs(db, hub, user_id, [uuid.UUID(s["run_id"]) for s in started])
        raise HTTPException(409, "the team's computers landed on different hosts; a team needs one host")
    if files:
        # The Lead is told as it is told of a later upload (api/hosts.py `files_in`): an owner line on its run. Its
        # agent starts once the computer runs, and the host has put the files in before that.
        lead = await db.get(Run, uuid.UUID(started[0]["run_id"]), with_for_update=True, populate_existing=True)
        await record_event(db, lead, "user_message", {"text": files_note(files), "system": True})  # commits
    url = watch_url(tid)
    return {"id": str(tid), "name": tname, "url": url, "watch_url": url, "members": started, "repos": repos}


async def list_teams(db: AsyncSession, user_id: uuid.UUID) -> list[dict]:
    """The user's teams, newest first: [{"id", "name", "created_at", "stopped_at", "watch_url", "members", "live"}]."""
    _enabled()
    teams = (
        await db.execute(select(Team).where(Team.user_id == user_id).order_by(Team.created_at.desc(), Team.id.desc()))
    ).scalars().all()
    counts: dict[uuid.UUID, tuple[int, int]] = {}
    if teams:
        live = [s.value for s in LIVE]
        rows = await db.execute(
            select(Run.team_id, func.count(), func.count().filter(Run.status.in_(live)))
            .where(Run.team_id.in_([t.id for t in teams])).group_by(Run.team_id)
        )
        counts = {tid: (n, n_live) for tid, n, n_live in rows}
    out = [
        {
            "id": str(t.id), "name": t.name, "created_at": _iso(t.created_at), "stopped_at": _iso(t.stopped_at),
            "watch_url": watch_url(t.id), "members": counts.get(t.id, (0, 0))[0],
            "live": t.stopped_at is None and counts.get(t.id, (0, 0))[1] > 0,
            "repos": github.repos_of(t),
        }
        for t in teams
    ]
    await db.commit()
    return out


async def post_owner_message(
    db: AsyncSession, team: Team, text: str, channel: str | None = None, *, voice: bool = False
) -> dict:
    """The owner writing in #team, or in a sub-Lead's channel (`channel` "#L1", L9): an owner message (a `user_message`
    event with `team: true`) on each member of that channel that chats, so it arrives in each agent's owner block. 409
    when no computer of the channel runs, 422 for a channel the team does not have."""
    text = (text or "").strip()
    if not text:
        raise HTTPException(422, "text is required")
    runs = await members(db, team.id)
    try:
        ch = parse_channel(channel) if channel is not None else None
    except ValueError as e:
        await db.rollback()
        raise HTTPException(422, str(e)) from None
    if ch is not None and find_member(runs, ch) is None:
        await db.rollback()
        raise HTTPException(422, f"this team has no {channel_name(ch)}")
    runs = [r for r in runs if ch in channels_of(r.team_label)]
    running = [r for r in runs if r.status in CHAT_STATUSES]  # one the owner controls still chats
    if team.stopped_at is not None or not running:
        await db.rollback()
        raise HTTPException(409, "no computer of this team is running")
    known = [r.team_label for r in runs]
    db.add(TeamMessage(
        team_id=team.id, sender=OWNER, to_label=None, text=text, files=[], mentions=mentions(text, known), channel=ch
    ))
    await db.commit()
    now = datetime.now(timezone.utc)
    for run in running:
        run = await db.get(Run, run.id, with_for_update=True, populate_existing=True)
        run.last_activity_at = now
        await record_event(db, run, "user_message", {"text": text, "team": True, **({"voice": True} if voice else {})})
    return {"ok": True, "to": channel_name(ch), "members": [r.team_label for r in running]}


async def stop_team(db: AsyncSession, hub, user_id: uuid.UUID, team_id: uuid.UUID, reason: str = "user") -> dict:
    """Stop the workers first, then the Lead, whose stop keeps the shared folder in its outputs. `reason` is recorded
    on each computer: "user" for the owner's Stop, "idle" for the idle stop."""
    runs = await members(db, team_id)
    order = [r.id for r in runs if r.team_role != "lead"] + [r.id for r in runs if r.team_role == "lead"]
    await db.commit()
    await _stop_runs(db, hub, user_id, order, reason)
    team = await db.get(Team, team_id, populate_existing=True)
    if team.stopped_at is None:
        team.stopped_at = datetime.now(timezone.utc)
    team.away_at = None
    team.extra_computers = 0
    await db.commit()
    # The stop saves the outputs: the Save now copies are not read again. A computer that had ended without a clean
    # stop saved nothing, so its copy stays: it may have to stand for its files (`settle_lost`).
    lost = {r.id for r in lost_members(await members(db, team_id))}
    await db.commit()
    await drop_copies(db, [r.id for r in runs if r.id not in lost])
    return {"id": str(team_id), "stopped_at": team.stopped_at.isoformat()}


# -- proposals -------------------------------------------------------------------------------------


def _new_labels(runs: list[Run], entries: list[dict], proposer: str) -> list[str]:
    """Labels for proposed entries, after the highest used in each kind, so numbering never reuses one: the main
    Lead's workers W1.., sub-Leads L1.., a sub-Lead's workers L1·W1.. and group Leads L1·G1.., a group Lead's workers
    L1·G1·W1.."""
    mine = [str(r.team_label) for r in runs if lead_of(r.team_label) == proposer]
    last = lambda labels: max((int(re.search(r"(\d+)$", u).group(1)) for u in labels), default=0)  # noqa: E731
    top_l = last([u for u in mine if lead_level(u) is not None])
    top_w = last([u for u in mine if lead_level(u) is None])
    under = "" if proposer == LEAD else f"{proposer}{SEP}"
    lead_letter = "L" if proposer == LEAD else "G"
    out = []
    for e in entries:
        if e.get("role") == "lead":
            top_l += 1
            out.append(f"{under}{lead_letter}{top_l}")
        else:
            top_w += 1
            out.append(f"{under}W{top_w}")
    return out


def _counts(runs: list[Run], proposer: str) -> tuple[int, int]:
    """(Leads the proposer has had under it, workers the proposer has had): a stopped one still counts. For the main
    Lead the Leads are the team's sub-Leads, for a sub-Lead its group Leads."""
    mine = [str(r.team_label) for r in runs if lead_of(r.team_label) == proposer]
    leads = sum(1 for u in mine if lead_level(u) is not None)
    return leads, len(mine) - leads


def _clean_workers(raw, models: list[dict], free: int, most: int, proposer: str = LEAD, runs: list[Run] = (),
                   deep: bool = False) -> list[dict]:
    """`deep`: the team has the experimental third level, so a sub-Lead may propose group Leads."""
    level = lead_level(proposer) or 0
    below = LEAD_NAMES[min(level + 1, 2)]  # what a Lead proposed here is called
    if free <= 0:
        raise HTTPException(
            409, f"the team has no free seat: a team has at most {most} computers, and a stopped one still counts"
        )
    if not isinstance(raw, list) or not all(isinstance(w, dict) for w in raw):
        raise HTTPException(422, "workers must be a list of {task, model}")
    if not 1 <= len(raw) <= free:
        raise HTTPException(
            422, f"propose 1 to {free} workers: the team has {_plural(free, 'free seat')} (at most {most} computers)"
        )
    ids = [m.get("id") for m in models]
    out = []
    for w in raw:
        task = w.get("task")
        if not isinstance(task, str) or not task.strip():
            raise HTTPException(422, "each worker needs a task: the full brief for that worker")
        task = task.strip()
        if len(task) > PROPOSAL_TASK_MAX:
            raise HTTPException(422, f"a worker's task is at most {PROPOSAL_TASK_MAX} characters")
        model = w.get("model")
        if model is not None and not (isinstance(model, str) and len(model.strip()) <= 80):
            raise HTTPException(422, "model must be a model id")
        model = (model or "").strip() or None
        # No model: the owner's launcher runs the Lead's own tool and default model. A team made over MCP lists no
        # models, so any id goes: the launcher runs it only when the owner's computer has it, else says why it cannot.
        if model is not None and ids and model not in ids:
            have = ", ".join(i for i in ids if i) or "none"
            raise HTTPException(422, f"model {model!r} is not connected on the owner's computer: use one of {have}, or leave model out")
        gpu = w.get("gpu", False)
        if not isinstance(gpu, bool):
            raise HTTPException(422, "gpu must be true or false")
        role = w.get("role", "worker")
        if role not in ("worker", "lead"):
            raise HTTPException(422, "role must be worker or lead (a sub-Lead)")
        if role == "lead" and level == 1 and not deep:
            raise HTTPException(422, "a sub-Lead proposes workers only: only the main Lead proposes sub-Leads")
        if role == "lead" and level >= 2:
            raise HTTPException(422, "a group Lead proposes workers only: a team has no Leads below a group Lead")
        if role == "lead" and gpu:
            raise HTTPException(422, f"a GPU is for a worker, not a {below}")
        entry = {"task": task, "model": model, "model_name": model_name(models, model), "gpu": gpu,
                 "job": clean_job(w.get("job"))}
        if role == "lead":
            entry["role"] = "lead"
        out.append(entry)
    subs, mine = _counts(list(runs), proposer)
    new_subs = sum(1 for e in out if e.get("role") == "lead")
    if subs + new_subs > GROUP_MAX:
        who = "a team has" if proposer == LEAD else f"{proposer} can have"
        raise HTTPException(422, f"{who} at most {GROUP_MAX} {below}s: it has {subs}")
    own_max = LEAD_WORKERS_MAX if proposer == LEAD else GROUP_MAX
    if mine + len(out) - new_subs > own_max:
        who = "the Lead" if proposer == LEAD else proposer
        raise HTTPException(422, f"{who} can have at most {own_max} workers of its own: it has {mine}")
    return out


def _what(entries: list[dict], proposer: str = LEAD) -> str:
    """"2 sub-Leads and 1 worker", "3 workers"; from a sub-Lead "2 group Leads and 1 worker"."""
    subs = sum(1 for e in entries if e.get("role") == "lead")
    workers = len(entries) - subs
    below = LEAD_NAMES[min((lead_level(proposer) or 0) + 1, 2)]
    parts = ([_plural(subs, below)] if subs else []) + ([_plural(workers, "worker")] if workers else [])
    return " and ".join(parts)


async def propose_workers(db: AsyncSession, team_id: uuid.UUID, workers, note=None, proposer: str = LEAD,
                          hub=None) -> dict:
    """A Lead's proposal (v2 D14, L4, L5): validated against the free seats, the tree's limits and the team's models,
    replacing the same Lead's pending one. `proposer`: "Lead" (workers and sub-Leads), a sub-Lead's label (workers
    for its own group and, in a team with the experimental third level, group Leads) or a group Lead's label (workers
    for its own group). Starts nothing (A5) unless the owner's set-up has auto start on and `hub` is given: then a
    proposal that fits starts at once and "started" lists the labels (api/team_autostart.py). Returns
    {"proposal_id", "watch_url", "message"[, "started"]}. HTTPException (422/409) when refused."""
    team = await db.get(Team, team_id, populate_existing=True)
    if team is None or team.stopped_at is not None:
        await db.rollback()
        raise HTTPException(409, "the team has stopped")
    runs = await members(db, team_id)
    most = await seats_max(db, team)
    free = most - len(runs)
    said = (await own_room(db, team, runs, most))["why"].get("text")  # the start policy's own sentence, if it has one
    try:
        cleaned = _clean_workers(workers, list(team.models or []), free, most, proposer, runs,
                                 deep=is_deep(team.layout) and deep_allowed())
        if note is not None and not isinstance(note, str):
            raise HTTPException(422, "note must be text")
        if why := pc_full(sum(1 for r in runs if r.status in {s.value for s in LIVE}), len(cleaned)):
            raise HTTPException(409, why)
    except HTTPException as e:
        await db.rollback()
        if said and (free <= 0 or (isinstance(workers, list) and len(workers) > free)):  # no seat: the owner must know why
            raise HTTPException(e.status_code, f"{e.detail}. Tell the owner: {said}") from None
        raise
    note = (note or "").strip()[:NOTE_MAX]
    now = datetime.now(timezone.utc)
    names = _new_labels(runs, cleaned, proposer)
    lead = next((r for r in runs if r.team_role == "lead"), None)
    launcher = lead is not None and lead.team_agent_state in ("started", "reconnecting")
    await db.execute(
        update(TeamProposal)
        .where(TeamProposal.team_id == team_id, TeamProposal.status == "pending", TeamProposal.proposer == proposer)
        .values(status="replaced", decided_at=now)
    )
    away = team.away_at is not None
    pid = uuid.uuid4()
    db.add(TeamProposal(
        id=pid, team_id=team_id, status="pending", note=note, proposer=proposer,
        workers=[{"label": label, **w} for label, w in zip(names, cleaned)],
    ))
    add_system_line(db, team_id, f"{proposer} proposes {_what(cleaned, proposer)}")
    await db.commit()
    message = (
        f"Proposed {_what(cleaned, proposer)} ({', '.join(names)}). Now wait for the owner: they see the "
        "proposal on the team page and start the workers by pressing Start workers. You get a message when they "
        "start; each worker's task is pinned then. To change the proposal, call propose_workers again: it replaces "
        "this one. Carry on with your own part meanwhile."
    )
    if away:
        message = (
            f"Proposed {_what(cleaned, proposer)} ({', '.join(names)}). The owner is away, so do not wait for them to "
            "press Start workers: do the work yourself, one part after the other. If they start the workers later, you "
            "get a message, and you hand over the parts that are not done yet."
        )
    if not launcher:
        message += (
            " Workers' agents run on the owner's computer through the ScrutifAI launcher. If it is not running, tell "
            f"the owner to run: npx scrutifai team --attach {team_id}"
        )
    out = {"proposal_id": str(pid), "watch_url": watch_url(team_id), "message": message}
    if hub is not None:
        from api import team_autostart  # imports this module

        auto = await team_autostart.after_proposal(db, hub, team_id, pid)
        if auto is not None:
            launch = message[message.index(" Workers' agents run"):] if not launcher else ""
            out.update(auto)
            out["message"] = auto["message"] + launch
    return out


# -- adding computers to a running team (docs/superpowers/specs/2026-12-31-add-computers-design.md) ---

ADD_LINE = "You added {what}. The Lead gives {them} a task, and {they} by {themselves}."
ADD_LEAD = (
    "I pressed Add computers on the team page: I want {what} in this team now, also past any layout I chose before.{why} "
    "Look at the work that is left, choose {parts} that can run beside the rest, and call propose_workers with exactly "
    "{n}, each with its full task. {They} at once: nobody has to press anything. Then put the new tasks into the plan "
    "and the board, and tell me in one line what each new computer does. If no work can be split off, say so with "
    "send_message and propose nothing."
)
ADD_NOTE_MAX = 500


def add_room(runs: list[Run], most: int) -> dict:
    """How many more computers the team may get now: {"most", "why"}. `why` names what limits it: {"code": "pc", "max":
    the computers this PC runs at once}, {"code": "team", "max": the team's seats} or {"code": "lead", "max": the main
    Lead's workers and sub-Leads}. A stopped computer keeps its seat, as for a proposal."""
    subs, own = _counts(runs, LEAD)
    limits = [("team", most, most - len(runs)),
              ("lead", LEAD_WORKERS_MAX + GROUP_MAX, LEAD_WORKERS_MAX - own + GROUP_MAX - subs)]
    if (pc := pc_computers()) is not None:
        limits.insert(0, ("pc", pc, pc - sum(1 for r in runs if r.status in {s.value for s in LIVE})))
    code, cap, left = min(limits, key=lambda x: x[2])
    return {"most": max(left, 0), "why": {"code": code, "max": cap}}


async def own_room(db: AsyncSession, team: Team, runs: list[Run], most: int | None = None) -> dict:
    """`add_room` for this team (`most`: its seats, when the caller has them), then the start policy's own say
    (core.extensions `team_add_room`): the hosted edition lowers the number to what the owner's plan allows now and
    puts its own sentence in `why["text"]`. The open edition has no such say."""
    room = add_room(runs, await seats_max(db, team) if most is None else most)
    return await team_add_room(db, await db.get(User, team.user_id), room)


def _why(e: HTTPException) -> str:
    """A refusal's words: the `message` of a refusal with fields (a start policy's, api/routes/runs.py), else the text."""
    d = e.detail
    return str(d.get("message") or d) if isinstance(d, dict) else str(d)


def _add_refused(room: dict) -> str:
    code, cap = room["why"]["code"], room["why"]["max"]
    if said := room["why"].get("text"):  # the start policy's own sentence
        return (f"At most {room['most']} more can join now. " if room["most"] else "No more can join now. ") + said
    text = {
        "pc": f"this PC can run at most {_plural(cap, 'computer')} at once",
        "team": f"a team can have at most {_plural(cap, 'computer')}, and a stopped one still counts",
        "lead": f"the Lead can have at most {LEAD_WORKERS_MAX} workers and {GROUP_MAX} sub-Leads",
    }[code]
    return text + (f": at most {room['most']} more can join now" if room["most"] else ": no more can join now")


async def add_computers(db: AsyncSession, team: Team, count: int, note: str | None = None) -> dict:
    """The owner's Add computers while the team works: `count` more computers. The Lead is told to propose exactly that
    many, and its next proposal of at most `count` starts with no press, whatever the set-up says
    (api/team_autostart.py `auto_one`). Pressing it again sets a new number, it does not add up. Only for the
    signed-in owner: its route never takes a token, or an agent could give itself computers. 409 when the team or its
    Lead has stopped, or when there is no room (`add_room`). Returns {"asked"}."""
    note = " ".join((note or "").split())[:ADD_NOTE_MAX]
    async with team_lock(db, team.id):
        team = await db.get(Team, team.id, with_for_update=True, populate_existing=True)
        runs = await members(db, team.id)
        lead = find_member(runs, LEAD)
        if team.stopped_at is not None or lead is None or lead.status not in CHAT_STATUSES:
            await db.rollback()
            raise HTTPException(409, "the team's Lead is not running")
        room = await own_room(db, team, runs)
        if count > room["most"]:
            await db.rollback()
            raise HTTPException(409, _add_refused(room))
        team.extra_computers = count
        one = count == 1
        what = f"{count} more {'computer' if one else 'computers'}"
        line = ADD_LINE.format(what=what, them="it" if one else "each", they="it starts" if one else "they start",
                               themselves="itself" if one else "themselves")
        if note:
            line += f" What for: {note}"
        text = ADD_LEAD.format(
            what=what, why=f" What for: {note}{'' if note[-1] in '.!?' else '.'}" if note else "",
            parts="one part" if one else f"{count} parts", n=_plural(count, "worker"),
            They="It starts" if one else "They start")
        add_system_line(db, team.id, line)
        lead_id = lead.id
        await db.commit()
        run = await db.get(Run, lead_id, with_for_update=True, populate_existing=True)
        run.last_activity_at = datetime.now(timezone.utc)
        await record_event(db, run, "user_message", {"text": text, "line": line, "system": True})  # commits
    return {"asked": count}


async def _abandon(db: AsyncSession, hub, user_id: uuid.UUID, proposal_id: uuid.UUID, run_ids: list[uuid.UUID]) -> None:
    """A failed Start workers: stop what started, take those computers out of the team (they hold no seat) and put
    the proposal back to pending, so the owner can press it again."""
    await db.rollback()
    await _stop_runs(db, hub, user_id, run_ids)
    await db.execute(update(Run).where(Run.id.in_(run_ids)).values(team_id=None))
    await db.execute(
        update(TeamProposal).where(TeamProposal.id == proposal_id).values(status="pending", decided_at=None)
    )
    await db.commit()


LOCK_WAIT_S = 30
LOCK_POLL_S = 0.05
# Lock waiters polling at once in this process: each holds a pooled connection while it polls, and the pool has 5 + 10.
LOCK_WAITERS = 4
_waiters: "weakref.WeakKeyDictionary[asyncio.AbstractEventLoop, asyncio.Semaphore]" = weakref.WeakKeyDictionary()


def lock_key(team_id) -> int:
    """The team's Postgres advisory lock key: the first 8 bytes of its id as a signed bigint."""
    return int.from_bytes(uuid.UUID(str(team_id)).bytes[:8], "big", signed=True)


def _waiter_slots() -> asyncio.Semaphore:
    """This event loop's semaphore (a Semaphore belongs to one loop; tests run a loop per test)."""
    loop = asyncio.get_running_loop()
    if loop not in _waiters:
        _waiters[loop] = asyncio.Semaphore(LOCK_WAITERS)
    return _waiters[loop]


async def _drop(conn) -> None:
    """Close a lock connection whose lock state is unknown: invalidated, so it is closed and never pooled; Postgres
    frees a session's advisory locks when the session ends."""
    try:
        await conn.invalidate()
    finally:
        await conn.close()


async def _release(conn, key: int) -> None:
    try:
        await conn.scalar(sql_text("select pg_advisory_unlock(:k)"), {"k": key})
        await conn.commit()
    except BaseException:  # never hand a pooled connection back still holding the lock
        await _drop(conn)
        raise
    await conn.close()


async def _acquire(db: AsyncSession, key: int, wait_s: float):
    """A connection holding the team's advisory lock. At most LOCK_WAITERS poll at once in this process. 503 after
    `wait_s`. A cancel or error after the connection opens drops it (`_drop`), so no lock is left behind."""
    deadline = time.monotonic() + wait_s
    slots = _waiter_slots()
    try:
        async with asyncio.timeout(max(deadline - time.monotonic(), 0.001)):  # Semaphore.acquire is cancel-safe
            await slots.acquire()
    except TimeoutError:
        raise HTTPException(503, "the team is busy starting computers: try again in a moment") from None
    try:
        conn = await db.bind.connect()
        try:
            while True:
                got = await conn.scalar(sql_text("select pg_try_advisory_lock(:k)"), {"k": key})
                await conn.commit()
                if got:
                    return conn
                if time.monotonic() >= deadline:
                    break
                await asyncio.sleep(LOCK_POLL_S)
        except BaseException:  # a cancel may land after Postgres granted the lock: drop the session with it
            await asyncio.shield(_drop(conn))
            raise
        await conn.close()  # timed out, nothing held
        raise HTTPException(503, "the team is busy starting computers: try again in a moment")
    finally:
        slots.release()


@asynccontextmanager
async def team_lock(db: AsyncSession, team_id, wait_s: float = LOCK_WAIT_S):
    """One start at a time per team (review M2, M3): a session-level Postgres advisory lock, held on a connection of its
    own for the whole fit + accept + start, so two proposals at once never both take the last GPU or seat or the same
    labels, across API processes too. Polls pg_try_advisory_lock, so waiting can be given up: 503 after `wait_s`. The
    unlock is shielded from a cancel, and a connection whose lock state is unknown is invalidated, never pooled (N1)."""
    key = lock_key(team_id)
    conn = await _acquire(db, key, wait_s)
    try:
        yield
    finally:
        await asyncio.shield(_release(conn, key))


async def accept_proposal(
    db: AsyncSession, hub, user_id: uuid.UUID, team_id: uuid.UUID, proposal_id, gpu: dict[str, bool] | None = None,
    auto: bool = False, locked: bool = False,
) -> dict:
    """Start workers under the team's lock (`team_lock`; `locked`: the caller holds it). See `_accept_proposal`."""
    if locked:
        return await _accept_proposal(db, hub, user_id, team_id, proposal_id, gpu, auto)
    async with team_lock(db, team_id):
        return await _accept_proposal(db, hub, user_id, team_id, proposal_id, gpu, auto)


async def _accept_proposal(
    db: AsyncSession, hub, user_id: uuid.UUID, team_id: uuid.UUID, proposal_id, gpu: dict[str, bool] | None = None,
    auto: bool = False,
) -> dict:
    """The owner pressed Start workers (v2 D15, L4, L5): one computer per proposed entry (a sub-Lead or a worker),
    labels after the highest used, each one's model and task on its run, a pin each in the proposer's channel, and a
    note to the proposer in its owner block. Pressing it again starts nothing and returns the same members. 404
    unknown, 409 replaced, stopped, out of seats (checked again: another Lead's proposal may have taken them) or two
    hosts, 503 (and the started ones stopped) when a computer cannot start. Only for the signed-in owner: its route
    never takes a token, since every agent of the team holds the owner's token. `gpu`: the owner's GPU switches by
    label, over the Lead's choice. A worker that wants a GPU when none is free starts without one (G4). `auto`: started
    by the owner's set-up (api/team_autostart.py): each entry is marked "auto" and the proposer gets no note here,
    since its propose_workers result says what started. A start of the main Lead's proposal, however it came, uses up
    what the owner added with Add computers (`add_computers`)."""
    try:
        pid = uuid.UUID(str(proposal_id))
    except ValueError:
        raise HTTPException(404, "no such proposal") from None
    p = (
        await db.execute(
            select(TeamProposal).where(TeamProposal.id == pid, TeamProposal.team_id == team_id)
            .with_for_update().execution_options(populate_existing=True)
        )
    ).scalar_one_or_none()
    if p is None:
        await db.rollback()
        raise HTTPException(404, "no such proposal")
    team = await db.get(Team, team_id, populate_existing=True)
    models = list(team.models or [])
    if p.status == "accepted":
        ids = [uuid.UUID(w["run_id"]) for w in p.workers or [] if w.get("run_id")]
        runs = (await db.execute(select(Run).where(Run.id.in_(ids)).execution_options(populate_existing=True))).scalars().all()
        out = [member_dict(r, models) for r in sorted(runs, key=lambda r: _order(r.team_label))]
        await db.commit()
        return {"members": out}
    if p.status != "pending":
        await db.rollback()
        raise HTTPException(409, "this proposal was replaced by a newer one")
    if team.stopped_at is not None:
        await db.rollback()
        raise HTTPException(409, "the team has stopped")
    proposer = p.proposer or LEAD
    runs = await members(db, team_id)
    wanted = [{**dict(w), "role": dict(w).get("role", "worker")} for w in p.workers or []]
    most = await seats_max(db, team)
    if len(runs) + len(wanted) > most:
        free = max(most - len(runs), 0)
        await db.rollback()
        raise HTTPException(409, f"not enough free seats: the team has {_plural(free, 'free seat')} of {most}")
    if proposer != LEAD and find_member(runs, proposer) is None:
        await db.rollback()
        raise HTTPException(409, f"{proposer} is not in this team")
    if why := pc_full(sum(1 for r in runs if r.status in {s.value for s in LIVE}), len(wanted)):
        await db.rollback()
        raise HTTPException(409, why)
    names = _new_labels(runs, wanted, proposer)
    tname = team.name
    _, room = await _gpu_room(db, team_id)
    gives, no_gpu = [], []
    for w, label in zip(wanted, names):
        want = w["role"] == "worker" and (gpu or {}).get(w.get("label") or label, bool(w.get("gpu")))
        gives.append(want and room > 0)
        if want and room > 0:
            room -= 1
        elif want:
            no_gpu.append(label)
    p.status, p.decided_at = "accepted", datetime.now(timezone.utc)  # claimed: a second press now starts nothing
    await db.commit()
    ids = [uuid.uuid4() for _ in wanted]
    started: list[dict] = []
    for i, (w, label) in enumerate(zip(wanted, names)):
        role = SUBLEAD if w["role"] == "lead" else "worker"
        seat = TeamSeat(team_id, label, role, model=w["model"], task=w["task"], gpu=gives[i], job=w.get("job"))
        try:
            out = await _start_member(db, hub, user_id, tname, seat, run_id=ids[i])
        except HTTPException as e:
            await _abandon(db, hub, user_id, pid, ids[: i + 1])
            raise HTTPException(503, f"could not start {label}: {_why(e)}") from None
        started.append({"label": label, "role": role, "run_id": out["id"], "status": out["status"],
                        "model": w["model"], "task": w["task"], "model_name": w.get("model_name"), "gpu": gives[i],
                        "job": w.get("job")})
    hosts = await _hosts(db, team_id)
    await db.commit()
    if len(hosts) > 1:  # the shared folder is a volume on one host
        await _abandon(db, hub, user_id, pid, ids)
        raise HTTPException(409, "the workers' computers landed on a different host from the Lead's; a team needs one host")
    p = await db.get(TeamProposal, pid, populate_existing=True)
    p.workers = [
        {**w, "label": label, "run_id": str(rid), **({"auto": True} if auto else {})} for w, label, rid in zip(wanted, names, ids)
    ]
    if proposer == LEAD:
        team = await db.get(Team, team_id, with_for_update=True, populate_existing=True)
        team.extra_computers = max(team.extra_computers - len(names), 0)
    channel = None if proposer == LEAD else proposer
    for w, label in zip(wanted, names):
        kind = f", {lead_name(label)}" if w["role"] == "lead" else ""
        db.add(TeamPin(team_id=team_id, channel=channel, text=f"{label} ({w.get('model_name') or w['model'] or 'default model'}{kind}): {w['task']}"))
    for label in no_gpu:
        add_system_line(db, team_id, f"{label} {GPU_NONE_FREE}")
    boss = None if auto else find_member(await members(db, team_id), proposer)
    if boss is not None and boss.status in {s.value for s in LIVE}:
        verb = "is" if len(names) == 1 else "are"
        text = (f"The owner pressed Start workers: {', '.join(names)} {verb} starting. Each one's task is pinned "
                f"(team_pins{'' if channel is None else f' in #{channel}'}). Combine their results when they report.")
        if any(w["role"] == "lead" for w in wanted):
            first = next(label for w, label in zip(wanted, names) if w["role"] == "lead")
            text += f" Each {lead_name(first)} proposes its own workers; the owner starts them."
        text += "".join(f" {label} {GPU_NONE_FREE}" for label in no_gpu)
        boss = await db.get(Run, boss.id, with_for_update=True, populate_existing=True)
        boss.last_activity_at = datetime.now(timezone.utc)
        await record_event(db, boss, "user_message", {"text": text, "system": True})  # commits
    else:
        await db.commit()
    return {"members": started}


async def set_agent_state(db: AsyncSession, team: Team, label, state, detail=None, activity=None,
                          model: dict | None = None, helpers: list[dict] | None = None) -> dict:
    """The launcher's report on a member's agent: started, failed with a detail (a system line in #team), or
    reconnecting (its connection dropped: the launcher starts it again when the network is back).
    `activity: "thinking"` (with `started`) says the agent's log moved: the page shows Thinking, not Idle.
    `model` ({"id", "name", "harness"}, with `started`): the model the agent really runs with. On a worker's or
    sub-Lead's first start only, it becomes the member's model, so its tag shows it. The Lead's tag never changes here,
    and the team's models never do (any holder of the owner's token can post a report).
    `helpers` ([{"n", "text"}], with `started`): the agent's running subagents, for the squares on its card
    (api/agent_helpers.py). None says nothing about them; an empty list says none runs."""
    if activity is not None and activity not in AGENT_ACTIVITIES:
        raise HTTPException(422, f"activity must be one of {', '.join(AGENT_ACTIVITIES)}")
    if state not in AGENT_STATES:
        raise HTTPException(422, f"state must be one of {', '.join(AGENT_STATES)}")
    if detail is not None and not isinstance(detail, str):
        raise HTTPException(422, "detail must be text")
    detail = (detail or "").strip()[:DETAIL_MAX] or None
    run = next(
        (r for r in await members(db, team.id) if isinstance(label, str) and r.team_label.lower() == label.strip().lower()),
        None,
    )
    if run is None:
        await db.rollback()
        raise HTTPException(404, f"no member {label!r} in this team")
    if state != "started":
        agent_helpers.note(run.id, [])  # an agent that does not run, runs no subagents
    elif helpers is not None:
        agent_helpers.note(run.id, helpers)
    if activity == "thinking" and state == "started":
        agent_activity.note_thinking(run.id)
        if run.team_agent_state == "started" and run.team_agent_detail == detail:
            await db.rollback()  # a heartbeat: nothing to write
            return {"ok": True}
    first_start = run.team_agent_state in (None, "failed")  # never started yet: a failed first try counts as none
    run.team_agent_state, run.team_agent_detail = state, detail
    if model and state == "started" and first_start and run.team_role != "lead":
        run.team_model = model["id"]  # the team's models stay as they are: they are what a proposal may name
    if state == "failed":
        add_system_line(db, team.id, f"{run.team_label}'s agent could not start: {detail or 'no reason given'}")
    await db.commit()
    return {"ok": True}


async def set_job(db: AsyncSession, team: Team, label, job) -> dict:
    """The owner names a member, the Lead included: its job title (`clean_job`), or none for null or empty text. The
    label stays as it is. One system line in #team says so, and the member itself is told in its owner block when its
    computer runs, since a system line reaches no agent. The others read it in team_status. Setting the job it has
    already writes nothing. Returns the member (`member_dict`). 409 for a stopped team, 404 for a label the team
    does not have, 422 for a job that breaks the rules. Only for the signed-in owner: its route never takes a token."""
    if team.stopped_at is not None:
        await db.rollback()
        raise HTTPException(409, "the team has stopped")
    try:
        job = clean_job(job)
    except HTTPException:
        await db.rollback()
        raise
    run = find_member(await members(db, team.id), label)
    if run is None:
        await db.rollback()
        raise HTTPException(404, f"no member {label!r} in this team")
    changed = run.team_job != job
    run.team_job = job
    name, rid, chats = run.team_label, run.id, run.status in CHAT_STATUSES
    out = member_dict(run, list(team.models or []))
    if not changed:
        await db.rollback()
        return out
    add_system_line(db, team.id, f"{name} is now: {job}" if job else f"{name} has no job title now")
    await db.commit()
    if chats:
        note = (f"The owner set your job title in this team: {job}." if job
                else "The owner took your job title away: you have no job title now.")
        run = await db.get(Run, rid, with_for_update=True, populate_existing=True)
        run.last_activity_at = datetime.now(timezone.utc)
        await record_event(db, run, "user_message", {"text": note, "system": True})  # commits
    return out


# -- the feed --------------------------------------------------------------------------------------


async def feed(db: AsyncSession, team: Team) -> dict:
    """What the team page shows: the members (status, busy or waiting, model, task, agent, how many files each one
    saved, whether it is still saving and whether it has a screen recording), the
    pins, the latest proposal, the seats and every message in time order: the team's task first, team messages
    (system lines included), the owner's messages to a member, a member's messages to the owner. Each message has
    `system`: true for a system line and for the Lead's Start workers note."""
    runs = await members(db, team.id)
    models = list(team.models or [])
    label_of = {r.id: r.team_label for r in runs}
    live = {s.value for s in LIVE}
    # Counts only: a computer's files are listed by GET /teams/{id}/outputs when the owner opens them (ws-g). A
    # stopped computer counts its outputs, a live one in a live team its Save now copy, one still saving nothing yet.
    counts: dict[uuid.UUID, dict] = {}
    by_kind: dict[str, list[uuid.UUID]] = {}
    for r in runs:
        if r.status not in live or team.stopped_at is None:
            by_kind.setdefault(files_kind(team, r), []).append(r.id)
    for kind, ids in by_kind.items():
        for rid, path, size in await db.execute(
            select(RunFile.run_id, RunFile.path, RunFile.size_bytes).where(RunFile.run_id.in_(ids), RunFile.kind == kind)
        ):
            if not hidden_file(path):
                c = counts.setdefault(rid, {"count": 0, "bytes": 0})
                c["count"] += 1
                c["bytes"] += size or 0
    copies = await copy_states(db, runs)
    lost = await lost_states(db, runs)  # the members that ended without a clean stop, and what became of their files
    # The screen recording a computer uploaded when it stopped: the page offers a player for it (team_results.recording).
    recordings: dict[uuid.UUID, int] = {}
    if runs:
        for rid, size in await db.execute(
            select(RunFile.run_id, RunFile.size_bytes).where(RunFile.run_id.in_(list(label_of)), RunFile.kind == "video")
        ):
            recordings[rid] = size or 0
    pins = (
        await db.execute(
            select(TeamPin).where(TeamPin.team_id == team.id, TeamPin.removed_at.is_(None)).order_by(TeamPin.id)
        )
    ).scalars().all()
    items: list[tuple[datetime, str, dict]] = []
    for m in (
        await db.execute(
            select(TeamMessage).where(TeamMessage.team_id == team.id).order_by(TeamMessage.id.desc()).limit(FEED_MAX)
        )
    ).scalars():
        items.append(
            (m.created_at, f"t{m.id:012d}", {
                "id": f"t{m.id}", "ts": _iso(m.created_at), "from": m.sender, "to": m.to_label or channel_name(m.channel),
                "text": m.text, "files": list(m.files or []), "mentions": list(m.mentions or []), "question": False,
                "system": m.sender == SYSTEM,
            })
        )
    if runs:
        for ev in (
            await db.execute(
                select(RunEvent)
                .where(RunEvent.run_id.in_(list(label_of)), RunEvent.kind.in_(["user_message", "text"]))
                .order_by(RunEvent.id.desc())
                .limit(FEED_MAX * 2)
            )
        ).scalars():
            p = ev.payload or {}
            label = label_of[ev.run_id]
            if ev.kind == "user_message":
                if p.get("team"):
                    continue  # the owner's #team post: shown once, from team_messages
                frm, to = OWNER, label
            elif p.get("source") == "claude_code":
                frm, to = label, OWNER
            else:
                continue
            items.append(
                (ev.ts, f"e{ev.id:012d}", {
                    "id": f"e{ev.id}", "ts": _iso(ev.ts), "from": frm, "to": to,
                    "text": str(p.get("line") or p.get("text", "")),
                    "files": [], "mentions": [], "question": bool(p.get("question")), "system": bool(p.get("system")),
                })
            )
    items.sort(key=lambda i: (i[0], i[1]))
    messages = [i[2] for i in items[-FEED_MAX:]]
    if team.task:  # a system line, so it does not read as if the owner typed it in #team
        messages.insert(0, {
            "id": "task", "ts": _iso(team.created_at), "from": SYSTEM, "to": CHANNEL, "text": f"Task: {team.task}",
            "files": [], "mentions": [], "question": False, "system": True,
        })
    from api import team_autostart  # imports this module

    seats = await seats_max(db, team)
    proposals = []
    for p in await latest_proposals(db, team.id):
        d = proposal_dict(p)
        if p.status == "pending" and team.stopped_at is None and team_autostart.is_on(team.layout):
            fit = team_autostart.check(
                team.layout, team_autostart.member_rows(runs), team_autostart.entries_of(p), p.proposer or LEAD, seats, models
            )
            d["fit"] = {"ok": fit.ok, "why": fit.why}  # why auto start left it for the owner
        proposals.append(d)
    main = next((p for p in proposals if p["proposer"] == LEAD), None)
    passwords = await runs_api.password_steps(db, runs)
    logins = await runs_api.login_windows(db, runs)
    unread = await unread_since(db, [r.id for r in runs if r.status in live])
    return {
        "id": str(team.id),
        "name": team.name,
        "created_at": _iso(team.created_at),
        "stopped_at": _iso(team.stopped_at),
        "task": team.task,
        "watch_url": watch_url(team.id),
        # Its GitHub repositories, ["owner/name"]: each computer has them in /home/agent/repos/<name> (api/github.py).
        "repos": github.repos_of(team),
        "models": models,
        "proposal": main,  # the main Lead's latest (a flat team's only one)
        "proposals": proposals,  # each Lead's latest: the main Lead's, then each sub-Lead's (L5)
        "login_window": settings.login_window,  # whether the page has "Log in to a website"
        "layout": team_autostart.shape(team.layout),
        "layout_text": layout_text(team.layout) or None,
        # Open edition only: how big a team may be on this PC, for the Set-up panel (`limits`). Absent when hosted.
        **({"limits": lim} if (lim := await limits(db, await db.get(User, team.user_id))) is not None else {}),
        "setup": team_autostart.setup(team.layout),  # {"auto_start", "models"} (2026-12-21-team-autostart-design.md)
        "seats": {"used": len(runs), "max": seats},
        # Add computers: {"most": how many more can join now, "why": what limits it, "asked": added and not started}.
        "add": {**await own_room(db, team, runs, seats), "asked": team.extra_computers} if team.stopped_at is None else None,
        "gpu": await gpu_status(db, team.id),
        # {"minutes", "left"} once nothing happened for idle_warn_minutes: the page asks "Are you still there?". Else None.
        "idle": idle_out(runs) if team.stopped_at is None else None,
        # When the owner pressed Stepping away, until they press I'm back (`set_away`). Else None.
        "away_at": _iso(team.away_at) if team.stopped_at is None else None,
        # The owner's Subagents switch (`set_subagents`): the launcher starts Claude Code members with it.
        "subagents": bool(team.subagents),
        "members": [
            {
                "label": r.team_label, "role": r.team_role, "run_id": str(r.id), "status": r.status,
                "activity": agent_activity.state(r.id) if r.status in live else "quiet",
                # Its agent's running subagents, [{"n", "text"}]: the green squares on its card.
                "helpers": agent_helpers.current(r.id) if r.status in live else [],
                "files": counts.get(r.id, {"count": 0, "bytes": 0}),
                # Stopped, but this computer is still saving its files: the page says so until they are in. So does
                # a computer that ended without a clean stop while its host saves its files from its kept folder.
                "saving": team.stopped_at is not None and (r.status in live or lost.get(r.id, {}).get("state") == "saving"),
                # It ended without a clean stop (the PC or Docker was closed, its host restarted): {"state": "saving"
                # | "kept" | "copy" | "none", "ts"} says what is saved of it (`lost_states`). None for any other end.
                "lost": {"state": lost[r.id]["state"], "ts": lost[r.id]["ts"]} if r.id in lost else None,
                "model": r.team_model, "model_name": model_name(models, r.team_model), "task": r.team_task,
                "job": r.team_job,  # its job title ("QA tester"), or None
                # The owner's files on its computer, as its agent is told of them (`files_note`), or None. The launcher
                # puts it in the agent's first prompt.
                "files_note": files_note(r.input_files),
                # A password pause: "pausing", "ready" (the recording has stopped, the owner may type), or None.
                "password": passwords.get(r.id),
                # The private login window: {"state": "ready" | "shared", "site"}, or None.
                "login": logins.get(r.id),
                "agent": {"state": r.team_agent_state or "none", "detail": r.team_agent_detail},
                "unread_since": _iso(unread.get(r.id)),  # its oldest message its agent has not had, or None
                "gpu": is_gpu(r.config), "group": group_of(r.team_label),
                # Its latest Save files now: {"state": "saving" | "saved" | "failed", "ts", ...}, or None.
                "copy": copies.get(r.id),
                # Its screen recording, once it has stopped: {"bytes"}, or None (never started, or the video is gone).
                "recording": {"bytes": recordings[r.id]} if r.id in recordings and r.status not in live else None,
            }
            for r in runs
        ],
        "pins": [{"id": p.id, "text": p.text, "ts": _iso(p.created_at), "channel": channel_name(p.channel)} for p in pins],
        "messages": messages,
    }


# -- files (v2 D19) ----------------------------------------------------------------------------------


async def _shell(hub, host_name: str, run_id, command: str) -> dict:
    """One shell command on a member's computer through the host agent's exec. Not an agent's call, so no `tool`
    event and the idle timer is left alone. Retries when the computer is busy with two commands already."""
    for attempt in range(EXEC_RETRIES):
        msg = RunExec(req_id=uuid.uuid4().hex, run_id=str(run_id), kind="shell", command=command, timeout_s=EXEC_S)
        try:
            reply = await hub.command(host_name, msg, timeout=EXEC_S + 3)
        except HostError as e:
            raise HTTPException(502, f"the computer did not answer: {e}") from None
        if reply.ok:
            return reply.data or {}
        if "already running" in (reply.error or "") and attempt < EXEC_RETRIES - 1:
            await asyncio.sleep(0.5)
            continue
        raise HTTPException(502, reply.error or "the computer refused the call")
    raise HTTPException(502, "the computer is busy")


def _from_epoch(value: str) -> str | None:
    try:
        return datetime.fromtimestamp(float(value), tz=timezone.utc).isoformat()
    except (ValueError, OverflowError, OSError):
        return None


def parse_listing(output: str) -> tuple[list[dict], bool]:
    """`find -printf '%y\\t%s\\t%T@\\t%p\\n'` lines as the Files panel's entries, sorted by path, and whether the list
    was cut short."""
    truncated = len(output) >= LIST_MAX_CHARS
    lines = output.split("\n")
    if lines and lines[-1] == "":
        lines.pop()
    elif lines:
        lines.pop()  # cut mid-line by the size limit
        truncated = True
    truncated = truncated or len(lines) >= LIST_MAX_LINES
    out = []
    for line in lines:
        parts = line.split("\t", 3)
        if len(parts) != 4 or not parts[3].startswith(TEAM_DIR + "/"):
            continue
        kind, size, mtime, path = parts
        try:
            n = int(size)
        except ValueError:
            continue
        out.append({"path": path, "size": n, "mtime": _from_epoch(mtime), "dir": kind == "d"})
    out.sort(key=lambda e: e["path"])
    return out, truncated


LIST_COMMAND = (
    f"find {TEAM_DIR} -mindepth 1 -name {TRANSFER_NAME} -prune -o -printf '%y\\t%s\\t%T@\\t%p\\n' 2>/dev/null "
    f"| head -n {LIST_MAX_LINES} | head -c {LIST_MAX_CHARS}"
)


async def _sent(db: AsyncSession, team_id: uuid.UUID) -> list[dict]:
    """Messages with files, newest first, each file once per receiver."""
    msgs = (
        await db.execute(
            select(TeamMessage)
            .where(TeamMessage.team_id == team_id, func.jsonb_array_length(TeamMessage.files) > 0)
            .order_by(TeamMessage.id.desc()).limit(200)
        )
    ).scalars().all()
    receivers: dict[int, list[str]] = {}
    if msgs:
        for mid, label in await db.execute(
            select(TeamReceipt.message_id, Run.team_label).join(Run, Run.id == TeamReceipt.run_id)
            .where(TeamReceipt.message_id.in_([m.id for m in msgs])).order_by(TeamReceipt.id)
        ):
            receivers.setdefault(mid, []).append(label)
    return [
        {
            "id": f"t{m.id}", "from": m.sender, "to": m.to_label or CHANNEL, "ts": _iso(m.created_at),
            "files": [
                {"name": name, "label": label, "path": f"{FILES_FROM.format(label=m.sender)}/{name}"}
                for label in receivers.get(m.id, []) for name in m.files or []
            ],
        }
        for m in msgs
    ]


def _saved(team: Team, runs: list[Run]) -> bool:
    return team.stopped_at is not None or not any(r.status in {s.value for s in LIVE} for r in runs)


def files_kind(team: Team, run: Run) -> str:
    """The RunFile kind that stands for a member's saved files: its Save now copy while it and the team are live, else
    its outputs."""
    return COPY if team.stopped_at is None and run.status in {s.value for s in LIVE} else "output"


async def copy_states(db: AsyncSession, runs: list[Run]) -> dict[uuid.UUID, dict]:
    """Each member's latest Save files now, from its `files_saving` / `files_saved` events: {"state": "saving" |
    "saved" | "failed", "ts"} plus, once saved, "files", "bytes", "skipped" and any "error". A copy that has said
    nothing for COPY_STALE_S counts as failed."""
    if not runs:
        return {}
    out: dict[uuid.UUID, dict] = {}
    started: dict[uuid.UUID, datetime] = {}
    for rid, kind, ts, payload in await db.execute(
        select(RunEvent.run_id, RunEvent.kind, RunEvent.ts, RunEvent.payload)
        .where(RunEvent.run_id.in_([r.id for r in runs]), RunEvent.kind.in_(COPY_EVENTS))
        .order_by(RunEvent.id)
    ):
        if kind == "files_saving":
            out[rid] = {"state": "saving", "ts": _iso(ts)}
            started[rid] = ts
            continue
        p = payload if isinstance(payload, dict) else {}
        files = int(p.get("files") or 0)
        out[rid] = {
            "state": "failed" if p.get("error") and not files else "saved", "ts": _iso(ts), "files": files,
            "bytes": int(p.get("bytes") or 0), "skipped": int(p.get("skipped") or 0), "error": p.get("error"),
        }
        started.pop(rid, None)
    now = datetime.now(timezone.utc)
    for rid, ts in started.items():
        if ts is not None and (now - ts).total_seconds() > COPY_STALE_S:
            out[rid] = {**out[rid], "state": "failed", "error": "the computer never said the copy was done"}
    return out


# -- a computer that ended without a clean stop ------------------------------------------------------


def lost_members(runs: list[Run]) -> list[Run]:
    """The members that ended without a clean stop: nothing was saved when they went."""
    live = {s.value for s in LIVE}
    return [r for r in runs if r.status not in live and r.end_reason in LOST_REASONS]


async def lost_states(db: AsyncSession, runs: list[Run]) -> dict[uuid.UUID, dict]:
    """What became of the files of each member that ended without a clean stop, from its events since it ended:
    {"state", "ts", "asked"}. `state`: "saving" (its host is saving them from its kept folder now), "kept" (saved
    from its kept folder: the files as they were when it went), "copy" (its last Save files now copy stands for
    them, made at `ts`), or "none" (nothing of it is saved here). `asked`: its host was asked for the kept folder
    already. A save with no answer for COPY_STALE_S counts as failed."""
    lost = lost_members(runs)
    out: dict[uuid.UUID, dict] = {r.id: {"state": "none", "ts": None, "asked": False} for r in lost}
    if not lost:
        return out
    ended = {r.id: r.ended_at for r in lost}
    now = datetime.now(timezone.utc)
    for rid, kind, ts, payload in await db.execute(
        select(RunEvent.run_id, RunEvent.kind, RunEvent.ts, RunEvent.payload)
        .where(RunEvent.run_id.in_(list(out)), RunEvent.kind.in_(LOST_EVENTS)).order_by(RunEvent.id)
    ):
        if ended[rid] is not None and ts is not None and ts < ended[rid] - timedelta(seconds=5):
            continue  # from an earlier end of this computer, before it was started again
        p = payload if isinstance(payload, dict) else {}
        st = out[rid]
        if kind == "copy_used":
            st.update(state="copy", ts=p.get("ts"))
        elif kind == "kept_saving":
            fresh = ts is None or (now - ts).total_seconds() <= COPY_STALE_S
            st.update(state="saving" if fresh else "none", ts=_iso(ts), asked=True)
        elif st["state"] != "copy":  # kept_saved
            st.update(state="none" if p.get("error") else "kept", ts=_iso(ts), asked=True)
    return out


async def saved_names(db: AsyncSession, run_ids: list[uuid.UUID], kind: str = "output") -> dict[uuid.UUID, dict[str, str]]:
    """{run: {a file's own path: the path it is saved under}} for the files saved under a cleaned name because
    storage does not take their own (host_agent/supervisor.py SavedNames), from each run's latest event that names
    them. `kind`: "output" (the stop, the kept folder, a copy that stands for the outputs) or COPY (Save files now)."""
    out: dict[uuid.UUID, dict[str, str]] = {}
    if not run_ids:
        return out
    for rid, payload in await db.execute(
        select(RunEvent.run_id, RunEvent.payload)
        .where(RunEvent.run_id.in_(run_ids), RunEvent.kind.in_(RENAME_EVENTS[kind])).order_by(RunEvent.id)
    ):
        renamed = payload.get("renamed") if isinstance(payload, dict) else None
        if kind == COPY or isinstance(renamed, dict):  # every Save files now replaces the copy and its names
            out[rid] = {k: v for k, v in (renamed or {}).items() if isinstance(k, str) and isinstance(v, str)}
    return out


def saved_name(names: dict[str, str] | None, rel: str) -> str | None:
    """The path the computer file `rel` is saved under: `rel` itself when storage takes the name, else the cleaned
    name its save gave it (`names`, one run's `saved_names`), else its plain cleaned name. None when the name stays
    refused (core.storage.base.clean_rel_path)."""
    if rel_path_ok(rel):
        return rel
    return (names or {}).get(rel) or clean_rel_path(rel)


async def named_places(db: AsyncSession, places: list, kinds: dict[uuid.UUID, str] | None = None) -> list:
    """`places` ((run, path among its saved files) or None) with each path as it is saved (`saved_name`). `kinds`:
    the kind of saved file per run id, "output" where it names none. A place whose name stays refused becomes None."""
    odd = {p[0].id for p in places if p is not None and not rel_path_ok(p[1])}
    if not odd:
        return places
    kinds = kinds or {}
    names: dict[uuid.UUID, dict[str, str]] = {}
    for kind in {kinds.get(rid, "output") for rid in odd}:
        names.update(await saved_names(db, [rid for rid in odd if kinds.get(rid, "output") == kind], kind))
    out = []
    for p in places:
        if p is None or rel_path_ok(p[1]):
            out.append(p)
            continue
        name = saved_name(names.get(p[0].id), p[1])
        out.append((p[0], name) if name else None)
    return out


async def use_copy(db: AsyncSession, run: Run) -> bool:
    """A computer that ended without a clean stop saved nothing then. Its last Save files now copy becomes its saved
    files: each copied file is stored as an output (in the store, no bytes pass through here), the copy's rows go, and
    a `copy_used` event says when the copy was made, {"ts", "files", "bytes", "renamed"}. False with no copy, or for
    a computer that is not over. Commits."""
    held = await db.scalar(select(func.count()).select_from(RunFile).where(RunFile.run_id == run.id, RunFile.kind == COPY))
    if not held:  # the usual answer, without a lock on the computer's row: this is asked on every read of the page
        await db.rollback()
        return False
    run = await db.get(Run, run.id, with_for_update=True, populate_existing=True)
    rows = [] if run is None else (
        await db.execute(select(RunFile).where(RunFile.run_id == run.id, RunFile.kind == COPY).order_by(RunFile.path))
    ).scalars().all()
    if not rows or run.status in {s.value for s in LIVE}:
        await db.rollback()
        return False
    rid = str(run.id)
    have = {
        r.path: r for r in (
            await db.execute(select(RunFile).where(RunFile.run_id == run.id, RunFile.kind == "output"))
        ).scalars()
    }
    renamed = (await saved_names(db, [run.id], COPY)).get(run.id) or {}
    storage = get_storage()
    files = size = 0
    made: datetime | None = None
    for row in rows:
        try:
            n = await storage.copy(live_copy_key(rid, row.path), output_key(rid, row.path))
        except (FileNotFoundError, ValueError):
            continue  # a row whose file is gone
        if row.path in have:
            have[row.path].size_bytes = n
        else:
            db.add(RunFile(run_id=run.id, kind="output", path=row.path, size_bytes=n))
        files += 1
        size += n
        if row.created_at is not None and (made is None or row.created_at > made):
            made = row.created_at
    await db.execute(delete(RunFile).where(RunFile.run_id == run.id, RunFile.kind == COPY))
    payload = {"ts": _iso(made), "files": files, "bytes": size, "renamed": renamed}
    await record_event(db, run, "copy_used", payload)  # commits
    try:
        await storage.delete_prefix(live_copy_prefix(rid))
    except Exception:  # noqa: BLE001  rows are gone, so nothing reads these files again
        log.warning("run %s: could not delete its Save now copy", rid)
    return True


async def settle_lost(db: AsyncSession, hub, team: Team, runs: list[Run] | None = None) -> None:
    """For each member that ended without a clean stop and whose files are not dealt with yet: first its host is asked
    to save them from its kept folder (team saving, the open edition: api.team_continue.save_kept), once; when there
    is none, or that failed, its last Save files now copy becomes its saved files (`use_copy`). Called where the team
    page reads (the team, its results) and on the open edition's sweep, so the page is right without a press. With
    no `hub` (a caller that cannot reach the hosts) nothing is asked and nothing changes. Never raises: a failure is
    logged and the next read tries again. Commits or rolls back: read `team` again afterwards."""
    team_id = team.id
    try:
        runs = runs if runs is not None else await members(db, team_id)
        lost = lost_members(runs)
        if not lost or hub is None:
            return
        states = await lost_states(db, runs)
        ids = [r.id for r in lost if states[r.id]["state"] == "none"]
        await db.commit()
        for rid in ids:
            run = await db.get(Run, rid, populate_existing=True)
            if not states[rid]["asked"] and open_edition():
                from api import team_continue  # imports this module

                team = await db.get(Team, team_id, populate_existing=True)
                if await team_continue.save_kept(db, hub, team, run) in ("saving", "away"):
                    continue  # away: its host does not answer now, so the next read asks again
                run = await db.get(Run, rid, populate_existing=True)
            await use_copy(db, run)
    except Exception:  # noqa: BLE001
        log.exception("team %s: settling the files of its lost computers failed", team_id)
        await db.rollback()


async def drop_copies(db: AsyncSession, run_ids: list[uuid.UUID]) -> None:
    """Delete these runs' Save now copies: their rows, then their stored files (best effort). Commits."""
    if not run_ids:
        return
    await db.execute(delete(RunFile).where(RunFile.run_id.in_(run_ids), RunFile.kind == COPY))
    await db.commit()
    storage = get_storage()
    for rid in run_ids:
        try:
            await storage.delete_prefix(live_copy_prefix(str(rid)))
        except Exception:  # noqa: BLE001  rows are gone, so nothing reads these files again
            log.warning("run %s: could not delete its Save now copy", rid)


OLD_HOST = "this computer's host agent does not know Save files now yet: it needs a rebuild"


async def save_now(db: AsyncSession, hub, team: Team) -> dict:
    """Save files now (the signed-in owner only): each running member's host copies the files its stop would save (its
    /home/agent/output, and the Lead's shared folder under team/) to storage as a new `live_copy`, replacing the old
    one. Returns at once: {"saving": [labels], "failed": {label: why}}; each member's `copy` in the feed says when its
    copy is done. 409 when the team has stopped, nothing runs, or a copy is still going; 502 when no host took it."""
    if team.stopped_at is not None:
        await db.rollback()
        raise HTTPException(409, "the team has stopped: its files are saved already")
    runs = await members(db, team.id)
    chosen = [r for r in runs if r.status in CHAT_STATUSES]
    if not chosen:
        await db.rollback()
        raise HTTPException(409, "no computer of this team is running")
    states = await copy_states(db, chosen)
    if any(states.get(r.id, {}).get("state") == "saving" for r in chosen):
        await db.rollback()
        raise HTTPException(409, "the last Save files now is still going: wait for it to finish")
    targets = [(r.id, r.team_label, await runs_api._host_name(db, r)) for r in chosen]
    await drop_copies(db, [rid for rid, _, _ in targets])
    saving: list[str] = []
    failed: dict[str, str] = {}
    for rid, label, host_name in targets:
        if host_name is None:
            failed[label] = "this computer has no host"
            continue
        try:
            reply = await hub.command(host_name, SaveFiles(req_id=uuid.uuid4().hex, run_id=str(rid)))
        except HostError as e:
            failed[label] = f"the host did not answer: {e}"
            continue
        if not reply.ok:
            failed[label] = OLD_HOST if reply.error == "bad message" else (reply.error or "the host refused")
            continue
        run = await db.get(Run, rid)
        await record_event(db, run, "files_saving", {})
        saving.append(label)
    if not saving:
        raise HTTPException(502, "; ".join(f"{label}: {why}" for label, why in failed.items()))
    return {"saving": saving, "failed": failed}


async def copy_row(db: AsyncSession, run_id: uuid.UUID, rel: str) -> RunFile | None:
    """The copy as the database has it now (populate_existing: a row already in the session is read again, so a wait
    sees the host's new upload)."""
    return (
        await db.execute(
            select(RunFile).where(RunFile.run_id == run_id, RunFile.kind == COPY, RunFile.path == rel)
            .execution_options(populate_existing=True)
        )
    ).scalar_one_or_none()


def saved_rel(runs: list[Run], run: Run, norm: str) -> tuple[Run, str] | None:
    """Where a computer path is kept among the saved files: the shared folder in the Lead's `team/`, /home/agent/output/x
    as that member's x. None for the files sent between agents."""
    if norm.startswith(TEAM_DIR + "/"):
        keeper = next((r for r in runs if r.team_role == "lead"), run)
        return keeper, "team/" + norm[len(TEAM_DIR) + 1:]
    if norm.startswith("/home/agent/output/"):
        return run, norm[len("/home/agent/output/"):]
    return None


async def list_files(db: AsyncSession, hub, team: Team) -> dict:
    """The Files panel: the shared folder (live from the first running member, or the Lead's saved `team/` outputs
    once the team has stopped) and the files sent between agents. A live read that fails gives an empty folder and
    `error`, so the panel's refresh keeps working."""
    runs = await members(db, team.id)
    sent = await _sent(db, team.id)
    out: dict = {"source": "saved", "shared": [], "sent": sent, "truncated": False}
    if _saved(team, runs):
        lead = next((r for r in runs if r.team_role == "lead"), None)
        if lead is not None:
            rows = (
                await db.execute(
                    select(RunFile).where(RunFile.run_id == lead.id, RunFile.kind == "output", RunFile.path.like("team/%"))
                    .order_by(RunFile.path)
                )
            ).scalars().all()
            out["shared"] = [
                {"path": f"{TEAM_DIR}/{f.path[len('team/'):]}", "size": f.size_bytes, "mtime": _iso(f.created_at), "dir": False}
                for f in rows
            ]
        await db.commit()
        return out
    out["source"] = "live"
    running = next((r for r in runs if r.status == Status.running.value), None)
    if running is None:
        await db.commit()
        return out
    host_name, rid = await runs_api._host_name(db, running), running.id
    await db.commit()
    if host_name is None:
        return out
    lead = next((r for r in runs if r.team_role == "lead"), None)
    copied: set[str] = set()
    if lead is not None and files_kind(team, lead) == COPY:
        copied = set(
            (
                await db.execute(
                    select(RunFile.path).where(RunFile.run_id == lead.id, RunFile.kind == COPY, RunFile.path.like("team/%"))
                )
            ).scalars()
        )
        await db.commit()
    try:
        data = await _shell(hub, host_name, rid, LIST_COMMAND)
    except HTTPException as e:
        out["error"] = str(e.detail)
        return out
    out["shared"], out["truncated"] = parse_listing(str(data.get("output", "")))
    for e in out["shared"]:  # `copy`: the file has a Save now copy (it may be older than the file)
        if not e["dir"] and "team/" + e["path"][len(TEAM_DIR) + 1:] in copied:
            e["copy"] = True
    return out


def clean_path(path) -> str:
    """An absolute path under one of FILE_ROOTS, normalised. 400 for anything else (`..`, relative, control
    characters, a root itself)."""
    bad = HTTPException(400, f"path must be a file under {', '.join(FILE_ROOTS)}")
    if not isinstance(path, str) or not path.startswith("/") or any(c in path for c in "\x00\n\r") or ".." in path.split("/"):
        raise bad
    norm = posixpath.normpath(path)
    if not any(norm.startswith(root + "/") for root in FILE_ROOTS):
        raise bad
    return norm


def _stat_command(path: str, tmp: str) -> str:
    """Check `path` on the computer and copy it aside to `tmp`: "OK <size>", or over DOWNLOAD_MAX "BIG <size> <mtime>"
    (exit 5) and no copy. Exit 1 missing, 3 outside the roots once links are resolved, 4 not a file."""
    q = shlex.quote
    roots = "|".join(f"{root}/*" for root in FILE_ROOTS)
    return (
        f'f=$(realpath -e -- {q(path)}) || exit 1; case "$f" in {roots}) ;; *) exit 3;; esac; '
        f'[ -f "$f" ] || exit 4; s=$(stat -c %s -- "$f"); '
        f'[ "$s" -le {DOWNLOAD_MAX} ] || {{ echo "BIG $s $(find "$f" -maxdepth 0 -printf %T@)"; exit 5; }}; '
        f'cp -- "$f" {q(tmp)} && echo "OK $s"'
    )


def _big(said: str) -> tuple[int | None, float | None]:
    """The size and mtime of a "BIG <size> <mtime>" answer (either None when missing)."""
    parts = said.split()
    size = int(parts[1]) if len(parts) > 1 and parts[1].isdigit() else None
    try:
        mtime = float(parts[2]) if len(parts) > 2 else None
    except ValueError:
        mtime = None
    return size, mtime


MB = DOWNLOAD_MAX // (1024 * 1024)
NOT_KEPT = (
    f"this file is over {MB} MB, and files in /home/agent/files (sent between agents or added) download only up to "
    f"{MB} MB while the computer runs"
)
OLD_HOST_FILE = f"this computer's host agent cannot copy a file over {MB} MB yet: it needs a rebuild"


def _current(row: RunFile | None, size: int | None, since: float | None) -> bool:
    """True when the copy `row` is the file as it is now: the same size and stored at or after `since` (epoch s)."""
    if row is None or size is None or row.size_bytes != size or since is None or row.created_at is None:
        return False
    return row.created_at.timestamp() >= since


def copy_wait_s(size: int | None) -> float:
    return min(COPY_STALE_S, COPY_WAIT_S + (size or 0) / COPY_WAIT_RATE)


async def _file_saved(db: AsyncSession, run_id: uuid.UUID, rel: str, since: datetime) -> dict | None:
    """The latest `file_saved` the host sent for copy `rel` of this run since `since`, or None."""
    return (
        await db.execute(
            select(RunEvent.payload).where(
                RunEvent.run_id == run_id, RunEvent.kind == "file_saved", RunEvent.ts >= since,
                RunEvent.payload["path"].astext == rel,
            ).order_by(RunEvent.id.desc()).limit(1)
        )
    ).scalar_one_or_none()


async def fresh_copy(request: Request, db: AsyncSession, hub, keeper: Run, path: str, rel: str, size: int | None,
                     mtime: float | None) -> RunFile:
    """A current copy of the live file `path`, kept by `keeper` as `rel`: the one there, or a new one its host makes
    (SaveFile) while this waits, up to copy_wait_s. 409 when that computer is not running, 502 for an old host or the
    host's error, 504 at the time limit; stops waiting once the client has gone."""
    row = await copy_row(db, keeper.id, rel)
    await db.commit()
    if _current(row, size, mtime):
        return row
    if keeper.status not in CHAT_STATUSES:
        who = keeper.team_label
        await db.rollback()
        raise HTTPException(409, f"{who}'s computer keeps this file and is not running now: try again in a moment")
    host_name, kid = await runs_api._host_name(db, keeper), keeper.id
    asked = (await db.execute(select(func.now()))).scalar_one()
    await db.commit()
    if host_name is None:
        raise HTTPException(409, "this computer has no host")
    try:
        reply = await hub.command(host_name, SaveFile(req_id=uuid.uuid4().hex, run_id=str(kid), path=path))
    except HostError as e:
        raise HTTPException(502, f"the computer did not answer: {e}") from None
    if not reply.ok:
        raise HTTPException(502, OLD_HOST_FILE if reply.error == "bad message" else f"the file could not be copied: {reply.error}")
    since = asked.timestamp() if mtime is None else max(mtime, 0.0)
    deadline = asyncio.get_running_loop().time() + copy_wait_s(size)
    while True:
        row = await copy_row(db, kid, rel)
        done = await _file_saved(db, kid, rel, asked)
        await db.commit()
        if _current(row, size, since) or (done is not None and not done.get("error") and row is not None):
            return row  # a file that changed again while it was copied comes as copied
        if done is not None and done.get("error"):
            raise HTTPException(502, f"the file could not be copied: {done['error']}")
        if await request.is_disconnected():
            raise HTTPException(499, "the download was cancelled")
        if asyncio.get_running_loop().time() > deadline:
            raise HTTPException(504, "copying the file took too long: try again in a minute")
        await asyncio.sleep(COPY_POLL_S)


_CLEANUPS: set[asyncio.Task] = set()


def _remove_later(hub, host_name: str, rid, tmp: str, team_id) -> None:
    """Remove a download's copy aside in a task of its own. A download the client leaves is cancelled, and an await in
    its `finally` would be cancelled with it; the team page leaves every download once, after its headers, to check it
    (web/src/teamFiles.ts checkLink)."""

    async def go():
        try:
            await _shell(hub, host_name, rid, f"rm -f -- {shlex.quote(tmp)}")
        except Exception:  # noqa: BLE001  best effort: /tmp goes with the computer
            log.warning("team %s: could not remove %s", team_id, tmp)

    task = asyncio.get_running_loop().create_task(go())
    _CLEANUPS.add(task)
    task.add_done_callback(_CLEANUPS.discard)


async def download_file(request: Request, db: AsyncSession, hub, team: Team, label, path):
    """One file of a member's computer, as an attachment. Live: checked on the computer (symlinks resolved, still under
    the roots), copied aside, then read in base64 chunks through the exec, at most DOWNLOAD_MAX bytes; a bigger one
    comes from a current copy in storage (`fresh_copy`: the one there, or one copy of that file the host makes now),
    except files in /home/agent/files, which have none (413). Saved (the team or that member has stopped): streamed
    from the saved outputs, any size, the shared folder under the Lead's `team/`."""
    norm = clean_path(path)
    runs = await members(db, team.id)
    run = next((r for r in runs if isinstance(label, str) and r.team_label.lower() == label.strip().lower()), None)
    if run is None:
        await db.rollback()
        raise HTTPException(404, f"no member {label!r} in this team")
    place = saved_rel(runs, run, norm)
    if _saved(team, runs) or run.status not in {s.value for s in LIVE}:
        if place is None:
            await db.rollback()
            raise HTTPException(404, "files sent between agents are not kept after the computer stops")
        place = (await named_places(db, [place]))[0]  # a name storage does not take is saved under its cleaned name
        row = None
        if place is not None:
            rid, rel = place[0].id, place[1]
            row = (
                await db.execute(select(RunFile).where(RunFile.run_id == rid, RunFile.kind == "output", RunFile.path == rel))
            ).scalars().first()
        await db.commit()
        if row is None:
            raise HTTPException(404, "file not found")
        return await runs_api.file_response(request, str(rid), "output", row)  # from storage: no size cap
    if run.status != Status.running.value:
        who = run.team_label
        await db.rollback()
        raise HTTPException(409, f"{who}'s computer is not running now: try again in a moment")
    host_name, rid = await runs_api._host_name(db, run), run.id
    await db.commit()
    if host_name is None:
        raise HTTPException(409, "this computer has no host")
    tmp = f"/tmp/scrutifai-dl-{uuid.uuid4().hex[:12]}"
    data = await _shell(hub, host_name, rid, _stat_command(norm, tmp))
    code, said = data.get("exit_code"), str(data.get("output", "")).strip()
    if code == 5:
        rel = clean_rel_path(place[1]) if place is not None else None  # the name the host gives its copy
        if rel is None:
            raise HTTPException(413, NOT_KEPT)
        size, mtime = _big(said)
        row = await fresh_copy(request, db, hub, place[0], norm, rel, size, mtime)
        return await runs_api.file_response(request, str(row.run_id), COPY, row)
    if code == 3:
        raise HTTPException(400, f"path must be a file under {', '.join(FILE_ROOTS)}")
    if code != 0 or not said.startswith("OK "):
        raise HTTPException(404, "file not found")
    size = int(said.split()[1])
    chunk = CHUNK_BYTES

    async def body():
        try:
            for i in range((size + chunk - 1) // chunk):
                cmd = f"dd if={shlex.quote(tmp)} bs={chunk} skip={i} count=1 status=none | base64 -w0"
                part = await _shell(hub, host_name, rid, cmd)
                if part.get("exit_code") != 0:
                    raise RuntimeError(f"reading the file failed: {str(part.get('output', ''))[-200:]}")
                yield base64.b64decode(str(part.get("output", "")).strip())
        finally:
            _remove_later(hub, host_name, rid, tmp, team_id)

    team_id = team.id
    headers = {
        "Content-Disposition": runs_api._disposition("output", norm), "Content-Length": str(size),
        "X-Content-Type-Options": "nosniff",
    }
    return StreamingResponse(body(), media_type="application/octet-stream", headers=headers)
