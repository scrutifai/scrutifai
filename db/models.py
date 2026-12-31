import secrets
import uuid
from datetime import datetime
from decimal import Decimal

from sqlalchemy import (
    BigInteger,
    Boolean,
    Float,
    DateTime,
    ForeignKey,
    Index,
    Integer,
    Numeric,
    String,
    Text,
    UniqueConstraint,
    func,
    text,
)
from sqlalchemy.dialects.postgresql import JSONB, UUID
from sqlalchemy.orm import Mapped, mapped_column

from db.session import Base


def _pk() -> Mapped[uuid.UUID]:
    return mapped_column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)


def _created() -> Mapped[datetime]:
    return mapped_column(DateTime(timezone=True), server_default=func.now(), default=func.now())


def new_username() -> str:
    return f"user-{secrets.token_hex(4)}"


class User(Base):
    __tablename__ = "users"
    id: Mapped[uuid.UUID] = _pk()
    email: Mapped[str] = mapped_column(String, unique=True)
    auth_id: Mapped[str | None] = mapped_column(String, nullable=True)
    email_verified: Mapped[bool] = mapped_column(Boolean, default=False, server_default="false")
    username: Mapped[str] = mapped_column(String, default=new_username)
    created_at: Mapped[datetime] = _created()
    terms_version: Mapped[str | None] = mapped_column(String, nullable=True)  # the Terms version last accepted
    terms_accepted_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    closed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    journey_opt_out_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    welcome_seen_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)  # first-sign-in tutorial finished
    # An admin's block (api/routes/abuse_admin.py, 0050): no sign-in, no token, no computer. The reason is for admins only.
    blocked_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    blocked_reason: Mapped[str | None] = mapped_column(Text, nullable=True)
    # An admin's override of settings.external_live_max for this user (core/abuse.py user_live_limit). None: the setting.
    live_computers_max: Mapped[int | None] = mapped_column(Integer, nullable=True)
    # The agent-computer plan an admin set (hosted/plans.py, 0053): free | solo | team | fleet. None: Free start.
    plan: Mapped[str | None] = mapped_column(String, nullable=True)
    # A guest has no account: a placeholder email that can receive nothing, and a token kept in their browser.
    is_guest: Mapped[bool] = mapped_column(Boolean, default=False, server_default="false")
    guest_token_hash: Mapped[str | None] = mapped_column(String, nullable=True)
    created_ip: Mapped[str | None] = mapped_column(String, nullable=True)  # guests only, for the block list
    last_seen_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)  # guests only
    # Start of the user's weekly usage window (UTC, 7 days long, core/billing).
    week_anchor: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), default=func.now()
    )
    __table_args__ = (
        UniqueConstraint("auth_id", name="uq_users_auth_id"),
        UniqueConstraint("guest_token_hash", name="uq_users_guest_token_hash"),
        Index("uq_users_username_lower", text("lower(username)"), unique=True),
    )

    @property
    def shown_email(self) -> str:
        """The email for a person to read. A guest's is a placeholder, so it is empty."""
        return "" if self.is_guest else self.email


class Host(Base):
    __tablename__ = "hosts"
    id: Mapped[uuid.UUID] = _pk()
    name: Mapped[str] = mapped_column(String, unique=True)
    token_hash: Mapped[str] = mapped_column(String)
    total_slots: Mapped[int] = mapped_column(Integer)
    gpu_slots: Mapped[int] = mapped_column(Integer, default=0)
    online: Mapped[bool] = mapped_column(Boolean, default=False)
    last_seen: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    created_at: Mapped[datetime] = _created()


