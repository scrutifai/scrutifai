# A PC's own desktop image: the contract

Every PC that runs the open edition builds its own desktop image once, `scrutifai-desktop:local`, from three things:

1. the base image we publish, `scrutifai-desktop-base:<version>` (`images/base`),
2. the app packs its owner chose (`images/packs/<id>`),
3. the PC's own proxy certificate, public part only.

This file is the contract between the two halves of that work: the images (this folder, `images/base`,
`images/packs`) and the command line that builds them (`cli/`). The command line's generator must write the same
Dockerfile as `generate.py` here, byte for byte. `sample/` holds one input and its expected output.

## 1. The build folder

The command line makes an empty folder, fills it like this, and builds it:

```
<build folder>/
  Dockerfile        made by the generator (section 2)
  proxy-ca.crt      this PC's proxy certificate, PEM, public part only
  packs/            a copy of images/packs, byte for byte: lib.sh, finish.sh and one folder per pack
```

```
docker build --progress=plain -t scrutifai-desktop:local <build folder>
```

- Copy the files as bytes. A shell script with Windows line endings (CRLF) stops the pack with a clear message.
  Run bits do not matter: every script is run with `bash <file>`.
- `proxy-ca.crt` must not hold a private key. The certificate step refuses a file with `PRIVATE KEY` in it, but by
  then Docker has the file in its build cache, so check it before the build too. mitmproxy writes the right file as
  `mitmproxy-ca-cert.pem` (the certificate alone). `mitmproxy-ca.pem` is the wrong one: it holds the key.
- Copying all of `packs/` is fine: a pack's build step sees only `lib.sh` and its own folder, so a change in one
  pack does not rebuild the others.
- No `# syntax=` line and no image other than the base is pulled. The build needs BuildKit (Docker Desktop's
  default) for `RUN --mount`.
- The host agent starts computers from the image named in `SCRUTIFAI_DESKTOP_IMAGE` (`host_agent/docker_runner.py`):
  set it to `scrutifai-desktop:local`.

## 2. The Dockerfile

```
# ScrutifAI made this file for this PC's own desktop image. It is written again at every build.
FROM <base image>
<the text of certificate.dockerfile, as it is>
# pack: <id>
RUN --mount=type=bind,source=packs/lib.sh,target=/packs/lib.sh --mount=type=bind,source=packs/<id>,target=/packs/<id> --mount=type=cache,target=/cache bash /packs/<id>/install.sh
...one comment line and one RUN line for each pack, in the order of section 3...
# what this computer has
RUN --mount=type=bind,source=packs/finish.sh,target=/packs/finish.sh bash /packs/finish.sh <id> <id> ...
<the text of finish.dockerfile, as it is>
```

Rules, all of them checked by `tests/images/test_local_dockerfile.py` against `generate.py`:

- Every line ends with a line feed. No carriage returns. The two fragments are put in whole, comments included.
- Each `RUN` is one line, with single spaces, exactly as above.
- With no pack ("Basic") there is no pack step, and the finish step is `... bash /packs/finish.sh` with no id. The
  image is still built: a computer needs the certificate.
- `<base image>` matches `[a-z0-9][a-z0-9._/:@-]{0,199}`. Anything else is refused.
- The same base and the same choice always give the same text. Nothing from the clock, the PC or the network goes
  into it.

`sample/choice.json` (`gimp`, `bonsai`, `audacity`) gives `sample/Dockerfile.expected`: Blender is added because
Bonsai needs it, and comes first because it is recommended.

Why the steps are shaped this way:

- One `RUN` per pack keeps each pack in its own layer, so Docker's cache keeps the packs that did not change.
- `--mount=type=bind` shows the script to the step without copying it into the image, and Docker re-runs the step
  when `lib.sh` or that pack's folder changes.
- `--mount=type=cache,target=/cache` keeps downloads (by sha256) between builds on the same PC, so a step that runs
  again does not download again. Docker trims this cache by itself.

## 3. The choice and the order

Input: a list of pack ids, or the one word `recommended` (every pack with `"recommended": true`), or `basic` (no
pack).

1. **Check every id first**, before it is used in a path or in the Dockerfile text: it must match
   `[a-z0-9][a-z0-9-]{0,39}` **and** be the name of a real pack folder (one that has `pack.json` and `install.sh`).
   The list of real folders is the allow-list. Anything else is refused with "There is no program pack called ...".
2. Add the packs each chosen pack `needs`, and theirs. A need that does not exist, or a circle, is refused.
3. Drop repeats.
4. Order: recommended packs first, then the others, each group by id (plain byte order). Then walk that list and
   place each pack after the packs it needs (its needs in id order, placed just before it if they are not placed
   yet).

