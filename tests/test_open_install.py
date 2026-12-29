"""The open edition's install files (deploy/open, docs/install.md): what must stay true of the Compose file and the
server image for an install on the user's own PC to be safe and to start."""

import re
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[1]
OPEN = ROOT / "deploy" / "open"
COMPOSE_TEXT = (OPEN / "docker-compose.yml").read_text(encoding="utf-8")
COMPOSE = yaml.safe_load(COMPOSE_TEXT)
SERVICES = COMPOSE["services"]
DOCKERFILE = (OPEN / "Dockerfile.server").read_text(encoding="utf-8")


def _env(service: str) -> dict:
    return SERVICES[service]["environment"]


def test_the_services_are_the_five_parts():
    assert set(SERVICES) == {"postgres", "server", "worker", "host-agent", "egress"}


def test_only_the_server_is_published_and_only_on_this_pc():
    published = {name: s["ports"] for name, s in SERVICES.items() if s.get("ports")}
    assert list(published) == ["server"]
    assert published["server"] == ["127.0.0.1:${SCRUTIFAI_PORT:-8642}:8000"]


def test_the_database_and_the_host_agent_have_no_way_out():
    assert COMPOSE["networks"]["backend"] == {"internal": True}
    assert SERVICES["postgres"]["networks"] == ["backend"]
    assert SERVICES["host-agent"]["networks"] == ["backend"]
    assert SERVICES["worker"]["networks"] == ["backend"]
    # The egress proxy is the computers' way out, and is on no network with the database or the server.
    assert SERVICES["egress"]["networks"] == ["egress"]


def test_it_is_the_open_edition_with_the_local_sign_in_only():
    """Contract C1: no add-on. Contract C2: the local token. The prototype's header sign-in is never on."""
    for service in ("server", "worker"):
        env = _env(service)
        assert "SCRUTIFAI_ADDON" not in env
        assert "SCRUTIFAI_DEV_AUTH" not in env
    assert _env("server")["SCRUTIFAI_LOCAL_TOKEN"].startswith("${SCRUTIFAI_LOCAL_TOKEN:?")
    assert "DEV_AUTH" not in COMPOSE_TEXT


def test_a_team_may_be_as_big_as_the_biggest_team_there_is():
    """On the user's own PC nothing but the PC's slots limits a team: the setting is the full tree with the
    experimental group Leads (api/teams.py), and a line in the .env file makes it smaller. A team without that choice
    is at most the full tree with two levels of Leads, whatever the setting (api.teams.owner_seats)."""
    from api import teams

    assert teams.layout_size({k: teams.GROUP_MAX for k in teams.LAYOUT_KEYS}) == 16 == teams.TREE_MAX
    full = teams.layout_size({k: teams.GROUP_MAX for k in (*teams.LAYOUT_KEYS, *teams.DEEP_KEYS)})
    assert full == 52 == teams.DEEP_MAX
    for service in ("server", "worker"):
        assert _env(service)["SCRUTIFAI_TEAM_MAX_SEATS"] == f"${{SCRUTIFAI_TEAM_MAX_SEATS:-{full}}}"
        # The computers this PC runs at once: no team has more (api.teams.pc_computers).
        assert _env(service)["SCRUTIFAI_MAX_CPU_RUNS"] == "${SCRUTIFAI_SLOTS:-1}"


def test_the_worker_does_not_get_the_secrets_only_the_server_uses():
    env = _env("worker")
    assert "SCRUTIFAI_LOCAL_TOKEN" not in env
    assert "SCRUTIFAI_HOST_TOKENS" not in env
    # Only the API signs and checks links to saved files (api/file_links.py).
    assert "SCRUTIFAI_FILE_LINK_SECRET" not in env
    assert _env("server")["SCRUTIFAI_FILE_LINK_SECRET"].startswith("${SCRUTIFAI_FILE_LINK_SECRET:?")
    # What both need is the same for both.
    for name in ("SCRUTIFAI_DATABASE_URL", "SCRUTIFAI_WEB_URL", "SCRUTIFAI_STORAGE_DIR"):
        assert env[name] == _env("server")[name], name


