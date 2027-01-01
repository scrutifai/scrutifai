"""SECURITY.md at the repository root (spec 6.3, S8 and S9): what an install exposes, the Docker control socket,
and a private address for reports."""

from pathlib import Path

DOC = Path(__file__).resolve().parents[1] / "SECURITY.md"


def test_security_md_says_what_the_spec_asks():
    text = DOC.read_text(encoding="utf-8")
    low = text.lower()
    assert "127.0.0.1" in text  # S2: what is exposed
    assert "docker.sock" in text and "full control of docker" in low  # S8
    assert "support@scrutifai.com" in text and "public issue" in low  # S9: reports stay private
    assert "SCRUTIFAI_LOCAL_TOKEN" in text and "SCRUTIFAI_DEV_AUTH" in text
    # short: 800 before the section on agents that run on this computer, 900 before it named the sign-in to the servers,
    # 925 before it named the sign-in window and opencode's model list,
    # 1000 before it named Windows' own programs by full path and the Gemini agent's own folder,
    # 1050 before it named the tokens of the AI tools ScrutifAI is added to and the folder of ScrutifAI's own window,
    # 1125 before it said who can read a command line, how long a token lasts and which tokens an add ends,
    # 1260 before it named the tools that need a token first, what to do when a token has run out, a PC's own
    # record of command lines, and the two settings that change where ScrutifAI's parts are downloaded from,
    # 1360 before it said where npm looks for programs first when `npx scrutifai up` is typed on Windows (RF-1c),
    # 1400 before it said that package downloads are checked against the OpenSSF list of harmful packages,
    # 1450 before it said where a pasted GitHub token is kept and who can read it,
    # 1550 before it said where Open folder writes, where it fetches from and that it only opens a folder
    assert "SCRUTIFAI_REGISTRY" in text and "SCRUTIFAI_VERSION" in text
    assert "OpenSSF" in text
    assert "GitHub access token" in text and "Contents permission" in text
    assert "only into the folder `ScrutifAI` in your home folder" in text and "only ever opens a folder" in low
    assert len(text.split()) < 1625


def test_security_md_names_every_way_in():
    text = DOC.read_text(encoding="utf-8")
    low = text.lower()
    assert "one time" in low and "five minutes" in low and "not in the link" in low  # the sign-in link (S3)
    assert "never after scrutifai restarts" in low  # L2: a restart forgets the used links, so it ends them all
    assert "?token=" not in text  # the link no longer holds the secret
    assert "npx scrutifai open" in text and "npx scrutifai start" in text and "scrutifai status" not in text
    assert "SCRUTIFAI_ALLOWED_HOSTS" in text and "SCRUTIFAI_WEB_URL" in text  # the Host rule (S5)
    assert "agent computers and teams" in low  # what a scr_ token can do
    assert "SCRUTIFAI_HOST_TOKEN" in text and "SCRUTIFAI_FILE_LINK_SECRET" in text  # the two other ways in
    # L3: signing out ends the session on the server, a copy of the cookie included
    assert "ends that browser's session on the server" in low and "a copy of its cookie stops working" in low
    # L1: a changed secret ends the tokens too
    assert "changing the secret" in low and "every old sign-in link and token (`scr_...`) stops working" in low
    assert "whatever its port" in low  # the cookie and other local web servers


def test_security_md_says_what_the_helper_and_the_agents_can_reach():
    text = DOC.read_text(encoding="utf-8")
    low = " ".join(text.lower().split())
    assert "requests the signed-in owner makes" in low  # whom the window on this computer acts for
    assert "from npm" in low and "~/.scrutifai/agents" in text and "exact version" in low  # what it installs, and where
    assert "~/.scrutifai/agents/keys.json" in text and "not in the database" in low  # where an API key is kept
    # NF1: an agent on this computer can read that file
    assert (
        "agents that run on this computer can read files on this computer, a chatgpt (codex) agent included. "
        "so a saved api key is only as private as the team is trusted." in low
    )
    assert '"This PC"' in text and '"Agents on this PC"' in text and "revoke" in low  # the tokens made without a step



def test_security_md_names_the_sign_in_to_the_servers():
    text = DOC.read_text(encoding="utf-8")
    low = " ".join(text.lower().split())
    # J-4: the fourth thing the window on this computer does for the app
    assert "start a team's agents, sign in to scrutifai's servers" in low
    # when, and what is sent: only on the owner's press of Connect on the More computers page
    assert "it signs in to scrutifai's servers only when you press connect on the more computers page" in low
    assert "the servers then get only what you and your agents do with the computers there" in low
    # where the servers' token is kept
    assert "their token is kept in `~/.scrutifai/config.json` and in your ai tools' settings" in low