So a pack that is not recommended always builds after the recommended ones, and adding one never rebuilds them.
Adding a pack rebuilds the packs that come after it in the order. Their downloads come from the cache.

`generate.py` has this as `resolve(choice, packs)`, with the test cases in `tests/images/test_local_dockerfile.py`
(`FAKE` packs: copy them for the TypeScript tests).

## 4. The certificate fragment: `certificate.dockerfile`

A piece of Dockerfile text. It expects `proxy-ca.crt` at the top of the build folder and does, as root:

- refuses the file when it holds a private key or is not a certificate,
- copies it to `/usr/local/share/ca-certificates/scrutifai-egress.crt` and runs `update-ca-certificates` (curl, git,
  Python, and Java's key store when a pack installs Java later),
- adds it to Chromium's certificate database in the home skeleton (`certutil`),
- sets `NODE_EXTRA_CA_CERTS` for Node.

These are the steps the full image runs for its certificate. Firefox's part is in the `firefox` pack: its policy
file names the same path. The fragment leaves the user as root: the pack steps need that.

## 5. The finish fragment: `finish.dockerfile`

The proxy settings a running computer needs (`HTTP_PROXY` and friends, pointing at `scrutifai-egress:8080`), then
`USER agent` and `WORKDIR /home/agent`. It is last because the steps before it download through the normal network.
The base image has none of these settings, so a pack never has to work around them.

## 6. A pack: `images/packs/<id>/`

`pack.json` and `install.sh`, plus optional `home/` (settings files, copied into every computer's home folder),
`knowledge/` (notes for the agent, copied to `/knowledge/<id>/`) and any file the script uses.
`images/packs/README.md` is the guide for people who write packs.

`pack.json`, a real one (`images/packs/blender/pack.json`):

```json
{
  "id": "blender",
  "name": "Blender",
  "summary": "A full 3D suite for modelling, materials, animation and rendering.",
  "category": "3D, rendering and BIM",
  "version": "5.3.0",
  "size_mb": 1250,
  "licence": "GPL-3.0-or-later",
  "source": "download.blender.org",
  "recommended": true,
  "needs": [],
  "tested": true,
  "apps": [
    {"name": "Blender", "command": "blender", "window": "Blender", "about": "3D modelling, animation and rendering", "check": "blender --background --version"}
  ]
}
```

| Field | Type | Meaning |
| --- | --- | --- |
| `id` | text | The folder's name. Lower-case letters, digits and `-`, at most 40. |
| `name` | text | What people see: "Blender". |
| `summary` | text | One plain sentence for the list of packs. |
| `category` | text | One of the headings in `tests/images/test_packs.py` (`CATEGORIES`). |
| `version` | text | The program's version: the pinned one, or for a Debian package the one measured when the pack was tested. |
| `size_mb` | whole number | Disk space the pack adds to the image, measured at build. 0 until the pack is tested. |
| `licence` | text | The program's licence. |
| `source` | text | Where the install downloads from. |
| `recommended` | true or false | Part of the Recommended choice. |
| `needs` | list of ids | Packs that must be installed before this one. Usually empty. |
| `tested` | true or false | Whether the pack was built on the base and its programs started (section 9). |
| `apps` | list | The programs the pack gives a computer. The agent sees these. |
| `note` | text, optional | A known problem, or why the pack is not tested. The only field that may be missing. |

An entry of `apps`: `name` and `command` (what `open_app` or a terminal takes: one program and its arguments, no
shell characters), and at least one of `window` (a case-insensitive pattern the program's window title or class
matches: the program has a window) and `check` (a shell command that proves the program answers). `about` is a few
words for the agent's list.

For the list a person picks from, show `name`, `summary`, `size_mb` and `category`, and mark `recommended`. A pack
with `"tested": false` may fail to build: say so, or leave it out of the list. `images/packs/PACKS.md` is the same
list for people who read the repository.

Sizes: `size_mb` is the disk space the pack's files take in the image. The base image is 3.72 GB as `docker images`
shows it, and the recommended set adds 7.8 GB of files (`docker images` showed 14.5 GB for base plus recommended,
because it also counts Docker's packed copy of each layer). The download is smaller than the installed size.

## 7. Where `install.sh` runs

- At image build, on the user's PC, in a build step of the Dockerfile above. Never in a running computer.
- As **root**, on top of the base image plus the packs before it in the order. The network is the PC's normal one
  (no proxy).
- It sees `/packs/lib.sh` and its own folder at `/packs/<id>/` (both read-only), and `/cache` (downloads kept
  between builds).
- It starts with `. /packs/lib.sh` (strict mode, helpers `apt_install`, `fetch`, `launcher`, ...) and ends with
  `pack_done`, which copies `home/` and `knowledge/`, checks that every `apps` command is on the PATH, and writes
  the pack's record `/etc/scrutifai/packs/<id>.json`.
- It exits non-zero when anything fails, and the build stops at that step. Its last lines say why
  (`pack <id>: ...`).
- What it installs must work in a computer: read-only root filesystem, user 1000, `/tmp` and `/home/agent` empty
  at start and possibly mounted noexec. Programs go under `/opt/<name>` or come from Debian, launchers go in
  `/usr/local/bin`, per-user settings go in `home/`.

For progress and errors, read the build's plain output:

- a pack's step is running when a line holds `bash /packs/<id>/install.sh`,
- `pack <id>: installing` is its first line, `pack <id>: done, version <v>, <n> MB` its last,
- when the build fails, the failing step's command names the pack.

When a pack fails, build again without it (the earlier packs come from Docker's cache) and tell the person which
pack failed and that `scrutifai apps add <id>` tries it again.

## 8. What the image says about itself

Three places, all world-readable, all read-only in a computer:

- `/etc/scrutifai/base.json`: `{"version": "<base version>", "apps": [...]}`. The base image's own programs, in
  the `apps` form of section 6.
- `/etc/scrutifai/packs/<id>.json`: one record per installed pack: its `pack.json` with the real `version` and
  `installed_mb` (measured in that build).
- `/etc/scrutifai/packs.json`, written by the finish step:

```json
{
 "base": "dev",
 "packs": [
  {
   "id": "blender",
   "name": "Blender",
   "version": "5.3.0",
   "category": "3D, rendering and BIM",
   "installed_mb": 1250,
   "apps": [
    {"name": "Blender", "command": "blender", "window": "Blender", "about": "3D modelling, animation and rendering", "check": "blender --background --version"}
   ]
  }
 ]
}
```

`packs` is in build order and is empty for Basic. To read what an image has, without starting a desktop:

```
docker run --rm --entrypoint cat scrutifai-desktop:local /etc/scrutifai/packs.json
```

The agent gets the list from the desktop tool `apps` (`images/linux-desktop-v1/desktop_mcp.py`), which reads
`base.json` and `packs.json`. `open_app` on a program that is not there says so, names what is, and tells the owner
`scrutifai apps add <name>`. If that command gets another name, change `ADD_HINT` in `desktop_mcp.py`.

Running computers keep the image they started from. A new build is used by the next computer.

## 9. Testing an image

Inside the image, `/opt/desk/smoke.sh` checks the desktop and starts every program of the base and of the installed
packs. Run it under the options a computer runs with:

```
docker run --rm --read-only --user 1000:1000 --network none --security-opt no-new-privileges --pids-limit 4096 \
  --shm-size=2g --tmpfs /tmp:rw,noexec,size=2g --tmpfs /home/agent:rw,noexec,size=8g,uid=1000 \
  scrutifai-desktop:local bash /opt/desk/smoke.sh            # everything
  ... bash /opt/desk/smoke.sh pack:blender                   # one pack's programs
```

It prints `OK <check>` or `FAIL <check>` lines and exits with the number of failures.

## 10. Not done here

- The server's own texts still say a computer has "many other apps" (`BASICS` in `api/routes/mcp.py`). After this
  work the honest wording is that a computer has LibreOffice, a browser and Python, and that `apps` lists the rest.
- The dock at the bottom of the desktop shows the base's programs only. A pack does not add its icon.

## 11. Community packs

A community pack is a pack someone outside ScrutifAI made. The public list is the repository `scrutifai/packs`: one
folder per pack in the same format as section 6, plus an `author` in `pack.json`, and an `index.json` that names every
file of every pack with its size and sha256 (`tools/make_index.py` there writes it).

- Only a PC's owner adds one, to the computers of their own PC: `npx scrutifai apps add community/<id>`, or the
  Community page of the app. ScrutifAI's servers never install one.
- ScrutifAI does not check what a community pack does. The command and the page say so and ask first.
- The files go to `<install>/community/<id>/` (`cli/src/community.ts`), never into the images folder. Each file must
  have the size and sha256 the list names, and a plain path inside its pack.
- From there a community pack is built like any other: its files are copied to `packs/<id>/` of the build folder
  (section 1) and its `install.sh` runs in a step of the Dockerfile (section 2), after the packs it needs.
- One of ScrutifAI's own ids always means ScrutifAI's own pack. A community pack is never part of Recommended.
- A pack that leaves the choice leaves the PC: its folder is deleted after the next build.
- `SCRUTIFAI_COMMUNITY_PACKS_URL` names the list (`https://` only). Empty switches the list off.
