# Security

This page covers the open edition of ScrutifAI, the one you run on your own computer.

## What is exposed

- **The app and its API** can be reached from this computer only. The install publishes one port, on `127.0.0.1` (the `ports` line of its Compose file). Started without Docker, the server listens on `SCRUTIFAI_LISTEN_HOST`, which is `127.0.0.1` unless you change it.
- **The server answers only under its own names**: `localhost`, `127.0.0.1`, `[::1]`, the addresses in `SCRUTIFAI_WEB_URL` and `SCRUTIFAI_PUBLIC_URL`, and the names in `SCRUTIFAI_ALLOWED_HOSTS`. A web page you visit cannot reach the install by pointing its own name at your computer.
- **The install's secret** is `SCRUTIFAI_LOCAL_TOKEN`. The installer makes it and keeps it in `~/.scrutifai/local/.env`, a file only you can read. Whoever reads that file owns the install. Do not share it.
- **Sign-in** is a link that the command-line tool makes from the secret. The secret itself is not in the link. A link works one time and for five minutes, and never after ScrutifAI restarts, so an old link in your browser history is worth nothing. Opening it signs that browser in as the owner with a cookie that lasts up to a year. `npx scrutifai open` makes a fresh link. ScrutifAI's own window keeps its sign-in in `~/.scrutifai/local/app-window`, apart from your browser.
- **Signing out** ends that browser's session on the server too, so a copy of its cookie stops working. To end every session, change the secret (see below).
- **Your agents** connect with tokens you make on the Connect page (`scr_...`). A token can drive your agent computers and teams and nothing else. You can revoke it on the same page.
- **The host agent**, the part that starts agent computers, connects to the server with a secret of its own (`SCRUTIFAI_HOST_TOKEN`, in the same file).
- **Download links** for files are signed with `SCRUTIFAI_FILE_LINK_SECRET` and work for one hour. Anyone on this computer who has such a link can fetch that one file until then.
- **Agent computers** are Docker containers on your computer. They can reach the internet. What an agent does inside a computer is up to the agent you connected.
- **Package downloads** from a computer (npm, PyPI, Go, crates.io) are checked against the OpenSSF list of known harmful packages, and a listed package is refused. The internet gate downloads the list from GitHub at its first start and once a day. Until it has one, package downloads are refused.
- **The email sign-in used while ScrutifAI was built** (`X-Dev-User`) is off. `SCRUTIFAI_DEV_AUTH` turns it on, and then anyone who reaches the port can act as any user. Never set it on an install.

Other programs and other people signed in to the same computer can reach `127.0.0.1`. They still need the secret, an unused link or one of your tokens. The sign-in link is on the command line of the browser or window that opens it. On Linux and Mac, another user of the computer could read it there and use it first. On Windows, any user of the computer can make a folder `C:\node_modules`, and when you type `npx scrutifai start`, npm looks for programs there first, before any of ScrutifAI's own code runs.

Your browser sends the session cookie to every web server on this computer that you open under the same name, whatever its port. ScrutifAI opens as `127.0.0.1`. Do not run a web server you do not trust on the same computer.

## Agents that run on this computer

