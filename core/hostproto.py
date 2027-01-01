"""Messages between a host agent and the control plane, sent as JSON text over one websocket.

Every message carries a `type` field. `parse` turns a JSON text into the matching model.
"""

from typing import Annotated, Literal

from pydantic import BaseModel, Field, TypeAdapter

# -- host -> control plane ---------------------------------------------------------------------------


class Hello(BaseModel):
    type: Literal["hello"] = "hello"
    host: str
    token: str
    total_slots: int
    gpu_slots: int
    active_runs: list[str] = []


class RunStatus(BaseModel):
    type: Literal["run_status"] = "run_status"
    run_id: str
    status: Literal["running", "done", "failed"]
    reason: str | None = None


class RunEventMsg(BaseModel):
    type: Literal["run_event"] = "run_event"
    run_id: str
    kind: str
    payload: dict = {}


class Reply(BaseModel):
    type: Literal["reply"] = "reply"
    req_id: str
    ok: bool
    error: str | None = None
    data: dict | None = None  # a RunExec's result. Every other command replies with none


class OpenFile(BaseModel):
    """A file an app had open on the desktop when the session ended. `path` is relative to /home/agent."""

    app: str  # an APPS key
    path: str
    title: str = ""  # the window title it was found by


class SnapshotManifest(BaseModel):
    """What a session snapshot holds besides the archive of /home/agent. The host's uploader fills the size and
    sha256 of the compressed archive."""

    run_id: str
    sessions: dict[str, str]  # "executor" (and "orchestrator" with two models) -> the harness session id
    open_files: list[OpenFile]
    harness_version: str
    size_bytes: int = 0
    sha256: str = ""


# -- control plane -> host ---------------------------------------------------------------------------


class ResumeInfo(BaseModel):
    """A run that continues an ended one: the host restores that run's snapshot before the harness starts."""

    sessions: dict[str, str] = {}  # the saved harness session ids, as in SnapshotManifest
    open_files: list[OpenFile] = []
    text: str  # the first prompt
    fallback_summary: str = ""  # the end of the earlier chat, for a new agent when the sessions cannot be restored


class StartRun(BaseModel):
    type: Literal["start_run"] = "start_run"
    req_id: str
    run_id: str
    config: dict
    task_text: str
    gateway_url: str
    gateway_token: str
    files: list[str] = []  # the user's file paths to put under /home/agent/files before the harness starts
    # The most the run's saved files may take: the API's cap, or the owner's remaining storage when that is less.
    # Files past it are skipped. None: no limit (0 is a limit: no storage left).
    output_limit_bytes: int | None
    # The most the run's snapshot may take once compressed. 0: the end of the run saves no snapshot.
    snapshot_max_bytes: int = 0
    resume: ResumeInfo | None = None  # set when this run continues an ended one
    max_minutes: int | None = None  # this run's own time limit, told to the agent. None: the usual one
    # An agent team (api/teams.py): the team's id, so the host mounts the team's shared volume at /home/agent/team, and
    # whether this run is the team's Lead, whose outputs keep that folder under team/ when it stops.
    team_id: str | None = None
    team_lead: bool = False
    # Caps for a free computer (core/abuse.py): Docker --cpus, --memory and --pids-limit, each only ever lowering the
    # hardware profile's own. None: the profile's caps. An older host agent ignores them, so hosts must be updated.
    cpus: float | None = None
    memory: str | None = None
    pids_limit: int | None = None
    # Team saving (api/team_continue.py, the open edition only): /home/agent is a named Docker volume of this run's own,
    # and the team's shared folder is a volume too, both kept until the team is deleted (KeptFiles "remove"). A team
    # that stopped, however it stopped, starts again with the same run ids and finds its files. False: /home/agent is a
    # tmpfs and goes with the container, as before.
    keep_home: bool = False


class SendMessage(BaseModel):
    type: Literal["send_message"] = "send_message"
    req_id: str
    run_id: str
    text: str


class AddFiles(BaseModel):
    """The user's files to put under /home/agent/files while the run is going. The agent is told they are there."""

    type: Literal["add_files"] = "add_files"
    req_id: str
    run_id: str
    files: list[str]


class TakeControl(BaseModel):
    type: Literal["take_control"] = "take_control"
    req_id: str
    run_id: str
    # True: the user is about to type a password. The recorder stops and nothing typed is logged, and the
    # host sends `recording_paused` before `control_ready`.
    private: bool = False


class PasswordPause(BaseModel):
    """Switch a takeover that already started to private: stop the input log and the recorder, then send
    `recording_paused`. The hand back that ends the takeover starts the recorder again."""

    type: Literal["password_pause"] = "password_pause"
    req_id: str
    run_id: str


class LoginWindow(BaseModel):
    """The private login window (images/linux-desktop-v1/login.py): a browser on its own screen, run by its own Linux
    user, where the owner signs in to a website and the agent sees nothing. "open": show `url` there and take the
    agent's window on it away. "share": give the agent that window (the owner pressed Done). "cancel": share again what
    was shared before, else end the browser. The host replies when it is done; for "cancel" `Reply.data` is {"shared":
    bool}. An older host agent answers "bad message", an older computer image is refused."""

    type: Literal["login_window"] = "login_window"
    req_id: str
    run_id: str
    action: Literal["open", "share", "cancel"]
    url: str = ""  # "open" only


class HandBack(BaseModel):
    type: Literal["hand_back"] = "hand_back"
    req_id: str
    run_id: str
    note: str | None = None


