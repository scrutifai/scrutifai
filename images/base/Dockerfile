# scrutifai-desktop-base. The small desktop every ScrutifAI computer starts from in the open edition.
# It holds the desktop, what drives and records it, a browser, LibreOffice, Python and Node. Every other program
# is an app pack (images/packs) that a PC adds when it builds its own image (images/local/README.md).
#
# No ScrutifAI certificate is in this image. The PC's own certificate goes in at the local build
# (images/local/certificate.dockerfile), and so do the proxy settings (images/local/finish.dockerfile): steps that
# download must run before those are set.
#
# Build, from the repository root (the build context is the images folder, so files are shared with
# images/linux-desktop-v1 and not copied):
#   docker build -f images/base/Dockerfile -t scrutifai-desktop-base:dev images
#
# A computer runs with a read-only root filesystem as user 1000, with tmpfs on /tmp and /home/agent
# (host_agent/docker_runner.py). entrypoint.sh fills the home folder from /opt/desk/home-skel at start.
#
# What is inside, with licences: images/base/CONTENTS.md. Keep that file in step with this one.
FROM node:22-trixie-slim

ARG BASE_VERSION=dev

ENV DEBIAN_FRONTEND=noninteractive \
    LANG=C.UTF-8 \
    DISPLAY=:1 \
    SCREEN_GEOMETRY=1280x800x24

# Debian 13 backports, for the packs whose project's latest release is there (LyX, ngspice, JOSM).
RUN printf 'Types: deb\nURIs: http://deb.debian.org/debian\nSuites: trixie-backports\nComponents: main\nSigned-By: /usr/share/keyrings/debian-archive-keyring.gpg\n' \
        > /etc/apt/sources.list.d/backports.sources