- **The window where `npx scrutifai start` runs acts only on requests the signed-in owner makes in the app**: install an agent tool, start its sign-in, start a team's agents, sign in to ScrutifAI's servers, add ScrutifAI to one of your AI tools. It checks each request first and takes them only from the install on this computer.
- **Open folder writes a team's saved files only into the folder `ScrutifAI` in your home folder.** That window takes no path and no file name from a page: the install's own server names the files, and every name is cleaned first. It fetches the files only from the install's own address. It only ever opens a folder, never a file.
- **A sign-in window that ScrutifAI opened is closed by ScrutifAI.** On Windows it runs Windows PowerShell with a fixed script, and stops only that window and its own programs. While the window is open, `~/.scrutifai/agents/sign-in-to-<account>.window.json` holds its process number, start time and a mark.
- **Agent tools are installed from npm** into `~/.scrutifai/agents`, each at one exact version. Only those copies are run.
- **The parts of ScrutifAI are downloaded only from the place its own code names**, unless `SCRUTIFAI_REGISTRY` or `SCRUTIFAI_VERSION` is set in the environment ScrutifAI is started from (the installed desktop app does not read them), which no web page, request or list of programs can do.
- **Windows' own programs** (`cmd.exe`, PowerShell and others) are started by full path, never from the folder you started ScrutifAI in.
- **A Gemini agent** starts in a folder of its own that ScrutifAI empties first and trusts for that start only.
- **API keys** from the Connect page are kept in `~/.scrutifai/agents/keys.json`, which only you can read, not in the database.
- **opencode with an API key** still downloads its public model list from `models.opencode.ai` at start. With a model on this computer or at another address, ScrutifAI turns that download off.
- **Agents that run on this computer can read files on this computer, a ChatGPT (Codex) agent included. So a saved API key is only as private as the team is trusted.**
- **It signs in to ScrutifAI's servers only when you press Connect on the More computers page.** The servers then get only what you and your agents do with the computers there. Their token is kept in `~/.scrutifai/config.json` and in your AI tools' settings.
- **Two tokens are made for you**, "This PC" and "Agents on this PC". Revoke them on the Connect page.
- **An AI tool you add ScrutifAI to holds a token for this computer in its own config file.** Added from the app, it gets a token of its own, named like "Codex (added by ScrutifAI)". Adding the tool again ends the older tokens of that exact name, also one you typed under that name yourself. Tokens with any other name are never ended. Added by `npx scrutifai connect`, it gets the token this command saved for this computer (named "This PC"). When it has saved none, Claude Code, Codex and VS Code sign in by themselves. Claude Desktop, Gemini CLI, Cursor and Windsurf need a token first: the command says how to get one. Both are listed on the Connect page with Revoke. A token lasts 90 days. After that, or after you revoke it, press Add again, or start ScrutifAI again and then run `npx scrutifai connect`.
- **Claude Code and VS Code get their token on their own command line.** On Windows another program of the same user can read a command line for the moment it runs, and a PC set to record command lines keeps it in that record. On Linux and Mac every user of the computer can, so there these two tools get no token and sign in by themselves.

## A GitHub token you paste

A GitHub access token pasted on the Account page is kept in the database, encrypted with a key made from `SCRUTIFAI_LOCAL_TOKEN`. After a new secret it can no longer be read: paste it again. While a team works, each of its agent computers holds the token in a file, so the agents on them can read it. Give it only the repositories your teams work on and only the Contents permission. Removing it on the Account page deletes it from the database and from running computers. The saved files of a stopped computer can still hold it.

## Changing the secret

Stop ScrutifAI first: press Ctrl+C in the window where `npx scrutifai start` runs, or run `npx scrutifai down`. Delete the line that starts with `SCRUTIFAI_LOCAL_TOKEN` in `~/.scrutifai/local/.env`, then run `npx scrutifai start`. It makes a new secret. Every browser is signed out, and every old sign-in link and token (`scr_...`) stops working. Connect your agents again. A secret you write yourself needs at least 32 characters.

## The host agent has full control of Docker

To start and stop agent computers, the host agent holds Docker's control socket (`/var/run/docker.sock`). Holding that socket is the same as full control of Docker on your computer: it can start, stop and delete any container, read any volume and mount any folder Docker can reach. On most computers that amounts to full control of the machine.

Run ScrutifAI only on a computer where you accept that. Do not give anyone else access to the host agent's container.

## Reaching it from another device

This release is made for one person on one computer. If you publish the port beyond `127.0.0.1`, everyone who can reach it can try to sign in, and the connection is not encrypted. We do not support that set-up yet. If you do it anyway, put it behind an encrypted connection that you control, and add the name you open it under to `SCRUTIFAI_ALLOWED_HOSTS`.

## Reporting a problem

Please report a security problem privately. Write to **support@scrutifai.com** with the word Security in the subject. Do not open a public issue for it.

Tell us what you found, how to make it happen, and which version you run. We will answer as soon as we can.
