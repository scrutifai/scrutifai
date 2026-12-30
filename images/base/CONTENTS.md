# What is in the base image

`scrutifai-desktop-base` is the small desktop every ScrutifAI computer starts from in the open edition. It holds
only software that anyone may pass on freely: Debian 13 "trixie" packages from Debian's `main` archive, Node.js, a
handful of Python libraries from PyPI, and ScrutifAI's own scripts. Every other program is an app pack that a PC
downloads from the program's own maker when it builds its image (`images/packs`).

Measured on 2026-12-23, built as `scrutifai-desktop-base:dev`: **3.72 GB** as `docker images` shows it (about
2.6 GB of files). 664 Debian packages.

There is no ScrutifAI certificate, no key and no proxy setting in it. Each PC adds its own certificate when it
builds its image (`images/local`).

## From Debian 13 (archive `main`, with its security updates)

The image starts from the Docker official image `node:22-trixie-slim`, which is Debian 13 slim plus Node.js.
Each Debian package carries its licence text in `/usr/share/doc/<package>/copyright` inside the image.

| What | Packages | Version built | Licence |
| --- | --- | --- | --- |
| Virtual screen and screen sharing | xvfb, x11vnc, x11-utils, x11-xserver-utils, dbus-x11 | Xvfb 21.1.16, x11vnc 0.9.17 | MIT/X11, GPL-2.0-or-later (x11vnc) |
| Desktop | xfce4 with its panel and window manager | 4.20 | GPL-2.0-or-later, LGPL-2.0-or-later |
| File manager | thunar | 4.20.2 | GPL-2.0-or-later |
| Terminal | xfce4-terminal | 1.1.4 | GPL-2.0-or-later |
| Text editor | mousepad | 0.6.3 | GPL-2.0-or-later |
| Image viewer | ristretto | 0.13.3 | GPL-2.0-or-later |
| Browser | chromium | 156 | BSD-3-Clause and others |
| Office | libreoffice-writer, -calc, -impress, -draw, -base, -math, -gtk3, python3-uno, libreoffice-script-provider-python | 26.8.3 | MPL-2.0 |
| Python | python3, python3-pip, python3-venv | 3.13.5 | PSF-2.0 |
| Python libraries from Debian | python3-odf, python3-xlib, python3-pyatspi with gir1.2-atspi-2.0 | odfpy 1.4.2, Xlib 0.33, pyatspi 2.46 | Apache-2.0 or GPL-2.0-or-later (odfpy), LGPL-2.1-or-later (Xlib), LGPL-2.0-or-later (pyatspi) |
| Video and audio tools | ffmpeg | 7.1.6 | GPL-2.0-or-later (Debian's build) |
| Image tools | imagemagick | 7.1.1 | ImageMagick licence (Apache-2.0 style) |
| PDF tools | poppler-utils, ghostscript | 25.03, 10.05 | GPL-2.0-or-later, AGPL-3.0-or-later |
| Driving the desktop | xdotool, xclip, wmctrl | | BSD-3-Clause, GPL-2.0-or-later, GPL-2.0-or-later |
| Command-line tools | git, curl, wget, jq, ripgrep, unzip, xz-utils, bzip2, procps, gnupg, ca-certificates, openssl | git 2.47, curl 8.14 | GPL-2.0-only (git), curl licence (MIT style), GPL-3.0-or-later (wget, gnupg), MIT (jq, ripgrep), Info-ZIP, 0BSD and others (xz), bzip2 licence, GPL-2.0-or-later (procps), MPL-2.0 (ca-certificates), Apache-2.0 (openssl) |
| Certificate tools | libnss3-tools (certutil) | 3.110 | MPL-2.0 |
| Settings tool | dconf-cli | 0.40 | LGPL-2.1-or-later |
| Graphics libraries | Mesa (libgl1-mesa-dri, libegl1, libopengl0, libglu1-mesa, mesa-utils), X and xcb libraries, libxkbcommon, libfontconfig1, libdbus-1-3, libnss3, libasound2 | Mesa 25.0.7 | MIT and similar, LGPL-2.1-or-later (libasound2), MPL-2.0 (libnss3) |
| Icons | breeze-icon-theme | 5.116 | LGPL-3.0-or-later |
| Fonts | fonts-noto-core, fonts-noto-cjk, fonts-noto-color-emoji, fonts-dejavu, fonts-crosextra-carlito, fonts-liberation | | OFL-1.1 (Noto, Carlito, Liberation), Bitstream Vera licence (DejaVu) |

The graphics libraries are there for the packs: programs that come as an AppImage or a tarball load them from the
system.

## Node.js

Node.js 22 (v22.23.5 when built) with npm 10, from the Docker official image. Licence: MIT, with the licences of
its bundled parts in `/usr/local/LICENSE`.

## From PyPI, in the Python environment `/opt/pyenv`

`python3` in a computer is this environment. It also sees Debian's Python packages.

| Library | Version | Licence |
| --- | --- | --- |
| pandas | 3.1.2 | BSD-3-Clause |
| numpy (with pandas) | 2.5.5 | BSD-3-Clause |
| scipy | 1.18.1 | BSD-3-Clause |
| matplotlib | 3.11.2 | Matplotlib licence (PSF style) |
| openpyxl | 3.1.5 | MIT |
| python-docx | 1.2.0 | MIT |
| python-pptx | 1.0.2 | MIT |
| ezdxf | 1.4.5 | MIT |
| what those need: contourpy, cycler, et_xmlfile, fonttools, kiwisolver, lxml, packaging, pillow, pyparsing, python-dateutil, typing_extensions, tzdata, xlsxwriter | | BSD, MIT, Apache-2.0, MIT-CMU (pillow) |

## ScrutifAI's own files

From this repository, under its licence:

| File in the image | From | What it does |
| --- | --- | --- |
| `/usr/local/bin/entrypoint.sh` | `images/linux-desktop-v1/entrypoint.sh` | Fills the home folder, starts the screen, the desktop and the screen sharing |
| `/opt/desk/desktop_mcp.py` | `images/linux-desktop-v1/desktop_mcp.py` | The desktop tools an agent uses (screenshot, click, type, `apps`, ...) |
| `/opt/desk/checkfile.py` | `images/linux-desktop-v1/checkfile.py` | Reads a result file back for the `check_file` tool |
| `/opt/desk/freeze.py` | `images/linux-desktop-v1/freeze.py` | Pauses and resumes the desktop's programs |
| `/opt/desk/smoke.sh` | `images/base/smoke.sh` | The image's own test |
| `/usr/local/lib/python3.13/dist-packages/desk_lo.py` | `images/linux-desktop-v1/desk_lo.py` | Python scripts drive the open LibreOffice window |
| `/usr/local/bin/soffice`, `/usr/local/bin/libreoffice` | written by the Dockerfile | Start LibreOffice so those scripts can reach it |
| `/usr/local/bin/gantt` | `images/linux-desktop-v1/gantt.py` | The project board of a job: a Calc workbook with a Gantt chart that stays open, kept by commands, and the record of the job as an Excel file |
| `/opt/desk/home-skel/` | `images/linux-desktop-v1/look`, `app-settings`, `guard.js` | The home folder a computer starts with: the desktop look, LibreOffice's settings, an empty certificate database for Chromium |
| `/usr/share/themes/ScrutifAI-Light`, `/usr/share/backgrounds/scrutifai` | `images/linux-desktop-v1/look` | The window theme, the wallpaper and the menu icon |
| `/knowledge/libreoffice/` | `images/linux-desktop-v1/knowledge/libreoffice` | Notes for the agent on LibreOffice |
| `/knowledge/gantt/` | `images/linux-desktop-v1/knowledge/gantt` | Notes for the agent on the project board |
| `/etc/scrutifai/base.json` | `images/base/base.json` | The image's version and its list of programs |

Two users: `agent` (uid 1000), who a computer runs as, and `recorder` (uid 1001), who records the screen.

## Not in the base

- Every program the full image has beyond the list above. Each is an app pack, or is listed as left out in
  `images/packs/README.md`.
- opencode. The full image has it for the hosted service's built-in agent. In the open edition the agent runs on
  the PC. `guard.js`, its guard plugin, is in the home skeleton so a pack could add opencode later.
- A Java runtime. Packs for Java programs install it.
- Debian's copies of pandas, SciPy and matplotlib for the system Python (`/usr/bin/python3`). The Python environment
  has them. A LibreOffice macro that imports pandas will not find it. Scripts started with `python3` do.
