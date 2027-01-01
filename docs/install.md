# Install ScrutifAI on your own PC

This version of ScrutifAI runs on Windows. Linux and Mac are not supported yet. Your agent gets its own computers, and they run on your PC. Nothing is sent to ScrutifAI.

The web app loads its fonts from Google, so your browser calls Google when you open the app.

This is an early version. The first start downloads the three parts of ScrutifAI. To run code you changed yourself, you build them first. See "This early version" below.

## What you need

- **Docker.** Docker Desktop. Get it from https://docs.docker.com/get-docker/ and start it. On Windows, `npx scrutifai start` helps with both: when Docker Desktop is missing it asks whether to install it, and when it is not running it starts it and waits. Docker Desktop comes from Docker with its own terms, which you read and accept yourself. Docker lets you use it without paying for personal use, for education, for open source projects that are not commercial, and in a business with fewer than 250 employees and less than 10 million US dollars of revenue a year. `npx scrutifai install-docker` does the install alone.
- **Node 20.3 or newer**, for the `npx scrutifai` command.
- **Memory.** Each computer needs about 3 GB, after 4 GB is left for the system.

| Memory Docker has | Computers at once |
|---|---|
| 8 GB | 1 |
| 16 GB | 3 or 4 |
| 32 GB | 9 |
| 48 GB | 14 |

On Windows, Docker Desktop gives Docker only a part of the PC's memory. ScrutifAI counts what Docker has.

One team has at most 16 computers: a Lead with 3 workers of its own and 3 sub-Leads with 3 workers each. A team never has more computers than the PC runs at once. Several teams can run at once, as far as the PC's computers go.

### Bigger teams (experimental)

A PC with a lot of memory can run one team of more than 16 computers. In **Start a team**, turn on **Bigger team (experimental)**. Each sub-Lead then also gets up to 3 group Leads, and each group Lead up to 3 workers. The biggest such team has 52 computers.

| Memory Docker has | Computers at once | Biggest team |
|---|---|---|
| 64 GB | 20 | 20 |
| 128 GB | 41 | 41 |
| 160 GB | 52 | 52 |

Every member of a team is an AI agent that uses your own AI subscription, so a big team uses it up quickly. Each agent is also a program on your PC, outside Docker's memory. A team of this size is not tested yet.

From the command line the shape is `--layout <sub-Leads>x<workers each>x<group Leads each>x<workers per group Lead>[+<Lead's own workers>]`, for example `npx scrutifai team "the task" --layout 3x3x3x3+3`.

### Add computers while a team works

While a team works, the team bar has the button **Add computers**. Say how many more you want and, if you like, what for. The Lead gives each one a task and they start by themselves. This way the Lead can have up to 6 workers of its own, not only 3. The limits above still hold: the team never has more computers than its size limit or than the PC runs at once, and a stopped computer of the team still counts.

### Subagents

**Subagents** is a switch in **Start a team** and in the team's set-up panel. It is off at first. When it is on, each Claude Code agent that starts from then on may start up to 2 subagents. A subagent works on its agent's computer and gets no computer of its own. It shows as a small green square at the side of that computer's screen. Subagents use your AI subscription too.

## Start

```
npx scrutifai@latest start
```

`@latest` gets the newest version. Without it, `npx` may run an older copy it kept on your PC.

`npx scrutifai up` is the older name of this command and still works. `npx scrutifai` with no command asks where ScrutifAI should run, on this PC or on ScrutifAI's servers, when ScrutifAI is not set up on this PC and no sign-in is saved. "On this PC" is this command.

Run it in a folder of your own, such as your home folder, not inside a folder you downloaded or unpacked from someone else. `npx` reads an `.npmrc` file in the folder it is started in.

On a Windows PC that other people also sign in to: any user of the computer can make a folder `C:\node_modules`, and when you type `npx scrutifai start`, npm looks for programs there first, before any of ScrutifAI's own code runs. The desktop app does not start through npm.

The same holds when ScrutifAI installs an agent tool (Claude Code, Codex, Gemini CLI, opencode), in the app or from a terminal: that install runs npm. So on Windows ScrutifAI first looks for a folder `node_modules\.bin` in each folder above its tools folder (`~/.scrutifai/agents`) that is outside your home folder, for example `C:\node_modules\.bin`. If one is there, nothing is installed and it says, for Codex: "To install Codex, first remove the folder C:\node_modules\.bin: a program in it could run in place of a real one during the install." Remove that folder and try again. This look lowers the risk and does not end it: a folder that is made while the install runs is not seen.