class Run(Base):
    __tablename__ = "runs"
    id: Mapped[uuid.UUID] = _pk()
    user_id: Mapped[uuid.UUID | None] = mapped_column(ForeignKey("users.id"), nullable=True)
    status: Mapped[str] = mapped_column(String, default="queued")
    config: Mapped[dict] = mapped_column(JSONB, default=dict)
    task_text: Mapped[str] = mapped_column(Text, default="")
    host_id: Mapped[uuid.UUID | None] = mapped_column(ForeignKey("hosts.id"), nullable=True)
    gateway_token_hash: Mapped[str | None] = mapped_column(String, nullable=True)
    guest: Mapped[bool] = mapped_column(Boolean, default=False, server_default="false")  # started by a guest
    # Kept columns of the retired job billing: free (no charge for its model calls or its computer), uses_free_job.
    free: Mapped[bool] = mapped_column(Boolean, default=False, server_default="false")
    uses_free_job: Mapped[bool] = mapped_column(Boolean, default=False, server_default="false")
    # A free continuation or follow-up: the free job it rides on (retired).
    free_root_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("runs.id", ondelete="SET NULL"), nullable=True, index=True
    )
    # The plan the run started under: it keeps that plan's budget until it ends (core/billing).
    plan: Mapped[str | None] = mapped_column(String, nullable=True)
    reuse_normal_usd: Mapped[Decimal | None] = mapped_column(Numeric(12, 6), nullable=True)
    reuse_real_usd: Mapped[Decimal | None] = mapped_column(Numeric(12, 6), nullable=True)
    reuse_edit_usd: Mapped[Decimal | None] = mapped_column(Numeric(12, 6), nullable=True)
    usage_returned_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    max_minutes: Mapped[int | None] = mapped_column(Integer, nullable=True)  # its own time limit, None for the usual one
    agent_busy: Mapped[bool] = mapped_column(Boolean, default=False)
    started_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    ended_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    last_activity_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    status_changed_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), default=func.now()
    )
    end_reason: Mapped[str | None] = mapped_column(String, nullable=True)
    error: Mapped[str | None] = mapped_column(Text, nullable=True)
    rating: Mapped[str | None] = mapped_column(String, nullable=True)
    rating_comment: Mapped[str | None] = mapped_column(Text, nullable=True)
    # Answers to the short questions under the rating (cost, speed, result...). The rating route is retired (D6).
    rating_survey: Mapped[dict | None] = mapped_column(JSONB, nullable=True)
    rated_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    billed_until: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    compute_end_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    compute_paused_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    # Set when the agent calls its finish tool, or when the finish checker decides it is done. Cleared when it works again.
    agent_finished_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    # When the finish checker was last asked about this run. A new check waits for new activity.
    finish_checked_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    # The stuck checker (core/sessions/stuck.py): when it last asked, and its "stuck" answers in a row.
    stuck_checked_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    cpu_flagged_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    stuck_strikes: Mapped[int] = mapped_column(Integer, default=0, server_default="0")
    paused_seconds: Mapped[float] = mapped_column(Float, default=0.0, server_default="0")  # model pauses recovered from
    input_files: Mapped[list[str]] = mapped_column(JSONB, default=list, server_default="[]")
    friction: Mapped[list | dict | None] = mapped_column(JSONB, nullable=True)
    # Retired (the templates table is gone from the models): the column stays, with no foreign key.
    template_id: Mapped[uuid.UUID | None] = mapped_column(nullable=True, index=True)
    royalty_settled_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    challenge_id: Mapped[uuid.UUID | None] = mapped_column(nullable=True, index=True)
    # The Map box this run belonged to (retired: the column stays, no table).
    session_id: Mapped[uuid.UUID | None] = mapped_column(nullable=True, index=True)
    title: Mapped[str | None] = mapped_column(String, nullable=True)  # the job's name, from the chat card
    # The job library lookup for this run (retired): the best entry's score, and which entry it was. No foreign key.
    library_score: Mapped[float | None] = mapped_column(Float, nullable=True)
    library_candidate_id: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True), nullable=True)
    # Inputs of this run that are copies of a shared Explore entry's files (paths in the run's input_files).
    shared_files: Mapped[list[str]] = mapped_column(JSONB, default=list, server_default=text("'[]'::jsonb"))
    # A web Fix job: the run it changes. follow_up: a retired follow-up run. Neither becomes a library entry.
    fixes_run_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("runs.id", ondelete="SET NULL", name="fk_runs_fixes_run_id"), nullable=True
    )
    follow_up: Mapped[bool] = mapped_column(Boolean, default=False, server_default="false")
    estimated_minutes: Mapped[int | None] = mapped_column(Integer, nullable=True)  # the chat's estimate of the working time
    lang: Mapped[str | None] = mapped_column(String, nullable=True)  # the web app's language when the run started, for emails
    ended_emailed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    low_balance_emailed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    # The run this one continues, and the user's text for the continuation.
    continues_run_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("runs.id", ondelete="SET NULL"), nullable=True, index=True
    )
    continue_text: Mapped[str] = mapped_column(Text, default="", server_default="")
    credit_hold_until: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    # An agent team on the prototype (api/teams.py): the team, the member's label (Lead, W1, ...) and role (lead, worker).
    team_id: Mapped[uuid.UUID | None] = mapped_column(ForeignKey("teams.id"), nullable=True, index=True)
    team_label: Mapped[str | None] = mapped_column(String, nullable=True)
    team_role: Mapped[str | None] = mapped_column(String, nullable=True)
    # Team v2 (0048): a worker's model id and full task (from the accepted proposal), and its agent as the launcher
    # reports it: None (no report yet, shown as "none"), "started" or "failed", with a detail.
    team_model: Mapped[str | None] = mapped_column(String, nullable=True)
    team_task: Mapped[str | None] = mapped_column(Text, nullable=True)
    team_agent_state: Mapped[str | None] = mapped_column(String, nullable=True)
    team_agent_detail: Mapped[str | None] = mapped_column(Text, nullable=True)
    # 0058: the member's job title ("QA tester"), from the Lead's proposal or the owner. None: no job. The label stays
    # the member's address.
    team_job: Mapped[str | None] = mapped_column(String, nullable=True)
    created_at: Mapped[datetime] = _created()