# The desktop: a virtual screen, the VNC stream, XFCE with its file manager, terminal, text editor and image viewer,
# Chromium and fonts.
RUN apt-get update && apt-get install -y --no-install-recommends \
        xvfb x11vnc tigervnc-viewer xdotool x11-utils x11-xserver-utils imagemagick dbus-x11 \
        xfce4 xfce4-terminal thunar mousepad ristretto \
        chromium fonts-noto-core fonts-noto-cjk fonts-noto-color-emoji fonts-dejavu \
        python3 python3-pip python3-venv curl wget jq ca-certificates unzip procps git gnupg \
    && (apt-get purge -y xfce4-screensaver light-locker xfce4-power-manager || true) \
    && apt-get autoremove -y && rm -rf /var/lib/apt/lists/*

# What drives, checks and records the desktop:
#   libnss3-tools            certutil, for Chromium's certificate database (the local build adds the PC's certificate)
#   ripgrep                  fast text search for the agent
#   python3-xlib             freeze.py reads the X server
#   xclip, wmctrl            the desktop `type` tool pastes long text; list, raise and close windows
#   python3-pyatspi, gir1.2-atspi-2.0   the desktop `elements` tool reads a window's controls
#   python3-odf              checkfile.py reads OpenDocument files
#   poppler-utils, ghostscript          check_file reads PDFs; the run-end previews draw PDF pages
#   ffmpeg                   the screen recorder (host_agent/supervisor.py), and video work in general
#   dconf-cli                packs set GNOME app settings through /etc/dconf/db/local.d
#   xz-utils, bzip2          packs unpack downloads
#   Carlito, Liberation      the metrics of Calibri and Arial, so office files lay out as in Microsoft Office
# Graphics libraries that unpacked AppImages and tarballs load from the system (the packs rely on them), and the
# Breeze icons the desktop look uses.
RUN apt-get update && apt-get install -y --no-install-recommends \
        libnss3-tools ripgrep python3-xlib xclip wmctrl python3-pyatspi gir1.2-atspi-2.0 python3-odf \
        poppler-utils ghostscript ffmpeg dconf-cli xz-utils bzip2 fonts-crosextra-carlito fonts-liberation \
        libgl1-mesa-dri libegl1 libopengl0 libglu1-mesa mesa-utils libxi6 libxxf86vm1 libxfixes3 libxrender1 \
        libxkbcommon0 libxkbcommon-x11-0 libsm6 libxcb-cursor0 libxcb-icccm4 libxcb-image0 libxcb-keysyms1 \
        libxcb-randr0 libxcb-render-util0 libxcb-shape0 libxcb-xinerama0 libxcb-xkb1 libfontconfig1 libdbus-1-3 \
        libnss3 libasound2 breeze-icon-theme \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /etc/dconf/profile /etc/dconf/db/local.d \
    && printf 'user-db:user\nsystem-db:local\n' > /etc/dconf/profile/user \
    && dconf update && chmod -R a+rX /etc/dconf

# LibreOffice, with Python scripting of the open window (desk_lo.py). The soffice and libreoffice wrappers make
# every LibreOffice start listen on 127.0.0.1 port 2002 for those scripts, whoever starts it.
# From Debian 13 itself: its security archive carries LibreOffice 26.8, the same release the full image takes from
# backports. (On 2026-12-23 the backports copy could not be installed: its libexttextcat was half published.)
ENV QT_LINUX_ACCESSIBILITY_ALWAYS_ON=1
RUN apt-get update && apt-get install -y --no-install-recommends \
        libreoffice-calc libreoffice-writer libreoffice-impress libreoffice-draw libreoffice-base libreoffice-math \
        libreoffice-gtk3 python3-uno libreoffice-script-provider-python \
    && rm -rf /var/lib/apt/lists/* \
    && for name in soffice libreoffice; do \
        printf '#!/bin/sh\n# Listen for Python-UNO scripts (desk_lo.py) so they can drive the open window.\nexec /usr/bin/%s "--accept=socket,host=127.0.0.1,port=2002;urp;StarOffice.ComponentContext" "$@"\n' "$name" \
            > /usr/local/bin/$name && chmod 755 /usr/local/bin/$name; \
    done

# Python libraries in a virtual environment that sees Debian's system packages (uno, pyatspi, Xlib, odf) and comes
# first in PATH, so `python3` is this one. Packs add to it with /opt/pyenv/bin/pip. Same versions as the full image.
RUN python3 -m venv --system-site-packages /opt/pyenv \
    && /opt/pyenv/bin/pip install --no-cache-dir \
        pandas==3.1.2 scipy==1.18.1 matplotlib==3.11.2 openpyxl==3.1.5 python-docx==1.2.0 python-pptx==1.0.2 \
        ezdxf==1.4.5 \
    && chmod -R a+rX /opt/pyenv
ENV PATH=/opt/pyenv/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
COPY linux-desktop-v1/desk_lo.py /usr/local/lib/python3.13/dist-packages/desk_lo.py
RUN chmod 644 /usr/local/lib/python3.13/dist-packages/desk_lo.py \
    && python3 -c "import uno, openpyxl, docx, pptx, odf, ezdxf, pyatspi, pandas, scipy, matplotlib, desk_lo" \
    && fc-list | grep -q Carlito

# The agent user has uid 1000 so a --tmpfs /home/agent mounted with uid=1000 belongs to it.
# The base image's "node" user holds uid 1000, so it goes.
RUN userdel -r node \
    && useradd -m -u 1000 -s /bin/bash agent

# The screen recorder is another user, so the agent cannot alter or stop the recording.
# In a run /rec is a 0700 tmpfs owned by uid 1001. The folder here only has to exist under --read-only.
RUN useradd -r -u 1001 -M -d /rec -s /usr/sbin/nologin recorder \
    && mkdir /rec && chown 1001:1001 /rec && chmod 700 /rec

# Chromium cannot use its own sandbox inside an unprivileged container. All its traffic goes to the proxy.
# It never offers to save a password: a saved one would sit in the home folder, which the agent can read.
RUN echo 'export CHROMIUM_FLAGS="$CHROMIUM_FLAGS --no-sandbox --disable-dev-shm-usage --no-first-run --no-default-browser-check --password-store=basic --start-maximized --test-type --disable-sync --proxy-server=http://scrutifai-egress:8080"' \
        > /etc/chromium.d/agent-desk \
    && mkdir -p /etc/chromium/policies/managed \
    && echo '{"PasswordManagerEnabled": false}' > /etc/chromium/policies/managed/scrutifai.json \
    && chmod 644 /etc/chromium/policies/managed/scrutifai.json

# The private login window (login.py) runs as a third user, so the agent cannot read the passwords and cookies in it.
# Its browser rules are readable by that user only: the agent's own Chromium keeps its developer tools.
RUN groupadd -g 1002 login && useradd -r -u 1002 -g 1002 -M -d /login -s /usr/sbin/nologin login
COPY linux-desktop-v1/login-policy.json /etc/chromium/policies/managed/login.json
RUN chown 0:1002 /etc/chromium/policies/managed/login.json && chmod 640 /etc/chromium/policies/managed/login.json

# The home skeleton. entrypoint.sh copies it into the tmpfs home at start.
#   .pki/nssdb: Chromium's certificate database, empty here. The local build adds the PC's certificate to it.
#   .config/opencode/plugins/guard.js: the guard for opencode, should a pack add opencode. It is not in the base.
#   LibreOffice settings that skip its first-start dialogs (Tip of the Day, What's New, Document Recovery).
COPY linux-desktop-v1/guard.js /opt/desk/home-skel/.config/opencode/plugins/guard.js
COPY linux-desktop-v1/app-settings/home/.config/libreoffice/ /opt/desk/home-skel/.config/libreoffice/
RUN mkdir -p /opt/desk/home-skel/.pki/nssdb \
    && certutil -d sql:/opt/desk/home-skel/.pki/nssdb -N --empty-password \
    && mkdir -p /opt/desk/home-skel/output /opt/desk/home-skel/files /opt/desk/home-skel/scripts \
        /opt/desk/home-skel/Desktop \
    && chmod -R a+rX /opt/desk/home-skel

# The desktop look "L1 Clear light" (linux-desktop-v1/look): a light wallpaper, one dock at the bottom centre, light
# title bars, Breeze icons, a light terminal. The dock of the full image has Firefox and Blender on it. Neither is
# in the base, so here the dock has Chromium and no Blender.
RUN --mount=type=bind,source=linux-desktop-v1/look,target=/look \
    mkdir -p /usr/share/themes /usr/share/backgrounds/scrutifai /opt/desk/home-skel/.config \
    && cp -r /look/themes/ScrutifAI-Light /usr/share/themes/ScrutifAI-Light \
    && cp /look/wallpaper.png /look/menu.svg /usr/share/backgrounds/scrutifai/ \
    && cp -r /look/home/.config/. /opt/desk/home-skel/.config/ \
    && panel=/opt/desk/home-skel/.config/xfce4/xfconf/xfce-perchannel-xml/xfce4-panel.xml \
    && sed -i -e 's/"firefox\.desktop"/"chromium.desktop"/' -e '/"blender\.desktop"/d' \
        -e '/<value type="int" value="8"\/>/d' "$panel" \
    && grep -q '"chromium.desktop"' "$panel" && ! grep -q 'firefox\|blender\|value="8"' "$panel" \
    && test -f /usr/share/applications/chromium.desktop \
    && for d in /usr/share/themes/ScrutifAI-Light /usr/share/backgrounds/scrutifai \
        /opt/desk/home-skel/.config/xfce4 /opt/desk/home-skel/.config/gtk-3.0; do \
        find "$d" -type d -exec chmod 755 {} + && find "$d" -type f -exec chmod 644 {} + || exit 1; done \
    && test -f /usr/share/themes/ScrutifAI-Light/xfwm4/themerc \
    && ! grep -rq /home/agent /opt/desk/home-skel/.config/xfce4 /opt/desk/home-skel/.config/gtk-3.0

# The Knowledge Database: short notes the agent searches with grep. The base holds the notes for its own programs.
# A pack brings the notes for its program (images/packs/<id>/knowledge goes to /knowledge/<id>).
COPY linux-desktop-v1/knowledge/libreoffice /knowledge/libreoffice
COPY linux-desktop-v1/knowledge/gantt /knowledge/gantt
RUN chmod -R a+rX /knowledge

# gantt: the project board of a job, kept by commands. It draws a Calc workbook that stays open on the desktop and
# writes the record of the job as an Excel file (uno and openpyxl, both above). One file, the same one that the
# community pack "gantt" installs on a computer whose image does not have it yet.
COPY linux-desktop-v1/gantt.py /usr/local/bin/gantt
RUN chmod 755 /usr/local/bin/gantt && gantt --version \
    && python3 -c "import importlib.machinery as m, importlib.util as u; l = m.SourceFileLoader('gantt', '/usr/local/bin/gantt'); g = u.module_from_spec(u.spec_from_loader('gantt', l)); l.exec_module(g); import uno, openpyxl"

# The tools that drive the desktop, last, so a change rebuilds only these small layers.
#   /etc/scrutifai/base.json   this image's version and its own programs
#   /etc/scrutifai/packs/      one record per installed pack, written by the pack's install (images/packs/lib.sh)
#   /etc/scrutifai/packs.json  written by the local build's last step: what this computer has (desktop_mcp.py reads it)
# The click and key recorder of a takeover (linux-desktop-v1/inputlog.py) is not part of this image.
COPY linux-desktop-v1/desktop_mcp.py linux-desktop-v1/checkfile.py linux-desktop-v1/freeze.py linux-desktop-v1/login.py \
    base/smoke.sh /opt/desk/
COPY linux-desktop-v1/entrypoint.sh /usr/local/bin/entrypoint.sh
COPY base/base.json /etc/scrutifai/base.json
RUN chmod 755 /usr/local/bin/entrypoint.sh /opt/desk/desktop_mcp.py /opt/desk/checkfile.py \
        /opt/desk/freeze.py /opt/desk/login.py /opt/desk/smoke.sh \
    && mkdir -p /etc/scrutifai/packs \
    && sed -i "s/\"version\": \"dev\"/\"version\": \"$BASE_VERSION\"/" /etc/scrutifai/base.json \
    && python3 -c 'import json; d = json.load(open("/etc/scrutifai/base.json")); assert d["version"] and d["apps"]' \
    && chmod -R a+rX /etc/scrutifai \
    && ! ls /usr/local/share/ca-certificates/ 2>/dev/null | grep -q .

USER agent
WORKDIR /home/agent
EXPOSE 5900
ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
