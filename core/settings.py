from typing import Literal

from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_prefix="SCRUTIFAI_", env_file=".env", extra="ignore")

    database_url: str = "postgresql+asyncpg://scrutifai:scrutifai@localhost:5432/scrutifai"
    test_database_url: str = "postgresql+asyncpg://scrutifai:scrutifai@localhost:5432/scrutifai_test"
    public_url: str = "http://host.docker.internal:8000"
    storage_dir: str = "data/storage"
    storage_backend: str = "local"
    # Prototype only (scripts/proto.ps1): sign in as any email with the X-Dev-User header. An install never sets it.
    dev_auth: bool = False
    # The open edition's one secret, made at install, 32 characters or more (api/local_auth.py): it signs the code of
    # the sign-in link GET /auth/local?code=, the key of the session cookie is made from it, and it is the host
    # helper's Bearer. None: nobody signs in that way.
    local_token: str | None = None
    # Open edition: more names the server answers under, comma separated (SCRUTIFAI_ALLOWED_HOSTS), besides localhost,
    # 127.0.0.1, [::1] and the hosts of web_url and public_url. A Compose install names the server's service here,
    # because the host agent calls it by that name. A request under any other name is refused (api/local_auth.py).
    allowed_hosts: str = ""
    # Where `python -m api` listens. The PC itself only, unless the owner says otherwise. In a container it must be
    # 0.0.0.0, with the port published to 127.0.0.1 only.
    listen_host: str = "127.0.0.1"
    listen_port: int = Field(8000, ge=1, le=65535)
    addon: str | None = None  # SCRUTIFAI_ADDON: the add-on module to load (core/extensions.py); None is the open edition
    journey_ip_header: str = ""  # e.g. X-Forwarded-For when behind a trusted proxy; empty uses the socket address
    host_tokens: dict[str, str] = Field(default_factory=dict)

    # The open edition has no limits of its own (owner 2026-12-22): a computer runs on the owner's machine, so it is
    # not stopped for being idle, has no lifetime, as many run at once as the hosts have slots, a GPU computer needs
    # only a free GPU slot, its saved files have no size limit and a team's calls have no shared limit. The hosted
    # service sets its own values for external_idle_stop, external_max_run_minutes, max_cpu_runs, max_gpu_runs,
    # team_max_gpu, external_gpu, max_output_bytes and team_calls_per_minute (deploy/cloud/install.sh), and
    # hosted/production.py refuses these defaults.
    # Both only read while external_idle_stop is on (owner 2026-12-28). A team in which no computer had a call for
    # idle_warn_minutes shows "Are you still there?" on its page, and is stopped as a whole after idle_minutes
    # (api/teams.py `idle_clock`, worker/reaper.py `stop_idle_teams`). A computer with no team stops after idle_minutes.
    idle_minutes: int = 60
    idle_warn_minutes: int = 30
    # Off: a connected agent's computer (the `external` harness) is never stopped for being idle; the owner ends it.
    # On: a team with no calls on any of its computers for idle_minutes is stopped. One member is never stopped alone.
    external_idle_stop: bool = False
    # Team saving (api/team_continue.py, the open edition): a stopped team's kept files (each computer's home and the
    # shared folder) are removed this many days after its last stop. 0 = kept until the team is deleted.
    keep_days: int = Field(14, ge=0)
    # Agent teams (api/routes/teams.py and the team tools of api/routes/mcp.py). On by default (the open edition);
    # hosted production also sets it explicitly (deploy/cloud/install.sh, checked by hosted/production.py).
    teams_enabled: bool = True
    # The private login window ("Log in to a website" on the team page, api/routes/runs.py). Beta: the page says
    # so. Off (SCRUTIFAI_LOGIN_WINDOW=false): no button, the routes refuse, and agents are not told of it.
    login_window: bool = True
    # Free computers for connected agents (the `external` harness: start_computer, start_team, /v1, team members).
    # The per-user limits are hosted settings (hosted/settings.py).
    external_max_run_minutes: int = Field(0, ge=0)  # the longest one computer may live; 0 = no limit
    external_cpus: float = Field(2.0, gt=0)  # CPU cap of one computer (Docker --cpus), never above the host's count
    external_memory: str = "3g"  # memory cap of one computer (Docker --memory)
    external_pids: int = Field(1024, ge=64)  # process cap of one computer (Docker --pids-limit)
    # On: a connected agent may ask for a GPU computer. It starts only on a host that has GPU slots: with none online
    # the answer is "GPU is not available right now" (api/routes/runs.py). Off: always a CPU computer.
    external_gpu: bool = True
    # When every host slot is taken: "queue" puts the computer in line (it starts when one is free) and says so;
    # "refuse" answers "all computers are busy, try again in a few minutes" and starts nothing.
    external_when_full: Literal["queue", "refuse"] = "queue"
    # Team GPU workers and layouts (docs/superpowers/specs/2026-12-19-team-gpu-and-layouts-design.md): GPU computers per
    # team at once (0 = no team rule: as many as there are free GPU slots), and computers a team may ever have (also
    # capped by the owner's live-computer limit).
    team_max_gpu: int = Field(0, ge=0)
    team_max_seats: int = Field(13, ge=1)
    # The most one computer's saved files may take (its outputs at the stop and at Save files now): files past it
    # are skipped. 0 = no limit. A storage quota (core/extensions.py StoragePolicy) applies as well when there is one.
    max_output_bytes: int = Field(0, ge=0)
    # MCP calls a minute for all team members of one token together (api/routes/mcp.py). 0 = no shared limit. Each
    # member's own limit (RATE_PER_MIN there) always applies.
    team_calls_per_minute: int = Field(0, ge=0)
    proxy_rate_per_min: int = 600
    # A host offline this long loses its runs. Long enough for a host to ride out a few minutes of lost internet
    # (ws-l), like the model pause (host_agent/supervisor.py MODEL_PAUSE_SECONDS).
    host_lost_seconds: int = 300
    reaper_enabled: bool = True
    # Live runs allowed at once across all hosts. A run that would go over waits in line. Each host's own total_slots
    # and gpu_slots always apply. 0 = no cap besides those slots.
    max_cpu_runs: int = Field(0, ge=0)
    max_gpu_runs: int = Field(0, ge=0)
    queue_enabled: bool = True  # the loop that starts waiting runs
    # The community list: programs for the computers made by other people, one JSON file the API reads and the
    # Community page shows (api/community_packs.py). Nothing from it is installed by the server: the open edition's own
    # PC does that. An empty value (SCRUTIFAI_COMMUNITY_PACKS_URL=) turns the list off.
    community_packs_url: str = "https://raw.githubusercontent.com/scrutifai/packs/main/index.json"

    file_link_secret: str | None = None
    web_url: str = "http://localhost:5173"
    s3_endpoint: str | None = None
    s3_bucket: str | None = None
    s3_access_key: str | None = None
    s3_secret_key: str | None = None
    s3_region: str = "auto"


settings = Settings()