def test_the_server_knows_its_address_and_the_names_it_may_be_called_by():
    """The server refuses a request whose Host is not this PC, the web address, or a name in the allowed list."""
    env = _env("server")
    assert env["SCRUTIFAI_WEB_URL"] == "${SCRUTIFAI_WEB_URL:-http://127.0.0.1:${SCRUTIFAI_PORT:-8642}}"
    assert env["SCRUTIFAI_ALLOWED_HOSTS"] == "${SCRUTIFAI_ALLOWED_HOSTS:-server}"
    # The one caller inside Docker is the host agent, and it uses that name. The health check uses 127.0.0.1.
    assert _env("host-agent")["CONTROL_URL"] == "ws://server:8000"
    assert "http://127.0.0.1:8000/health" in " ".join(SERVICES["server"]["healthcheck"]["test"])
    example = (OPEN / ".env.example").read_text(encoding="utf-8")
    assert re.search(r"^SCRUTIFAI_ALLOWED_HOSTS=server$", example, re.M)


def test_only_the_host_agent_holds_dockers_control_socket_and_no_service_has_extra_powers():
    for name, service in SERVICES.items():
        mounts = [str(v) for v in service.get("volumes", [])]
        assert any("docker.sock" in m for m in mounts) == (name == "host-agent"), name
        assert not service.get("privileged"), name
        assert "network_mode" not in service, name
        for key in ("cap_add", "pid", "ipc", "devices", "security_opt"):
            assert key not in service, (name, key)
        assert service["restart"] == "unless-stopped", name
    # Only two folders come from the PC's own files, both read-only: the proxy's certificate folder, and one empty
    # folder for the host agent, which reads the free space of the PC's drive from it (team saving).
    binds = {name: [v for v in s.get("volumes", []) if str(v).startswith((".", "/", "~"))] for name, s in SERVICES.items()}
    assert binds["egress"] == ["./certs:/certs:ro"]
    assert binds["host-agent"] == ["/var/run/docker.sock:/var/run/docker.sock", "./disk:/pc-disk:ro"]
    assert not any(v for name, v in binds.items() if name not in ("egress", "host-agent"))


def test_no_secret_has_a_default():
    for name in ("SCRUTIFAI_DB_PASSWORD", "SCRUTIFAI_LOCAL_TOKEN", "SCRUTIFAI_HOST_TOKEN", "SCRUTIFAI_FILE_LINK_SECRET"):
        assert f"${{{name}:?" in COMPOSE_TEXT, name
        assert f"${{{name}:-" not in COMPOSE_TEXT, name
    example = (OPEN / ".env.example").read_text(encoding="utf-8")
    for name in ("SCRUTIFAI_DB_PASSWORD", "SCRUTIFAI_LOCAL_TOKEN", "SCRUTIFAI_HOST_TOKEN", "SCRUTIFAI_FILE_LINK_SECRET"):
        assert re.search(rf"^{name}=$", example, re.M), name


def test_the_host_agent_runs_this_installs_computers_under_its_own_names():
    env = _env("host-agent")
    assert env["CONTROL_URL"] == "ws://server:8000"
    assert env["HOST_NAME"] == "local"
    assert '"local"' in _env("server")["SCRUTIFAI_HOST_TOKENS"]
    assert env["TOTAL_SLOTS"] == "${SCRUTIFAI_SLOTS:-1}"
    assert env["SCRUTIFAI_DESKTOP_IMAGE"] == "${SCRUTIFAI_DESKTOP_IMAGE:-scrutifai-desktop:local}"
    assert env["SCRUTIFAI_RUN_LABEL"] == "${SCRUTIFAI_RUN_LABEL:-scrutifai.local.run}"
    assert env["SCRUTIFAI_RUN_NAME_PREFIX"] == "${SCRUTIFAI_PROJECT:-scrutifai-local}-"
    # The host agent joins these two containers to each computer's network by name.
    assert env["SCRUTIFAI_EGRESS_CONTAINER"] == SERVICES["egress"]["container_name"]
    assert env["SCRUTIFAI_HOST_AGENT_CONTAINER"] == SERVICES["host-agent"]["container_name"]
    assert "/var/run/docker.sock:/var/run/docker.sock" in SERVICES["host-agent"]["volumes"]
    # On the user's own PC a computer may run programs from its home folder (the host agent reads this once T1 is in).
    assert env["SCRUTIFAI_RUN_NOEXEC"] == "0"