This command:

1. checks that Docker is installed and running;
2. writes this install's files to `~/.scrutifai/local`;
3. the first time, makes a certificate for this PC. Your computers need it to reach the internet. Its key stays in a file only you can read;
4. the first time, asks which programs your computers should have, and sets them up (see "The programs on your computers");
5. starts ScrutifAI;
6. opens it in a window of its own, already signed in;
7. the first time, puts a ScrutifAI icon on your desktop and in the Start menu (on Linux, in the app menu). The icon runs this same command.

Do the rest in the ScrutifAI window: pick your AI there, then start a team.

Keep the command's window open while you use ScrutifAI. It does the jobs that need your PC, such as starting your agents. Closing the ScrutifAI window does not stop ScrutifAI.

The window of its own is made with Microsoft Edge on Windows, and with Edge, Chromium, Chrome or Brave on Linux. On a PC with none of them, ScrutifAI opens in your browser.

The link the command prints signs you in. It works once, for 5 minutes. Do not share it. To open ScrutifAI again, run:

```
npx scrutifai open
```

## The programs on your computers

The first `start` asks: "Which programs should your computers have?"

1. **Recommended.** The most used programs. Press Enter for this.
2. **Basic.** A browser, LibreOffice, Python and the everyday tools.
3. **Pick from a list.**

Setting them up downloads them, so the first start can take a while. The command says which program it is getting. If one program cannot be installed, the others are still set up, and the command says how to try that one again.

To answer without the question:

```
npx scrutifai start --apps recommended
npx scrutifai start --apps basic
npx scrutifai start --apps blender,gimp
```

When `start` is not run in a terminal and nothing was chosen yet, your computers get the recommended programs. The desktop app is different: it starts with the basic programs, so it opens after minutes, and its Programs page adds the rest.

To see and change the programs later:

- `npx scrutifai apps` lists the programs, their sizes and which ones your computers have.
- `npx scrutifai apps add blender` adds one.
- `npx scrutifai apps remove blender` takes one away.

Computers that are running keep the programs they started with. New computers get the new set.

## Community programs