class RunEvent(Base):
    __tablename__ = "run_events"
    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True)
    run_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("runs.id"), index=True)
    ts: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now(), default=func.now())
    kind: Mapped[str] = mapped_column(String)
    payload: Mapped[dict] = mapped_column(JSONB, default=dict)


class RunFile(Base):
    __tablename__ = "run_files"
    id: Mapped[uuid.UUID] = _pk()
    run_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("runs.id"), index=True)
    kind: Mapped[str] = mapped_column(String)  # "output" | "video" | "input"
    path: Mapped[str] = mapped_column(String)
    size_bytes: Mapped[int] = mapped_column(BigInteger, default=0)
    created_at: Mapped[datetime] = _created()


class Job(Base):
    __tablename__ = "jobs"
    __table_args__ = (Index("ix_jobs_status_run_after", "status", "run_after"),)
    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True)
    kind: Mapped[str] = mapped_column(String)
    payload: Mapped[dict] = mapped_column(JSONB, default=dict)
    status: Mapped[str] = mapped_column(String, default="queued")  # queued|running|done|dead
    attempts: Mapped[int] = mapped_column(Integer, default=0)
    run_after: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now(), default=func.now())
    last_error: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_at: Mapped[datetime] = _created()
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), default=func.now(), onupdate=func.now()
    )


class UserFile(Base):
    __tablename__ = "user_files"
    __table_args__ = (UniqueConstraint("user_id", "path", name="uq_user_files_user_path"),)
    id: Mapped[uuid.UUID] = _pk()
    user_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("users.id"))
    path: Mapped[str] = mapped_column(String)
    object_key: Mapped[str] = mapped_column(String)
    size_bytes: Mapped[int] = mapped_column(BigInteger, default=0)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), default=func.now(), onupdate=func.now()
    )