def test_the_host_agent_is_the_servers_image_unless_it_is_named_itself():
    # A server image named in .env is the host agent's image too: `up` checks that name for both.
    assert SERVICES["host-agent"]["image"] == "${SCRUTIFAI_HOST_AGENT_IMAGE:-${SCRUTIFAI_SERVER_IMAGE:-scrutifai-server:open-dev}}"
    assert SERVICES["server"]["image"] == SERVICES["worker"]["image"] == "${SCRUTIFAI_SERVER_IMAGE:-scrutifai-server:open-dev}"


def test_the_database_and_the_saved_files_are_volumes():
    assert "db:/var/lib/postgresql/data" in SERVICES["postgres"]["volumes"]
    for service in ("server", "worker"):
        assert "files:/data/storage" in SERVICES[service]["volumes"]
        assert _env(service)["SCRUTIFAI_STORAGE_DIR"] == "/data/storage"
    assert {"db", "files"} <= set(COMPOSE["volumes"])


def test_the_proxy_keeps_its_list_of_harmful_packages():
    """proxy/Dockerfile: the proxy refuses package downloads until it has the list (MALICIOUS_INDEX in /data). In a
    volume the list is there at once after a restart. Without one every start would download it again."""
    assert "egress-data:/data" in SERVICES["egress"]["volumes"]
    assert "egress-data" in COMPOSE["volumes"]
    assert "MALICIOUS_INDEX=/data/" in (ROOT / "proxy" / "Dockerfile").read_text(encoding="utf-8")


def test_the_server_image_migrates_then_serves_the_api_and_the_web_app():
    cmd = DOCKERFILE.strip().splitlines()[-1]
    assert cmd.startswith("CMD ")
    assert "alembic -c db/alembic.ini upgrade head && exec uvicorn api.site:app" in cmd
    # The sign-in link carries a code that signs the owner in: it must never reach the container log.
    assert "--no-access-log" in cmd
    assert "SCRUTIFAI_WEB_DIST=/app/web/dist" in DOCKERFILE


def test_the_server_image_carries_what_the_api_reads_from_the_repo():
    from api.routes import mcp

    rel = mcp.DESKTOP_MCP_PATH.relative_to(ROOT).as_posix()
    assert f"COPY {rel} {rel}" in DOCKERFILE
    allowed = (OPEN / "Dockerfile.server.dockerignore").read_text(encoding="utf-8").split()
    assert f"!{rel}" in allowed
    for folder in ("api", "core", "db", "worker", "host_agent"):
        assert f"COPY {folder} {folder}" in DOCKERFILE
        assert f"!{folder}" in allowed


def test_the_server_image_carries_the_files_of_voice_mode():
    """Voice mode listens and speaks in the browser with files of this install's own server, so no voice leaves the PC."""
    allowed = (OPEN / "Dockerfile.server.dockerignore").read_text(encoding="utf-8").split()
    assert "!deploy/open/voice_files.py" in allowed
    assert "python voice_files.py voice-files.json /voice-files" in DOCKERFILE
    assert "COPY --from=voice /voice-files web/dist/voice-files" in DOCKERFILE
    assert "voice-files-server" not in DOCKERFILE and "VITE_LISTENER" not in DOCKERFILE  # the hosted service's


def test_the_server_image_does_not_run_as_root():
    assert re.search(r"^USER scrutifai$", DOCKERFILE, re.M)
    assert SERVICES["host-agent"]["user"] == "0:0"  # only the part that holds Docker's control socket
    assert "user" not in SERVICES["server"] and "user" not in SERVICES["worker"]


def test_the_published_images_say_what_they_are_and_not_what_they_are_built_on():
    """An image keeps the labels of the image it starts from unless it sets its own. With the base's source label a
    registry files the image under that project, and GitHub's refuses the upload."""
    for path, title, licence in (
        (OPEN / "Dockerfile.server", "ScrutifAI server", "AGPL-3.0-only"),
        (ROOT / "proxy" / "Dockerfile", "ScrutifAI network filter", "AGPL-3.0-only AND MIT"),
    ):
        last_stage = re.split(r"^FROM .*$", path.read_text(encoding="utf-8"), flags=re.M)[-1]
        labels = dict(re.findall(r'(org\.opencontainers\.image\.\w+)="([^"]*)"', last_stage))
        assert labels["org.opencontainers.image.title"] == title, path
        assert labels["org.opencontainers.image.source"] == "https://github.com/scrutifai/scrutifai", path
        assert labels["org.opencontainers.image.licenses"] == licence, path
        # the base image's own facts are cleared, not kept
        for name in ("version", "revision", "created"):
            assert labels[f"org.opencontainers.image.{name}"] == "", (path, name)