class StopRun(BaseModel):
    type: Literal["stop_run"] = "stop_run"
    req_id: str
    run_id: str
    reason: str


class HoldRun(BaseModel):
    """Out of credit: interrupt and freeze the agent and end any takeover. The desktop stays up."""

    type: Literal["hold_run"] = "hold_run"
    req_id: str
    run_id: str


class ReleaseRun(BaseModel):
    """End a hold: thaw the agent and send it `text` (carry on after a top-up, or save its work)."""

    type: Literal["release_run"] = "release_run"
    req_id: str
    run_id: str
    text: str


class RetryModel(BaseModel):
    type: Literal["retry_model"] = "retry_model"
    req_id: str
    run_id: str


class RunExec(BaseModel):
    """For the Claude Code connector (api/routes/mcp.py): run one shell command (`command`, as the desktop user in
    /home/agent) or one desktop tool (`tool` with `arguments`, through /opt/desk/desktop_mcp.py) in a live run, within
    `timeout_s`. The host replies when it is done, with the result in `Reply.data`.

    `stdin` (a shell command only): text the command reads from its standard input, for a secret that must be in no
    command line (api/github.py: the owner's GitHub token for a credential file). The host passes it to the exec's
    input and nowhere else, and the reply carries the exit code with no output. A host agent from before this field
    ignores it and runs the command with no input: the command must notice that itself."""

    type: Literal["run_exec"] = "run_exec"
    req_id: str
    run_id: str
    kind: Literal["shell", "desktop"]
    command: str = ""
    tool: str = ""
    arguments: dict = {}
    timeout_s: int = 30
    stdin: str | None = None


class SaveFiles(BaseModel):
    """Save now (a team's owner pressed Save files now): copy the run's /home/agent/output (and a team Lead's shared
    folder, under team/) to storage as `live_copy` files while the run goes on, as the stop does for `output`. The host
    replies once it is queued and sends a `files_saved` run event when the copy is done. The stop-time save is
    untouched: it still writes the `output` files."""

    type: Literal["save_files"] = "save_files"
    req_id: str
    run_id: str


class SaveFile(BaseModel):
    """One file of Save now (a team's download of a live file too big for the exec, api/teams.py download_file): copy
    `path` to storage as one `live_copy` file, under the name Save files now gives it (`x` for /home/agent/output/x,
    `team/x` for a team Lead's /home/agent/team/x), within the same storage cap. It replaces that file's copy only: the
    run's other copies, and a whole SaveFiles going at the same time, are left alone, and it sends no `files_saved`.
    The host replies once the file is queued and sends a `file_saved` run event, {"path": name, "bytes"} or {"path":
    name, "error"}, when it is done. A type of its own, so a host from before it answers "bad message" instead of
    copying everything."""

    type: Literal["save_file"] = "save_file"
    req_id: str
    run_id: str
    path: str  # an absolute path on the computer


class KeptFiles(BaseModel):
    """Team saving (api/team_continue.py): the volumes this host keeps for teams (StartRun.keep_home). `action`
    "list": `Reply.data` is {"teams": {team id: {"shared": bytes or None, "homes": {run id: bytes or None}}}} for
    `team_id`, or for every team when it is None (None for a size Docker could not tell). "remove": delete the kept
    volumes of `team_id`; `Reply.data` is {"removed": [volume names]}. A volume a computer still uses is an error. A
    host from before this message answers "bad message"."""

    type: Literal["kept_files"] = "kept_files"
    req_id: str
    action: Literal["list", "remove"]
    team_id: str | None = None


class SaveKept(BaseModel):
    """Team saving (api/team_continue.py `save_kept`): save the files of a kept run that ended without a clean stop
    (the PC or Docker was closed), from its kept home volume: its /home/agent/output and, for the team's Lead
    (`team_lead`), the team's shared volume under team/, as `output` files, as the stop would have saved them. The run
    must not be running on this host. The host replies once the copy is queued ("not kept" when it keeps no home for
    the run) and sends a `kept_saved` run event when it is done: {"files", "bytes", "skipped", "renamed"} or
    {"error"}. A host from before this message answers "bad message"."""

    type: Literal["save_kept"] = "save_kept"
    req_id: str
    run_id: str
    team_id: str
    team_lead: bool = False
    output_limit_bytes: int | None = None


class OpenTunnel(BaseModel):
    type: Literal["open_tunnel"] = "open_tunnel"
    req_id: str
    run_id: str
    tunnel_id: str
    # "login": the private login window's own screen. Only asked for after a LoginWindow "open" succeeded, so a host
    # from before this field, which would answer with the agent's desktop, never gets it.
    screen: Literal["desktop", "login"] = "desktop"


Message = Annotated[
    Hello
    | RunStatus
    | RunEventMsg
    | Reply
    | StartRun
    | SendMessage
    | AddFiles
    | TakeControl
    | PasswordPause
    | LoginWindow
    | HandBack
    | StopRun
    | HoldRun
    | ReleaseRun
    | RetryModel
    | RunExec
    | SaveFiles
    | SaveFile
    | KeptFiles
    | SaveKept
    | OpenTunnel,
    Field(discriminator="type"),
]

_ADAPTER = TypeAdapter(Message)


def parse(text: str | bytes) -> BaseModel:
    """Parse one JSON message of any type. Raises pydantic.ValidationError on bad input."""
    return _ADAPTER.validate_json(text)