class ApiToken(Base):
    """A personal API token (core/apitokens.py). Only the MCP endpoint takes it (api/routes/mcp.py), so it can drive the
    user's Claude Code computers and nothing else. Only its SHA-256 is kept; the user sees the token once."""

    __tablename__ = "api_tokens"
    id: Mapped[uuid.UUID] = _pk()
    user_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("users.id"), index=True)
    name: Mapped[str] = mapped_column(String, default="", server_default="")
    token_hash: Mapped[str] = mapped_column(String, unique=True)
    last4: Mapped[str] = mapped_column(String)
    created_at: Mapped[datetime] = _created()
    last_used_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    expires_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    revoked_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)


class Team(Base):
    """An agent team on the prototype (api/teams.py): a Lead and workers, each an ordinary Claude Code (`external`) run
    with this team's id on it."""

    __tablename__ = "teams"
    id: Mapped[uuid.UUID] = _pk()
    user_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("users.id"), index=True)
    name: Mapped[str] = mapped_column(String, default="Team", server_default="Team")
    # Team v2 (0048): the owner's task (the first line of #team) and the models connected on the owner's computer,
    # [{"id", "name", "harness"}]: a proposal may only use these.
    task: Mapped[str | None] = mapped_column(Text, nullable=True)
    models: Mapped[list] = mapped_column(JSONB, default=list, server_default=text("'[]'::jsonb"))
    # 0051: the layout the owner asked for, {"sub_leads", "workers_each", "lead_workers", "gpu"}, or None.
    layout: Mapped[dict | None] = mapped_column(JSONB, nullable=True)
    created_at: Mapped[datetime] = _created()
    stopped_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    # 0050: the Lead's `deliver` calls, [{"label", "path", "note", "size", "ts"}]: the team's results, in order.
    deliverables: Mapped[list] = mapped_column(JSONB, default=list, server_default=text("'[]'::jsonb"))
    # 0059: the GitHub repositories plugged into the team's computers, ["owner/name", ...] (api/github.py). Each
    # computer has them in /home/agent/repos/<name>.
    repos: Mapped[list] = mapped_column(JSONB, default=list, server_default=text("'[]'::jsonb"))
    # 0061: when the owner pressed Stepping away, until I'm back (api/teams.py `set_away`): nobody waits for an answer.
    away_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    # 0062: computers the owner added with Add computers that have not started yet (api/teams.py `add_computers`): the
    # Lead's next proposal of at most this many starts at once.
    extra_computers: Mapped[int] = mapped_column(Integer, default=0, server_default=text("0"))
    # 0063: each Claude Code member may start up to 2 subagents of its own (api/teams.py `set_subagents`).
    subagents: Mapped[bool] = mapped_column(Boolean, default=False, server_default=text("false"))


class TeamMessage(Base):
    """A message in a team: in #team (`to_label` None) or private to one member. `sender` is a member's label or
    "owner". `files`: the names copied into each receiver's /home/agent/files/from-<sender>/."""

    __tablename__ = "team_messages"
    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True)
    team_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("teams.id"), index=True)
    sender: Mapped[str] = mapped_column(String)
    to_label: Mapped[str | None] = mapped_column(String, nullable=True)
    files: Mapped[list] = mapped_column(JSONB, default=list, server_default=text("'[]'::jsonb"))
    mentions: Mapped[list] = mapped_column(JSONB, default=list, server_default=text("'[]'::jsonb"))
    channel: Mapped[str | None] = mapped_column(String, nullable=True)  # 0051: "L1" for #L1, None for #team
    text: Mapped[str] = mapped_column(Text)  # after the columns above: it hides sqlalchemy's text() in this class body
    created_at: Mapped[datetime] = _created()


class TeamReceipt(Base):
    """One receiving run of a team message. `delivered_at` is set when the message reached that run's agent."""

    __tablename__ = "team_receipts"
    __table_args__ = (Index("ix_team_receipts_run_delivered", "run_id", "delivered_at"),)
    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True)
    message_id: Mapped[int] = mapped_column(ForeignKey("team_messages.id"), index=True)
    run_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("runs.id"))
    delivered_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)