def test_security_md_names_the_tokens_of_added_tools_and_the_app_window():
    text = DOC.read_text(encoding="utf-8")
    low = " ".join(text.lower().split())
    # the fifth thing the window on this computer does for the app
    assert "sign in to scrutifai's servers, add scrutifai to one of your ai tools" in low
    # what such a tool then holds, where, and how to end it
    assert "an ai tool you add scrutifai to holds a token for this computer in its own config file" in low
    # X1: the name only this path makes, and what is ended when a tool is added again
    assert 'named like "codex (added by scrutifai)"' in low and "`npx scrutifai connect`" in text
    # Y4 d (R7-2): the name is all the server goes by, so a token typed under that exact name is ended too
    assert "adding the tool again ends the older tokens of that exact name, also one you typed under that name yourself" in low
    assert "tokens with any other name are never ended" in low
    assert "a token you named yourself is never ended" not in low
    # X11: which token `connect` gives, and how long a token lasts
    assert 'the token this command saved for this computer (named "this pc")' in low
    # Y4 a: only three tools have a sign-in of their own. The others get a step to do first
    assert "when it has saved none, claude code, codex and vs code sign in by themselves" in low
    assert "claude desktop, gemini cli, cursor and windsurf need a token first: the command says how to get one" in low
    # Y4 b: `connect` writes the saved token as it is. A new one is made when ScrutifAI starts
    assert "a token lasts 90 days. after that, or after you revoke it, press add again, or start scrutifai again and then run `npx scrutifai connect`" in low
    assert "both are listed on the connect page with revoke" in low


def test_connect_md_and_the_help_say_the_same_about_tokens():
    root = DOC.parent
    low = " ".join((root / "docs" / "connect.md").read_text(encoding="utf-8").lower().split())
    assert "claude code, codex and vs code sign in by themselves the first time" in low
    assert "claude desktop, gemini cli, cursor and windsurf need a token first" in low
    assert "after that, or after the token is revoked, start scrutifai again, then run `npx scrutifai connect`" in low
    assert "ends the older tokens of that exact name, also one you typed under that name yourself" in low
    assert "run `npx scrutifai connect` again after that" not in low
    cli_help = " ".join((root / "cli" / "src" / "index.ts").read_text(encoding="utf-8").split())
    assert "A token lasts 90 days: start ScrutifAI again after that, then run connect." in cli_help
    assert "run connect again after that" not in cli_help


def test_security_md_says_who_can_read_a_command_line():
    text = DOC.read_text(encoding="utf-8")
    low = " ".join(text.lower().split())
    # X2: the two tools that get their token through their own command
    assert "claude code and vs code get their token on their own command line" in low
    assert "on windows another program of the same user can read a command line for the moment it runs" in low
    # Y4 e: a PC that records command lines keeps it for longer than that moment
    assert "a pc set to record command lines keeps it in that record" in low
    assert "on linux and mac every user of the computer can, so there these two tools get no token and sign in by themselves" in low
    # R6-10: the one-time sign-in link is on a command line too
    assert "the sign-in link is on the command line of the browser or window that opens it" in low
    # Y4 c: on Mac too, as the line about the two tools says
    assert "on linux and mac, another user of the computer could read it there and use it first" in low
    # RF-1c: a typed start on a Windows PC with more than one user. npm's lookups come before ScrutifAI's own code
    assert "on windows, any user of the computer can make a folder `c:\\node_modules`" in low
    assert "when you type `npx scrutifai start`, npm looks for programs there first, before any of scrutifai's own code runs" in low
    # ScrutifAI's own window keeps its sign-in apart from the user's browser
    assert "~/.scrutifai/local/app-window" in text and "apart from your browser" in low


def test_security_md_names_the_sign_in_window_and_the_model_list():
    text = DOC.read_text(encoding="utf-8")
    low = " ".join(text.lower().split())
    # S1: who closes a sign-in window, and with what on Windows
    assert "a sign-in window that scrutifai opened is closed by scrutifai" in low
    assert "windows powershell with a fixed script" in low and "stops only that window and its own programs" in low
    # S2: the small file kept while that window is open
    assert "~/.scrutifai/agents/sign-in-to-<account>.window.json" in text
    assert "process number, start time and a mark" in low
    # S3: what opencode fetches by itself, and when ScrutifAI turns that off
    assert "`models.opencode.ai`" in text and "public model list" in low
    assert "with a model on this computer or at another address, scrutifai turns that download off" in low