The Community page in the ScrutifAI window lists programs that other people made. The list is public and free: [github.com/scrutifai/packs](https://github.com/scrutifai/packs), which also says how to add a program of your own. In a terminal, `npx scrutifai apps community` shows the same list.

ScrutifAI has not checked these programs for safety. Before one is installed, a warning says so and asks you again. A community program is installed on the computers ScrutifAI runs on this PC. It can read the files you give those computers and use the internet from them. Install one only if you trust its author.

Installing works on the PC that runs ScrutifAI. That PC downloads the program's files and checks them against the list. The server only reads the list, to show it. Opened from another device, the page lists the programs and has no Install button.

A program you installed is on the Programs page too, under "Community programs (not checked for safety by ScrutifAI)". Untick it there, or press Remove on the Community page, to take it away. A program that was taken off the list and is still on your PC gets a warning with the reason.

To turn the list off, add this line to `~/.scrutifai/local/.env`, then run `npx scrutifai down` and `npx scrutifai start`:

```
SCRUTIFAI_COMMUNITY_PACKS_URL=
```

The same line with the `https://` address of another list uses that list.

## Graphics card computers

A team can give a worker a computer that uses your PC's graphics card, for 3D and rendering work.

Each time ScrutifAI starts, it checks whether this PC can do that, and its window says the result in one line. The check downloads nothing and takes a few seconds. It asks Docker whether it runs on WSL 2. Only then it starts one container from a part of ScrutifAI that is already on the PC, with Docker's `--gpus all`, which only looks for the graphics device and is removed when it ends. That container has no network, no folder of your PC and no rights.

- It works on Windows with Docker Desktop set to use WSL 2 and a graphics card Docker can use. It was tested with one NVIDIA card.
- On Linux itself, on a Mac and with Docker Desktop on Hyper-V it is not possible in this version. Graphics card computers stay off there.
- One graphics card computer runs at a time.

The setting has three values:

- `auto`, the default: on when the check passes.
- `off`: never.
- `on`: on whatever the check says. A graphics card computer may then not work.

To see and change it, open Programs in the app: the switch is "Graphics card computers". On is `auto`. Or give it at the start:

```
npx scrutifai start --graphics-card off
```

A change restarts the part of ScrutifAI that starts computers, and that part ends every running computer when it starts. So a change is never made while computers are running. The setting is saved, the page and the window say that it waits, and it is made the next time ScrutifAI starts. Once the computers have stopped, the button Do it now on the Programs page makes it at once.

The setting is the line `SCRUTIFAI_GRAPHICS_CARD` in `~/.scrutifai/local/.env`. The lines `SCRUTIFAI_GPU_SLOTS` and `SCRUTIFAI_WSL_GPU` are worked out from it at each start. With `auto`, a value you write there by hand is replaced by what the check says. A file from before this setting that has `SCRUTIFAI_GPU_SLOTS` above 0 counts as `on`, and with `on` both lines are kept as you wrote them. A higher number in `SCRUTIFAI_GPU_SLOTS` is kept too.

## Stop

Press Ctrl+C in the window where `start` runs, or run this in another window:

```
npx scrutifai down
```

A computer's output folder is saved only when the computer is stopped. So ScrutifAI first stops every running computer the normal way, which saves its files. This can take a few minutes. A second Ctrl+C does not cut the stop short.

Sometimes the files cannot be saved: ScrutifAI does not answer, or saving takes more than 5 minutes. Then:

- `npx scrutifai down` says how many computers are still running and asks before it ends them. Files they have not saved are lost. `npx scrutifai down --force` does not ask.
- Ctrl+C cannot ask. It ends them and says how many computers lost their files.

Files saved before the stop, and your settings, are always kept. Start again with `npx scrutifai start`.

If you close the window without Ctrl+C, ScrutifAI keeps running in Docker until you run `npx scrutifai down`.

## Stopped teams

A stopped team can be started again. Open the team's page, or find the team under "Your teams" on Home, and press **Start again**.

What comes back:

- Each computer's home folder (`/home/agent`), with the files and settings in it.
- The team's shared folder.
- The chat, the team page, the screen recordings and the saved files.

What does not come back:

- Programs that were running. Each computer starts fresh, as after a restart.
- Programs installed outside the home folder, for example with `apt`.

Your agents are started again on this PC when the window of `npx scrutifai start` is open. Each agent goes on with its earlier session when its tool can do that. Otherwise it starts fresh and is told that the team was stopped and started again. From a terminal, `npx scrutifai team --continue <team id>` does the same. An AI tool that is connected to ScrutifAI can do it with the tool `start_team_again`.

**Disk space.** To make this possible, each computer of a team keeps its home folder on your PC's disk, in a Docker volume, not in memory. That folder has no size limit of its own, so a computer can fill the disk Docker uses. Home says how much the stopped teams keep in all, and each stopped team says how much it keeps.

**Kept for 14 days.** The kept folders of a stopped team are removed 14 days after the team was last stopped. The team's page and "Your teams" say how many days are left. After that the team cannot be started again. The team, its chat, its screen recordings and its saved files stay until you delete the team.

**Delete a team.** Press Delete team on the team's row under "Your teams", or on the stopped team's page. This removes its kept folders, its chat, its screen recordings and its saved files for good. Stop a running team first. The window of `npx scrutifai start` then also removes what this PC kept for the team's agents (`~/.scrutifai/teams/<team id>`). The folder the agents worked in is yours and stays. So does a folder that Open folder made in `~/ScrutifAI`: see "Open folder" below.

**A nearly full disk.** A computer does not start while the disk Docker uses has less than 5 GB free. ScrutifAI reads two numbers and takes the smaller one: the free space of Docker's own disk, and the free space of the drive of your PC that holds the ScrutifAI folder. With Docker Desktop, Docker's own disk is a file on your drive, and it can say it has more room than the drive has. The page says how much is free. Delete stopped teams you do not need, then try again.

Four lines in `~/.scrutifai/local/.env` change this. ScrutifAI reads them when it starts, so stop your teams, run `npx scrutifai down` and then `npx scrutifai start`.

| Line | What it does | Without the line |
|---|---|---|
| `SCRUTIFAI_KEEP_DAYS` | How many days the folders of a stopped team are kept. `0` keeps them until you delete the team. | `14` |
| `SCRUTIFAI_MIN_FREE_GB` | How many GB must be free, on Docker's own disk and on your PC's drive, before a computer starts. `0` turns the check off. | `5` |
| `SCRUTIFAI_EXTERNAL_IDLE_STOP` | `true` stops a whole team whose agents made no call for the idle time. Its folders are kept and it can be started again. One member is never stopped alone. | `false`: a team runs until you stop it |
| `SCRUTIFAI_IDLE_MINUTES` | The idle time, in minutes. | `60` |
| `SCRUTIFAI_IDLE_WARN_MINUTES` | After this many idle minutes the team's page asks "Are you still there?". "I'm still here" starts the idle time again. | `30` |

## Open folder

A team's saved files are kept inside Docker. To use them with your own programs, press **Open folder** on the team's page. The button is where the page offers many files at once: the whole team, the team's results, one computer, or one folder. One file alone still has Download.

ScrutifAI copies those files to a normal folder of your PC and opens that folder in your file manager:

`~/ScrutifAI/<team name>/<computer>/...`

- The files keep their names. A sign that a file name cannot have on Windows is replaced by `_`.
- The team's results are in `~/ScrutifAI/<team name>/Results`.
- A team that has only the name every team gets, "Team", has the day it was started in its folder's name: `Team 2026-12-31`.
- Two teams with the same name get two folders. The second one is `<team name> (2)`.
- Press Open folder again to bring the folder up to date. A file that is there and has not changed is not copied again.
- The folder is yours. ScrutifAI deletes nothing in it. A file you changed stays as it is, and nothing is copied for it while the team's file is the same as before. When the team's file changed too, the team's newer copy is put beside yours with a number in its name, such as `report (2).docx`. Files you added stay.
- For more than 2 GB the page says the size and asks first. You can stop a copy. The files copied so far stay.
- **Delete team does not delete this folder.** Delete it yourself when you no longer want the copies.

The copy is made by the window of `npx scrutifai start`, or by the ScrutifAI app, so one of them must be open. When none answers, the page says so and offers the download. Open folder is only shown when you use ScrutifAI on the PC that runs it.

ScrutifAI keeps a list of what it copied in `~/.scrutifai/folders/<team id>.json`. With it, ScrutifAI can tell a file you changed from its own copy.

## Other commands

- `npx scrutifai open` opens ScrutifAI in its own window, signed in.
- `npx scrutifai start --browser` and `npx scrutifai open --browser` use your browser in place of that window.
- `npx scrutifai start --no-shortcut` makes no icon.
- `npx scrutifai status` shows which parts of ScrutifAI are running and how many computers are running.
- `npx scrutifai update` restarts ScrutifAI with the versions this copy of the command names. It first downloads the parts that are not on your PC. With `npx scrutifai@latest update` you move to the newest version. Running computers save their files first, as with `down`. Your agents still need the window of `npx scrutifai start`.
- `npx scrutifai start --port 9000` uses another port. The default is 8642.
- `npx scrutifai start --slots 2` sets how many computers may run at once.
- `npx scrutifai start --graphics-card off` turns graphics card computers off. `on` and `auto` are the other two values.

A new port or slot count restarts ScrutifAI, so `start` refuses it while computers are running. A new graphics card setting is saved and waits for the next start then. Only one `start` window can be open at a time.

## Where things live

| What | Where |
|---|---|
| Settings and secrets | `~/.scrutifai/local/.env` (only you can read it) |
| The Compose file | `~/.scrutifai/local/docker-compose.yml` |
| This PC's certificate and its key | `~/.scrutifai/local/certs` (only you can read the key) |
| The programs you chose | `~/.scrutifai/local/apps.json` |
| The files the programs are set up from | `~/.scrutifai/local/image-build` |
| Your computers' programs | Docker image `scrutifai-desktop:local` |
| The sign-in and settings of ScrutifAI's own window | `~/.scrutifai/local/app-window` |
| The icon | `ScrutifAI` on the desktop and in the Start menu. On Linux, `~/.local/share/applications/scrutifai.desktop` and a copy on the desktop |
| The address of this install, for the command | `~/.scrutifai/config.json` |
| The database | Docker volume `scrutifai-local_db` |
| Saved files | Docker volume `scrutifai-local_files` |
| The kept folders of a team | Docker volumes `scrutifai-local-home-<computer id>` and `scrutifai-local-team-<team id>` |
| What this PC keeps for a team's agents | `~/.scrutifai/teams/<team id>` |
| The copies Open folder made of a team's files | `~/ScrutifAI/<team name>` |
| The list of what Open folder copied | `~/.scrutifai/folders/<team id>.json` |
| An empty folder, only there so ScrutifAI can read your drive's free space | `~/.scrutifai/local/disk` |

On Windows, `~` is your user folder, for example `C:\Users\you`.

ScrutifAI answers only on this PC: `http://127.0.0.1:8642`. Its port is published on 127.0.0.1 only, so other devices are not given a way in. On Linux, use Docker Engine 28 or newer: older versions could let a machine on the same network reach such a port.

If the settings file is lost while the database volume is still there, `start` stops and tells you. It never makes a new database password over an old database.

To remove everything, delete your stopped teams in the app first, which removes their kept folders. Then run `npx scrutifai down`, delete `~/.scrutifai/local`, and delete the four Docker volumes whose names start with `scrutifai-local_` and the Docker image `scrutifai-desktop:local`. This deletes your saved files. Delete the ScrutifAI icon by hand. The folder `~/ScrutifAI` holds your own copies and stays until you delete it.

## This early version

ScrutifAI has three parts of its own: the app, the internet gate of your computers, and the starting set of programs of your computers.

A released copy of the command knows where they are published. When one is not on your PC, `start` downloads it, once, and says which part it is getting ("Downloading ScrutifAI, part 1 of 3: the app itself. This is done once."). During a long download it says every 5 minutes that it is still working. Ctrl+C stops it. A download that fails starts nothing and restarts nothing: what was running goes on as it was, and the parts already downloaded stay on your PC. The command says why, and you start ScrutifAI again to try again.

The database (Postgres) is not one of the three. Docker downloads it itself at the first start, after the line "Starting ScrutifAI on this PC...". Nothing more is shown until it is there.

A clone of this repository names the last release too, so it downloads the same released parts, not your own changes. To run what you changed, build the three parts and start with `SCRUTIFAI_REGISTRY=none`, as below.

### Build the images

From a clone of the repository:

```
docker build -f deploy/open/Dockerfile.server -t scrutifai-server:open-dev .
docker build -t scrutifai-egress:open-dev proxy
docker build -f images/base/Dockerfile -t scrutifai-desktop-base:dev images
```

Then build the command and start it with those parts (in PowerShell):

```
cd cli
npm ci
npm run build
$env:SCRUTIFAI_REGISTRY = "none"
node dist/index.js start
```

The third part is the small desktop every computer starts from. `start` adds the programs you chose to it and keeps the result on your PC as `scrutifai-desktop:local`.

A released copy looks for the names it was published under, not for these. To use parts you built with a released copy, name them in `~/.scrutifai/local/.env`: `SCRUTIFAI_SERVER_IMAGE`, `SCRUTIFAI_EGRESS_IMAGE` and `SCRUTIFAI_DESKTOP_BASE_IMAGE`. A fourth setting, `SCRUTIFAI_HOST_AGENT_IMAGE`, names the part that starts your computers: without it, that part is the one `SCRUTIFAI_SERVER_IMAGE` names. A part named there is used as it is and is never downloaded. The Compose file in that folder is written again at every start, so put your own names in `.env`, not in that file. Or see `SCRUTIFAI_REGISTRY=none` under "For developers".

### Publish the images

For the owner, at release time. It needs PowerShell 7.

1. Build the three parts as above, on the commit you release.
2. Sign in to the registry yourself, for example `docker login ghcr.io`. The script never signs in.
3. See what would happen: `pwsh scripts/publish_images.ps1 -Registry ghcr.io/scrutifai -Version 0.3.7 -WhatIf`. It checks the three parts and the sign-in, prints every command, and changes nothing.
4. Run the same line without `-WhatIf`. It uploads the three parts and writes where they are into `cli/src/release.ts`.
5. Make the three published packages public on the registry: `start` downloads without signing in.
6. Run `npm test` in `cli`, commit `cli/src/release.ts`, and publish the command and the desktop app from that commit.

The script writes the file last. A run that stops early changes no file, and running it again is safe. For `-Version`, the version of the command that will download the parts is the plain choice.

### For developers

- `npx scrutifai start --certs <folder>` uses proxy certificate files you already have, not ones made on this PC. The folder must hold `mitmproxy-ca.pem` and `mitmproxy-ca-cert.pem`. The command copies them to `~/.scrutifai/local/certs`.
- `SCRUTIFAI_DESKTOP_IMAGE` in `~/.scrutifai/local/.env` can name a desktop image of your own. `start` then does not ask about programs and does not set any up. That image must trust the certificate in `~/.scrutifai/local/certs`. `npx scrutifai start --apps recommended` changes the install back to programs chosen here.
- `SCRUTIFAI_DESKTOP_BASE_IMAGE` in the same file names another desktop to start from.
- `SCRUTIFAI_REGISTRY` and `SCRUTIFAI_VERSION`, set where the command runs, name another place and version to download the three parts from, without a change to the code. The installed desktop app does not read them: it downloads only from the place it was released with. Set them only to a place you trust: what is downloaded from there runs on your PC. `SCRUTIFAI_REGISTRY=none` makes a released copy use the three parts built on this PC, under the names in "Build the images", and download nothing.
- `SCRUTIFAI_IMAGES_DIR`, set where the command runs, names another `images` folder to read the list of programs from.

## Without the command

You can run the same Compose file by hand from a clone:

```
cp deploy/open/.env.example deploy/open/.env
```

Fill in the four secrets in `deploy/open/.env` with long random values, for example from `openssl rand -hex 32`. Put the two proxy certificate files in `deploy/open/certs`, and have a desktop image that trusts that certificate, named `scrutifai-desktop:local` or named in `SCRUTIFAI_DESKTOP_IMAGE`. `npx scrutifai start` makes both for you. By hand they come from `scripts/make_proxy_ca.sh` and `images/local/README.md`. Then:

```
docker compose --env-file deploy/open/.env -f deploy/open/docker-compose.yml up -d
```

The sign-in link carries a code that works once, for 5 minutes. The code is signed with your `SCRUTIFAI_LOCAL_TOKEN`. This line reads the token from the file, so it is never typed, and prints a link:

```
node -e "const c=require('crypto'),t=/^SCRUTIFAI_LOCAL_TOKEN=(.*)/m.exec(require('fs').readFileSync('deploy/open/.env','utf8'))[1].trim(),e=Math.floor(Date.now()/1000)+300,n=c.randomBytes(16).toString('hex');console.log('http://127.0.0.1:8642/auth/local?code='+e+'.'+n+'.'+c.createHmac('sha256',t).update('scrutifai-local-sign-in:'+e+'.'+n).digest('hex'))"
```

The link works when your PC's clock and Docker's clock agree to within 5 minutes. `npx scrutifai open` reads the server's clock itself.

Stop with the same Compose command and `down` in place of `up -d`. Stop the computers in the app first: Compose does not save their files.

Jobs that need your PC, such as starting your agents, are done by the window of `npx scrutifai start`. Without that window they wait.

## Not in this version

- Linux and Mac.
- A graphics card for the computers on Linux itself, on a Mac, or with Docker Desktop on Hyper-V. On Windows with Docker Desktop on WSL 2 it is there: see "Graphics card computers".
- Linux with SELinux turned on (Fedora, RHEL): the proxy cannot read its certificate folder.
- Rootless Docker, and Docker Desktop on Linux: the part that starts computers looks for Docker at `/var/run/docker.sock`.
- Updates that arrive by themselves. To move to a newer ScrutifAI, run `update` with the newer command: it saves the files of running computers first, and a released copy downloads its own parts. `start` from a newer command does the same move only when no computer is running. While computers run it changes nothing and tells you to run `update`. The desktop app saves their files first and then goes on. A computer whose files it cannot save keeps running, and the app then starts as it was before. Such a computer runs only until you quit the app: Quit ends it, without the files it could not save. The app moves to the newer ScrutifAI at the next start, once that computer is stopped. In these cases the app does not start, changes nothing and says why. Docker did not say whether computers are running: wait a moment and press Try again. A computer has unsaved files and the part that starts computers is not running, or the Compose file is gone, or ScrutifAI as it was before does not come up: the app then names the way out, which is to open Docker Desktop, go to Containers, delete every entry whose name starts with `scrutifai-local-run-` and press Try again. Files those computers have not saved are lost by that.