class TeamPin(Base):
    """A pin on top of #team (the plan, a worker's task, a decision). The Lead pins and unpins."""

    __tablename__ = "team_pins"
    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True)
    team_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("teams.id"), index=True)
    text: Mapped[str] = mapped_column(Text)
    channel: Mapped[str | None] = mapped_column(String, nullable=True)  # 0051: "L1" for #L1, None for #team
    created_at: Mapped[datetime] = _created()
    removed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)


class TeamProposal(Base):
    """The Lead's proposal of workers (api/teams.py). `status`: pending, accepted (the owner pressed Start workers) or
    replaced (a newer proposal took its place). `workers`: [{"label", "task", "model", "model_name", "job"}], and
    "run_id" once accepted."""

    __tablename__ = "team_proposals"
    id: Mapped[uuid.UUID] = _pk()
    team_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("teams.id"), index=True)
    status: Mapped[str] = mapped_column(String, default="pending", server_default="pending")
    proposer: Mapped[str] = mapped_column(String, default="Lead", server_default="Lead")  # 0051: "Lead" or "L1".."L3"
    note: Mapped[str] = mapped_column(Text, default="", server_default="")
    workers: Mapped[list] = mapped_column(JSONB, default=list, server_default=text("'[]'::jsonb"))
    created_at: Mapped[datetime] = _created()
    decided_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)


class OAuthClient(Base):
    """An OAuth client that registered itself (RFC 7591 dynamic client registration, api/oauth.py): Claude Code, Codex,
    Cursor, VS Code and other MCP clients. Every client is public (no secret): PKCE S256 protects its codes."""

    __tablename__ = "oauth_clients"
    id: Mapped[str] = mapped_column(String, primary_key=True)  # the client_id
    name: Mapped[str] = mapped_column(String, default="", server_default="")
    redirect_uris: Mapped[list] = mapped_column(JSONB, default=list, server_default=text("'[]'::jsonb"))
    created_at: Mapped[datetime] = _created()


class OAuthCode(Base):
    """An authorization code (api/oauth.py). Only its SHA-256 is kept. Single use, 10 minutes. `grant_id` is the grant it
    made, so a second use revokes that grant (OAuth 2.1 4.1.3)."""

    __tablename__ = "oauth_codes"
    id: Mapped[uuid.UUID] = _pk()
    code_hash: Mapped[str] = mapped_column(String, unique=True)
    client_id: Mapped[str] = mapped_column(ForeignKey("oauth_clients.id"), index=True)
    user_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("users.id"), index=True)
    redirect_uri: Mapped[str] = mapped_column(Text)
    code_challenge: Mapped[str] = mapped_column(String)
    scope: Mapped[str] = mapped_column(String, default="", server_default="")
    resource: Mapped[str] = mapped_column(String, default="", server_default="")
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    used_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    grant_id: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True), nullable=True)
    created_at: Mapped[datetime] = _created()


class OAuthGrant(Base):
    """One client's sign-in for one user (api/oauth.py). Its access token is the `api_tokens` row `api_token_id` (named after
    the client, so it shows on the Connect page and is revoked there). A refresh puts a new token hash on that same row.
    The access token itself ends at `access_expires_at` (api/auth_tokens.py); the row ends with the refresh token."""

    __tablename__ = "oauth_grants"
    id: Mapped[uuid.UUID] = _pk()
    api_token_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("api_tokens.id"), unique=True)
    client_id: Mapped[str] = mapped_column(ForeignKey("oauth_clients.id"), index=True)
    user_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("users.id"), index=True)
    access_expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    created_at: Mapped[datetime] = _created()