def test_the_team_saving_settings_reach_the_services_that_read_them():
    """SCRUTIFAI_KEEP_DAYS is the server's (its reaper loop ends kept files), SCRUTIFAI_MIN_FREE_GB the host agent's
    (it refuses a start on a nearly full disk). Both have a default, so an install from before them starts."""
    assert _env("server")["SCRUTIFAI_KEEP_DAYS"] == "${SCRUTIFAI_KEEP_DAYS:-14}"
    assert _env("worker")["SCRUTIFAI_KEEP_DAYS"] == "${SCRUTIFAI_KEEP_DAYS:-14}"
    assert _env("host-agent")["SCRUTIFAI_MIN_FREE_GB"] == "${SCRUTIFAI_MIN_FREE_GB:-5}"
    example = (OPEN / ".env.example").read_text(encoding="utf-8")
    for line in ("# SCRUTIFAI_KEEP_DAYS=14", "# SCRUTIFAI_MIN_FREE_GB=5", "# SCRUTIFAI_EXTERNAL_IDLE_STOP=false",
                 "# SCRUTIFAI_IDLE_MINUTES=60"):
        assert re.search(rf"^{re.escape(line)}$", example, re.M), line


def test_the_community_list_setting_reaches_the_server_and_an_empty_value_turns_the_list_off():
    """Only the API reads the community list (api/community_packs.py), so only the server gets the setting. An empty
    value in the .env file turns the list off, so it must reach the server as empty: the default is for a missing
    line only ("-"). With ":-" Compose would put the default back in place of the empty value."""
    from core.settings import Settings

    default = Settings.model_fields["community_packs_url"].default
    assert default == "https://raw.githubusercontent.com/scrutifai/packs/main/index.json"
    assert _env("server")["SCRUTIFAI_COMMUNITY_PACKS_URL"] == f"${{SCRUTIFAI_COMMUNITY_PACKS_URL-{default}}}"
    for service in ("worker", "host-agent", "egress"):
        assert "SCRUTIFAI_COMMUNITY_PACKS_URL" not in _env(service), service
    example = (OPEN / ".env.example").read_text(encoding="utf-8")
    assert re.search(rf"^# SCRUTIFAI_COMMUNITY_PACKS_URL={re.escape(default)}$", example, re.M)
    assert re.search(r"^# .*empty value turns the list off.*\n# SCRUTIFAI_COMMUNITY_PACKS_URL=", example, re.M)  # one line says how


def test_the_host_agent_can_read_the_free_space_of_the_pcs_own_drive():
    """Docker Desktop keeps Docker's disk in a file on the PC's drive, and that disk can say it has more room than the
    drive has. So the host agent also gets one empty folder of the PC, read-only, to read the drive's free space
    from (host_agent/main.py `docker_disk_free`). Never the certificate folder: its key is not the host agent's."""
    mounts = SERVICES["host-agent"]["volumes"]
    assert "./disk:/pc-disk:ro" in mounts
    assert not any("certs" in m for m in mounts)
    assert sorted(mounts) == sorted(["/var/run/docker.sock:/var/run/docker.sock", "snapshot-spool:/spool", "./disk:/pc-disk:ro"])
    assert re.search(r"^\s*# .*free space.*\n\s*- \./disk:/pc-disk:ro$", COMPOSE_TEXT, re.M)  # one line says why


def test_the_proxy_leaves_no_unnamed_volume_behind():
    """The proxy's image declares a volume at its settings folder. With nothing mounted there, Docker makes a new
    unnamed volume at every start and never removes it. The folder holds nothing that must outlive a start (the
    certificate is copied in from /certs each time, proxy/Dockerfile), so it is a small memory folder of the
    proxy's own user (uid 1000 in the image)."""
    egress = SERVICES["egress"]
    assert egress["tmpfs"] == ["/home/mitmproxy/.mitmproxy:size=8m,uid=1000,gid=1000,mode=0700"]
    assert not any(".mitmproxy" in v for v in egress["volumes"])
    assert "./certs:/certs:ro" in egress["volumes"]
    dockerfile = (ROOT / "proxy" / "Dockerfile").read_text(encoding="utf-8")
    assert "conf=/home/mitmproxy/.mitmproxy" in dockerfile and 'cp /certs/mitmproxy-ca.pem /certs/mitmproxy-ca-cert.pem "$conf/"' in dockerfile