class OAuthRefreshToken(Base):
    """A refresh token of a grant (api/oauth.py). Only its SHA-256 is kept. Each one is used once: using it gives a new one,
    and a used one presented again revokes the whole grant (OAuth 2.1 4.3.1 rotation with reuse detection)."""

    __tablename__ = "oauth_refresh_tokens"
    id: Mapped[uuid.UUID] = _pk()
    token_hash: Mapped[str] = mapped_column(String, unique=True)
    grant_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("oauth_grants.id"), index=True)
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    used_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    created_at: Mapped[datetime] = _created()


class OAuthDeviceCode(Base):
    """A CLI sign-in by device code (RFC 8628, api/oauth.py). The device code and the user code are kept as SHA-256 only.
    The person approves it on the web app's /device page; the CLI's next poll gets an `api_tokens` token, once."""

    __tablename__ = "oauth_device_codes"
    id: Mapped[uuid.UUID] = _pk()
    device_code_hash: Mapped[str] = mapped_column(String, unique=True)
    user_code_hash: Mapped[str] = mapped_column(String, unique=True)
    client_name: Mapped[str] = mapped_column(String, default="", server_default="")
    user_id: Mapped[uuid.UUID | None] = mapped_column(ForeignKey("users.id"), nullable=True)
    approved_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    denied_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    interval: Mapped[int] = mapped_column(Integer, default=5, server_default="5")
    last_polled_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    used_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    created_at: Mapped[datetime] = _created()


class LocalRequest(Base):
    """Something the web app asks the user's own PC to do (contract C3, api/routes/local.py): install an agent tool,
    start a team's agents, sign in to ScrutifAI's servers. The helper in the `scrutifai up` window claims it, does it
    and reports back. `payload` never holds an API key (api.routes.local.SECRET_KEYS)."""

    __tablename__ = "local_requests"
    __table_args__ = (Index("ix_local_requests_status_created_at", "status", "created_at"),)
    id: Mapped[uuid.UUID] = _pk()
    user_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("users.id"), index=True)
    kind: Mapped[str] = mapped_column(String)
    payload: Mapped[dict] = mapped_column(JSONB, default=dict, server_default=text("'{}'::jsonb"))
    status: Mapped[str] = mapped_column(String, default="queued", server_default="queued")  # queued|running|done|failed
    message: Mapped[str] = mapped_column(Text, default="", server_default="")  # the latest progress line, then the end
    result: Mapped[dict | list | None] = mapped_column(JSONB, nullable=True)  # the handler's data for the page
    created_at: Mapped[datetime] = _created()
    claimed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    # The helper's last sign of life for this request (claim, progress, beat). A running row without a fresh one fails.
    heartbeat_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    finished_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)


class LocalInstall(Base):
    """What an open install remembers about itself (api/local_auth.py): one row, `id` 1. `secret_fingerprint` is an
    HMAC of SCRUTIFAI_LOCAL_TOKEN with its own label, never the secret. The server compares it at each start: after a
    changed secret every API token ends."""

    __tablename__ = "local_install"
    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=False)
    secret_fingerprint: Mapped[str] = mapped_column(String)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), default=func.now(), onupdate=func.now()
    )


class GitHubToken(Base):
    """A user's GitHub access token (api/github.py, 0059): one row per user. `token_enc` is the token encrypted with a
    key made from the install's own secret, never the token itself, so a copy of the database alone does not give it.
    `login` is the GitHub account the token belongs to, as GitHub said when it was saved."""

    __tablename__ = "github_tokens"
    user_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("users.id"), primary_key=True)
    login: Mapped[str] = mapped_column(String)
    account_id: Mapped[int | None] = mapped_column(BigInteger, nullable=True)  # GitHub's number for the account
    token_enc: Mapped[str] = mapped_column(Text)
    created_at: Mapped[datetime] = _created()


class LocalEndedSession(Base):
    """A session of the local owner that was signed out (api/local_auth.py). `id` is the session id in the cookie.
    A cookie that names it is refused. The row is deleted once the cookie's own time is up (`expires_at`)."""

    __tablename__ = "local_ended_sessions"
    id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), primary_key=True)
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
