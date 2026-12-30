# scrutifai-desktop:v1. One sealed Linux desktop per run, with opencode inside it.
# opencode drives the screen through desktop_mcp.py (xdotool). The user watches through x11vnc.
# The only route out is the egress proxy scrutifai-egress:8080. No secrets live in this image.
#
# Build: bash scripts/make_proxy_ca.sh first (it writes proxy-ca.crt into this folder).
#
# Run flags (Global Constraints): --read-only --security-opt no-new-privileges --pids-limit 4096
#   --tmpfs /tmp:rw,noexec,size=2g --tmpfs /home/agent:rw,noexec,size=8g,uid=1000 --shm-size=2g
#
# EXTRA_TMPFS_PATHS (writable paths beyond /tmp and /home/agent that the apps need under --read-only):
#   (none). The smoke test passes every check with only the two tmpfs mounts above.
#
# Recorder: plain ffmpeg as the recorder user (uid 1001), writing to --tmpfs /rec:rw,noexec,size=2g,uid=1001,mode=0700.
#
# App versions (2026-12-07): every app is the latest stable release its project publishes for Linux, except where
# that release is source code only. Those come from Debian 13 (trixie) or its backports. Apps from their own
# project are listed in upstream-apps.txt; the rest are the apt layers below.

# LibreDWG (dwg2dxf, dxf2dwg, dwgread and friends) is not packaged in Debian, so it is built here from the GNU
# release and only its installed files are copied into the desktop below.
FROM debian:trixie AS libredwg
ARG LIBREDWG_SHA256=fa24ad4798fcb68ac3432bc6658f037a58d094bde764fa2ca32d86a25266b48d
RUN apt-get update && apt-get install -y --no-install-recommends build-essential ca-certificates curl pkg-config xz-utils \
    && curl -fsSL -o /tmp/libredwg.tar.xz https://github.com/LibreDWG/libredwg/releases/download/0.15/libredwg-0.15.tar.xz \
    && echo "$LIBREDWG_SHA256  /tmp/libredwg.tar.xz" | sha256sum -c - \
    && tar -xJf /tmp/libredwg.tar.xz -C /tmp \
    && cd /tmp/libredwg-0.15 \
    && ./configure --prefix=/usr/local --disable-bindings --disable-python --disable-docs --disable-static \
    && make -j"$(nproc)" \
    && make install-strip DESTDIR=/out \
    && rm -rf /out/usr/local/include /out/usr/local/lib/pkgconfig /out/usr/local/share

# Valentina (clothing patterns): Debian 13 dropped it and its Linux download needs a paid subscription, so it is built
# from the GPL source release with Qbs and Qt 6.
FROM debian:trixie AS valentina
ARG VALENTINA_SHA256=9ac060e7679088ca091326a2a9ea40a20f2d0fa7c2e55ecd408016accf1e8413
RUN apt-get update && apt-get install -y --no-install-recommends build-essential ca-certificates curl pkg-config \
        qbs qt6-base-dev qt6-base-private-dev qt6-base-dev-tools qmake6 qt6-l10n-tools libqt6svg6-dev qt6-tools-dev \
        qt6-tools-dev-tools libxerces-c-dev git \
    && curl -fsSL -o /tmp/valentina.tar.gz https://gitlab.com/smart-pattern/valentina/-/archive/v1.0.5/valentina-v1.0.5.tar.gz \
    && echo "$VALENTINA_SHA256  /tmp/valentina.tar.gz" | sha256sum -c - \
    && tar -xzf /tmp/valentina.tar.gz -C /tmp \
    && cd /tmp/valentina-v1.0.5 \
    && qbs setup-toolchains /usr/bin/g++ gcc \
    && qbs setup-qt /usr/bin/qmake6 qt6 \
    && qbs config profiles.qt6.baseProfile gcc \
    && qbs config defaultProfile qt6 \
    && qbs build -f valentina.qbs -d /tmp/build --jobs "$(nproc)" profile:qt6 config:release \
        modules.buildconfig.enableCcache:false --force-probe-execution \
    && qbs install -d /tmp/build --no-build --install-root /out/opt/valentina profile:qt6 config:release

# FastTree: one C file. Built here (with OpenMP as FastTreeMP) because the project's prebuilt binary needs AVX2.
FROM debian:trixie AS fasttree
ARG FASTTREE_SHA256=975202a6b74c9996af871404ff043bb2152edcbda539035662514bc12d1f3431
RUN apt-get update && apt-get install -y --no-install-recommends build-essential ca-certificates curl \
    && curl -fsSL -o /tmp/FastTree.c https://raw.githubusercontent.com/morgannprice/fasttree/v2.2.0/FastTree.c \
    && echo "$FASTTREE_SHA256  /tmp/FastTree.c" | sha256sum -c - \
    && mkdir -p /out/usr/local/bin \
    && gcc -O3 -finline-functions -funroll-loops -o /out/usr/local/bin/FastTree /tmp/FastTree.c -lm \
    && gcc -O3 -finline-functions -funroll-loops -DOPENMP -fopenmp -o /out/usr/local/bin/FastTreeMP /tmp/FastTree.c -lm \
    && ln -s FastTree /out/usr/local/bin/fasttree

# Apps from their own projects (upstream-apps.txt): downloaded, checked and unpacked here, so the desktop below
# copies only the unpacked apps and not the downloads.
FROM debian:trixie-slim AS fetch
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl xz-utils bzip2 unzip libarchive-tools \
    && rm -rf /var/lib/apt/lists/*
COPY upstream-apps.txt fetch_apps.sh /fetch/
RUN --mount=type=cache,target=/cache bash /fetch/fetch_apps.sh /fetch/upstream-apps.txt

FROM node:22-trixie-slim

ENV DEBIAN_FRONTEND=noninteractive \
    LANG=C.UTF-8 \
    DISPLAY=:1 \
    SCREEN_GEOMETRY=1280x800x24

# Debian 13 backports: LibreOffice, LyX, ngspice and JOSM are at their projects' latest release there.
RUN printf 'Types: deb\nURIs: http://deb.debian.org/debian\nSuites: trixie-backports\nComponents: main\nSigned-By: /usr/share/keyrings/debian-archive-keyring.gpg\n' \
        > /etc/apt/sources.list.d/backports.sources

RUN apt-get update && apt-get install -y --no-install-recommends \
        xvfb x11vnc tigervnc-viewer xdotool x11-utils x11-xserver-utils imagemagick dbus-x11 \
        xfce4 xfce4-terminal thunar mousepad ristretto \
        chromium fonts-noto-core fonts-noto-cjk fonts-noto-color-emoji fonts-dejavu \
        python3 python3-pip python3-venv curl wget jq ca-certificates unzip procps git gnupg \
    && (apt-get purge -y xfce4-screensaver light-locker xfce4-power-manager || true) \
    && apt-get autoremove -y && rm -rf /var/lib/apt/lists/*

# Tools the run needs that the prototype did not:
#   libnss3-tools  certutil, to trust the proxy CA in Chromium's NSS database
#   ripgrep        opencode's grep/glob tools; without it opencode downloads rg from GitHub at first use
#                  (the proxy blocks that host, and home is noexec)
#   python3-xlib   inputlog.py reads input events through the X RECORD extension
# Graphics libraries the unpacked AppImages and tarballs load from the system, and a Java runtime for the Java apps
# (Freeplane, Jmol, Jalview, OmegaT, PlantUML, JOSM, Sweet Home 3D).
RUN apt-get update && apt-get install -y --no-install-recommends libnss3-tools ripgrep python3-xlib \
        libgl1-mesa-dri libegl1 libopengl0 libglu1-mesa mesa-utils xz-utils libxi6 libxxf86vm1 libxfixes3 libxrender1 \
        libxkbcommon0 libxkbcommon-x11-0 libsm6 libxcb-cursor0 libxcb-icccm4 libxcb-image0 libxcb-keysyms1 \
        libxcb-randr0 libxcb-render-util0 libxcb-shape0 libxcb-xinerama0 libxcb-xkb1 libfontconfig1 libdbus-1-3 \
        libnss3 libasound2 breeze-icon-theme default-jre \
        libqt6widgets6 libqt6svg6 libqt6openglwidgets6 libqt6network6 libqt6concurrent6 libqt6xml6 libqt6printsupport6 \
        qt6-qpa-plugins libxerces-c3.2t64 \
    && rm -rf /var/lib/apt/lists/*

# Apps from Debian 13, whose newest release is source code only or matches Debian's own version.
#   kicad-symbols/footprints/templates are not here: the KiCad AppImage carries its own libraries.
#   Not here: Maxima and wxMaxima. Debian builds Maxima on GCL, which must turn off address randomisation
#   with personality(); Docker's default seccomp profile blocks that call and Maxima segfaults at start.
#   fonts-freefont-otf: Octave hard-codes FreeSans.otf and every plot fails without it.
RUN apt-get update && apt-get install -y --no-install-recommends \
        octave octave-statistics fonts-freefont-otf ffmpeg frei0r-plugins \
        openscad solvespace gtkwave pulseview fritzing prusa-slicer colmap sweethome3d cloudcompare \
        pspp gretl pymol grass saga gdal-bin marble \
        inkscape hugin handbrake \
        gnumeric texlive-latex-recommended okular evince pdfarranger gnucash kmymoney planner vym dia graphviz \
        geany sqlitebrowser clustalo phyml \
    && apt-get install -y --no-install-recommends -t trixie-backports \
        libreoffice-calc libreoffice-writer libreoffice-impress libreoffice-draw libreoffice-base libreoffice-math \
        libreoffice-gtk3 python3-uno libreoffice-script-provider-python lyx ngspice josm \
    && rm -rf /var/lib/apt/lists/*

# Apps from their projects' own apt repositories. Each signing key is pinned by its sha256.
#   R 4.6 from CRAN (suite trixie-cran46). Debian's r-cran-ape is built for R 4.5, so ape is built from CRAN.
#   QGIS 4.4 from qgis.org.
#   Firefox (regular release) from Mozilla, pinned above Debian's firefox-esr.
#   OpenFOAM v2512 (openfoam.com line) from OpenCFD: the newest final release in its Debian 13 repository.
ARG CRAN_KEY_SHA256=97f2481b3a9352bc48034efebc3489833d3a76ba7946cb6537a81c022dec3c91
ARG QGIS_KEY_SHA256=73ad65737e591415d2f1984d48960fef625b6657f9d061d9f10b8c09cf271102
ARG MOZILLA_KEY_SHA256=3ecc63922b7795eb23fdc449ff9396f9114cb3cf186d6f5b53ad4cc3ebfbb11f
ARG OPENFOAM_KEY_SHA256=e6ddd89ed33131a4fc63460cb131ae7416a2a0062b590f4237121598626edf86
RUN mkdir -p /etc/apt/keyrings \
    && curl -fsSL -o /etc/apt/keyrings/cran.asc "https://keyserver.ubuntu.com/pks/lookup?op=get&search=0xBA4EE5DE858FFFA7CFD8563908FC7B745769E9E4" \
    && curl -fsSL -o /etc/apt/keyrings/qgis-archive-keyring.gpg https://download.qgis.org/downloads/qgis-archive-keyring.gpg \
    && curl -fsSL -o /etc/apt/keyrings/mozilla.asc https://packages.mozilla.org/apt/repo-signing-key.gpg \
    && curl -fsSL -o /tmp/openfoam.asc https://dl.openfoam.com/pubkey.gpg \
    && printf '%s  %s\n' "$CRAN_KEY_SHA256" /etc/apt/keyrings/cran.asc "$QGIS_KEY_SHA256" /etc/apt/keyrings/qgis-archive-keyring.gpg \
        "$MOZILLA_KEY_SHA256" /etc/apt/keyrings/mozilla.asc "$OPENFOAM_KEY_SHA256" /tmp/openfoam.asc | sha256sum -c - \
    && gpg --dearmor -o /etc/apt/keyrings/openfoam.gpg /tmp/openfoam.asc && rm /tmp/openfoam.asc \
    && echo 'deb [signed-by=/etc/apt/keyrings/cran.asc] https://cloud.r-project.org/bin/linux/debian trixie-cran46/' > /etc/apt/sources.list.d/cran.list \
    && echo 'deb [signed-by=/etc/apt/keyrings/qgis-archive-keyring.gpg] https://qgis.org/debian trixie main' > /etc/apt/sources.list.d/qgis.list \
    && echo 'deb [signed-by=/etc/apt/keyrings/mozilla.asc] https://packages.mozilla.org/apt mozilla main' > /etc/apt/sources.list.d/mozilla.list \
    && printf 'Package: *\nPin: origin packages.mozilla.org\nPin-Priority: 1000\n' > /etc/apt/preferences.d/mozilla \
    && echo 'deb [signed-by=/etc/apt/keyrings/openfoam.gpg] https://dl.openfoam.com/repos/deb trixie main' > /etc/apt/sources.list.d/openfoam.list \
    && apt-get update && apt-get install -y --no-install-recommends \
        r-base r-base-dev qgis python3-qgis firefox openfoam2512-default \
    && Rscript -e 'install.packages("ape", repos = "https://cloud.r-project.org", lib = "/usr/local/lib/R/site-library"); stopifnot(packageVersion("ape") >= "5.8.1")' \
    && rm -rf /var/lib/apt/lists/* /tmp/Rtmp*

# Apps from their own projects (upstream-apps.txt), unpacked in the fetch stage. Each command=path pair becomes a
# launcher in /usr/local/bin; .deb files are installed with apt so their dependencies come from Debian 13.
COPY --from=fetch /out/opt/ /opt/
COPY --from=fetch /out/debs/ /tmp/debs/
COPY --from=libredwg /out/usr/local/ /usr/local/
COPY --from=valentina /out/opt/valentina/usr/local/ /usr/local/
COPY --from=fasttree /out/usr/local/bin/ /usr/local/bin/
COPY upstream-apps.txt labplot-launcher.sh /opt/desk/
RUN apt-get update && apt-get install -y --no-install-recommends /tmp/debs/*.deb \
    && rm -rf /tmp/debs /var/lib/apt/lists/* \
    && ldconfig \
    && grep -vE '^\s*(#|$)' /opt/desk/upstream-apps.txt | while read -r name kind sha url cmds; do \
        for pair in $cmds; do \
            cmd=${pair%%=*}; path=/opt/$name/${pair#*=}; \
            test -e "$path" || { echo "missing $path" >&2; exit 1; }; \
            printf '#!/bin/sh\nexec %s "$@"\n' "$path" > /usr/local/bin/$cmd && chmod 755 /usr/local/bin/$cmd; \
        done; \
    done \
    && printf '#!/bin/sh\nexec java -jar /opt/plantuml/plantuml.jar "$@"\n' > /usr/local/bin/plantuml \
    && printf '#!/bin/sh\nexec java -jar /opt/omegat/OmegaT.jar "$@"\n' > /usr/local/bin/omegat \
    && printf '#!/bin/sh\n# --skip-dialogs answers No to the first-start Python setup and plugin update questions.\nexec /opt/avogadro/AppRun --skip-dialogs "$@"\n' > /usr/local/bin/avogadro2 \
    && chmod 755 /usr/local/bin/plantuml /usr/local/bin/omegat /usr/local/bin/avogadro2 \
    && ! ldd /usr/local/bin/valentina | grep "not found" \
    && cp /opt/desk/labplot-launcher.sh /usr/local/bin/labplot && cp /opt/desk/labplot-launcher.sh /usr/local/bin/labplot2 \
    && chmod 755 /usr/local/bin/labplot /usr/local/bin/labplot2

# Blender from blender.org, with Bonsai (BIM) for Blender's Python 3.13 in its system extensions repo, on the
# read-only root. Blender unpacks an extension's wheels (native .so files and binaries) into
# <user extensions>/.local, which defaults to the noexec home, so BLENDER_USER_EXTENSIONS moves that folder to the
# root filesystem too. Enabling Bonsai writes userpref.blend, which goes into the home skeleton through HOME.
# (`extension install-file` refuses the system repo, so the unpacked add-on is moved there by hand.)
ENV BLENDER_USER_EXTENSIONS=/opt/blender-extensions
RUN printf '#!/bin/sh\n# The GPU path (Mesa d3d12) reports OpenGL 4.2; Blender needs 4.3 and runs fine with the override.\nexport MESA_GL_VERSION_OVERRIDE=4.3 MESA_GLSL_VERSION_OVERRIDE=430\nexec /opt/blender/blender "$@"\n' > /usr/local/bin/blender \
    && chmod +x /usr/local/bin/blender \
    && cp /opt/blender/blender.desktop /usr/share/applications/ \
    && cp /opt/blender/blender.svg /usr/share/icons/hicolor/scalable/apps/ \
    && bv=$(ls -d /opt/blender/[0-9]* | head -n 1) \
    && mkdir -p "$bv/extensions/system" && mv /opt/bonsai "$bv/extensions/system/bonsai" \
    && mkdir -p /opt/desk/home-skel "$BLENDER_USER_EXTENSIONS/user_default" "$BLENDER_USER_EXTENSIONS/blender_org" \
    && HOME=/opt/desk/home-skel blender --background --factory-startup --python-exit-code 1 --python-expr \
        'import bpy; bpy.ops.preferences.addon_enable(module="bl_ext.system.bonsai"); bpy.ops.wm.save_userpref()' \
    && test -f "/opt/desk/home-skel/.config/blender/$(basename "$bv")/config/userpref.blend" \
    && test -d "$BLENDER_USER_EXTENSIONS/.local/lib/python3.13/site-packages/ifcopenshell"
# Bonsai sets the executable bit on its bundled binaries every time it registers. On a read-only root that
# chmod fails and Bonsai does not load, so the bits are set here and the chmod runs only when one is missing.
RUN <<'EOF'
set -e
sp="$BLENDER_USER_EXTENSIONS/.local/lib/python3.13/site-packages"
chmod a+x "$sp"/pyradiance/bin/* "$sp"/bonsai/libs/bin/*
python3 - "$sp" <<'PY'
import pathlib, sys
sp = pathlib.Path(sys.argv[1])
patches = [
    (sp / "bonsai/bim/module/light/__init__.py",
     "                    file.chmod(file.stat().st_mode | stat.S_IEXEC)\n",
     "                    if not file.stat().st_mode & stat.S_IEXEC:\n"
     "                        file.chmod(file.stat().st_mode | stat.S_IEXEC)\n"),
    (sp / "bonsai/tool/blender.py",
     "                            os.chmod(file_path, current_permissions | 0o100)\n",
     "                            if not current_permissions & 0o100:\n"
     "                                os.chmod(file_path, current_permissions | 0o100)\n"),
]
for path, old, new in patches:
    text = path.read_text()
    assert text.count(old) == 1, f"Bonsai patch target not found in {path}"
    path.write_text(text.replace(old, new))
PY
EOF

# Python libraries and the Python apps (Spyder, Jupyter Notebook) at their latest releases, in a virtual environment
# that sees Debian's system packages (uno, pyatspi, Xlib, odf) and comes first in PATH, so `python3` is this one.
# jupyter_core and PyQt5 are installed again inside it because pip counts Debian's copies as present: Debian's
# jupyter_core has no `jupyter` command here and Debian's PyQt5 lacks QtSvg, which Spyder needs.
RUN python3 -m venv --system-site-packages /opt/pyenv \
    && /opt/pyenv/bin/pip install --no-cache-dir \
        pandas==3.1.2 scipy==1.18.1 matplotlib==3.11.2 biopython==1.88 ezdxf==1.4.5 openpyxl==3.1.5 python-docx==1.2.0 \
        spyder==6.1.9 notebook==7.6.6 \
    && /opt/pyenv/bin/pip install --no-cache-dir --ignore-installed jupyter_core "pyqt5>=5.15,<5.16" "pyqtwebengine>=5.15,<5.16" \
    && /opt/pyenv/bin/jupyter --version \
    && chmod -R a+rX /opt/pyenv
ENV PATH=/opt/pyenv/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

RUN npm install -g opencode-ai@1.19.5 && npm cache clean --force

# The agent user has uid 1000 so a --tmpfs /home/agent mounted with uid=1000 belongs to it.
# The base image's "node" user holds uid 1000, so it goes.
RUN userdel -r node \
    && useradd -m -u 1000 -s /bin/bash agent

# The screen recorder is another user, so the agent cannot alter or stop the recording that may become public.
# In a run /rec is a 0700 tmpfs owned by uid 1001. The folder here only has to exist under --read-only.
RUN useradd -r -u 1001 -M -d /rec -s /usr/sbin/nologin recorder \
    && mkdir /rec && chown 1001:1001 /rec && chmod 700 /rec

# The proxy CA: system store (curl, Python, git), Node/Bun via NODE_EXTRA_CA_CERTS, Chromium via NSS below.
COPY proxy-ca.crt /usr/local/share/ca-certificates/scrutifai-egress.crt
RUN update-ca-certificates

# Chromium cannot use its own sandbox inside an unprivileged container. All its traffic goes to the proxy.
RUN echo 'export CHROMIUM_FLAGS="$CHROMIUM_FLAGS --no-sandbox --disable-dev-shm-usage --no-first-run --no-default-browser-check --password-store=basic --start-maximized --test-type --disable-sync --proxy-server=http://scrutifai-egress:8080"' \
        > /etc/chromium.d/agent-desk

# The private login window (login.py) runs as a third user, so the agent cannot read the passwords and cookies in it.
# Its browser rules are readable by that user only: the agent's own Chromium keeps its developer tools.
RUN groupadd -g 1002 login && useradd -r -u 1002 -g 1002 -M -d /login -s /usr/sbin/nologin login
COPY login-policy.json /etc/chromium/policies/managed/login.json
RUN chown 0:1002 /etc/chromium/policies/managed/login.json && chmod 640 /etc/chromium/policies/managed/login.json

# The rest of the home skeleton. entrypoint.sh copies it into the tmpfs home at start.
#   .config/opencode: guard.js plus @opencode-ai/plugin preinstalled, because opencode installs that package
#     into every config folder at start unless node_modules and the lock file already list it.
#   .pki/nssdb: Chromium's certificate database with the proxy CA trusted.
COPY guard.js /opt/desk/home-skel/.config/opencode/plugins/guard.js
RUN cd /opt/desk/home-skel/.config/opencode \
    && npm install --save-exact --ignore-scripts --no-audit --no-fund @opencode-ai/plugin@1.19.5 \
    && npm cache clean --force \
    && mkdir -p /opt/desk/home-skel/.pki/nssdb \
    && certutil -d sql:/opt/desk/home-skel/.pki/nssdb -N --empty-password \
    && certutil -d sql:/opt/desk/home-skel/.pki/nssdb -A -t "C,," -n scrutifai-egress \
        -i /usr/local/share/ca-certificates/scrutifai-egress.crt \
    && mkdir -p /opt/desk/home-skel/output /opt/desk/home-skel/files /opt/desk/home-skel/scripts \
        /opt/desk/home-skel/Desktop \
    && chmod -R a+rX /opt/desk/home-skel

COPY desktop_mcp.py inputlog.py smoke.sh /opt/desk/
COPY entrypoint.sh /usr/local/bin/entrypoint.sh
RUN chmod 755 /usr/local/bin/entrypoint.sh /opt/desk/desktop_mcp.py /opt/desk/inputlog.py /opt/desk/smoke.sh

# Firefox keeps its own proxy and certificate settings, so a policy sends it through the egress proxy,
# trusts the proxy CA and turns off saved passwords, as the Chromium setup below does.
RUN mkdir -p /etc/firefox/policies \
    && printf '%s\n' '{"policies": {' \
        '"Proxy": {"Mode": "manual", "HTTPProxy": "scrutifai-egress:8080", "UseHTTPProxyForAllProtocols": true, "Locked": true},' \
        '"Certificates": {"Install": ["/usr/local/share/ca-certificates/scrutifai-egress.crt"]},' \
        '"PasswordManagerEnabled": false, "DisableAppUpdate": true, "DisableTelemetry": true,' \
        '"DontCheckDefaultBrowser": true, "OverrideFirstRunPage": "", "OverridePostUpdatePage": ""}}' \
        > /etc/firefox/policies/policies.json \
    && python3 -c 'import json; json.load(open("/etc/firefox/policies/policies.json"))'

# Debian's /usr/bin/fritzing sets up the parts folder in the home folder, then copies the Fritzing binary there
# and runs it. Home is noexec in a run, so that last step fails. This launcher keeps the setup, skips the copy and the
# version check that runs the copy, and runs the binary from /usr/bin with the app and parts folders named.
# /usr/local/bin comes first in PATH.
RUN <<'EOF'
set -e
sed -e '/^global_version=/,$d' -e 's#cp ${FRITZING_REAL} ${LOCAL_FRITZING}/app/Fritzing#true#' /usr/bin/fritzing > /usr/local/lib/fritzing-setup.sh
grep -q '^exec ' /usr/local/lib/fritzing-setup.sh && exit 1
grep -q 'cp ${FRITZING_REAL}' /usr/local/lib/fritzing-setup.sh && exit 1
cat > /usr/local/bin/fritzing <<'SH'
#!/bin/sh
sh /usr/local/lib/fritzing-setup.sh
L="$HOME/.local/lib/fritzing"
exec /usr/bin/fritzing.real -f "$L/app" -parts "$L/fritzing-parts" "$@"
SH
chmod 755 /usr/local/bin/fritzing
EOF

# OpenStudio Application: building energy and daylight modelling. It bundles the EnergyPlus engine and Radiance.
#   No stable release after 1.8.0 has a Linux installer (newer stable installers need an account on the coalition's
#   site), so this is the 1.12.0 release candidate, the newest public Linux build. Built for Ubuntu 22.04.
#   The settings file answers its first-start "Allow Analytics" question with No (analyticsId=DISABLED).
ARG OPENSTUDIO_DEB=OpenStudioApplication-1.12.0-rc2%2B2c9f7455ef-Ubuntu22.04.deb
ARG OPENSTUDIO_SHA256=a4304fe424d27e305e097766af84aa2953d205e5566cb4285175163944ef8fdc
RUN curl -fsSL -o /tmp/openstudio.deb \
        "https://github.com/openstudiocoalition/OpenStudioApplication/releases/download/v1.12.0-rc2/$OPENSTUDIO_DEB" \
    && echo "$OPENSTUDIO_SHA256  /tmp/openstudio.deb" | sha256sum -c - \
    && apt-get update && apt-get install -y --no-install-recommends /tmp/openstudio.deb \
    && rm -f /tmp/openstudio.deb && rm -rf /var/lib/apt/lists/* \
    && ln -s /usr/local/openstudioapplication-1.12.0-rc2/EnergyPlus/energyplus /usr/local/bin/energyplus \
    && mkdir -p /opt/desk/home-skel/.config/OpenStudioCoalition \
    && printf '[General]\nanalyticsId=DISABLED\n' > /opt/desk/home-skel/.config/OpenStudioCoalition/OpenStudioApp.conf \
    && chmod -R a+rX /opt/desk/home-skel/.config/OpenStudioCoalition \
    && dwg2dxf --version && energyplus --version && openstudio --version

# Scripting for the office apps, so the agent builds documents with code instead of hundreds of clicks.
#   python3-uno, libreoffice-script-provider-python (backports layer above): Python scripts drive the open
#     LibreOffice window over UNO.
#   openpyxl, python-docx (the Python environment above) and python3-odf: read and check .xlsx, .docx and
#     OpenDocument files. ezdxf (the Python environment): write and read DXF drawings, then open them in LibreCAD,
#     FreeCAD or QGIS.
#   xclip: the desktop `type` tool pastes long text through the clipboard. wmctrl: list, raise and close windows.
#   python3-pyatspi, gir1.2-atspi-2.0: the desktop `elements` tool reads the front window's controls from the
#     accessibility tree. GTK apps join it on their own. Qt apps join only with QT_LINUX_ACCESSIBILITY_ALWAYS_ON.
#   python3-pandas, -openpyxl, -scipy, -matplotlib, -docx, -ezdxf: Debian's copies for the apps that embed the system
#     Python rather than the environment above (QGIS's console, LibreOffice macros), as before the upgrade.
# The soffice and libreoffice wrappers make every LibreOffice start listen on 127.0.0.1 port 2002 for those
# scripts, whoever starts it (the agent, the app launcher or the menu). desk_lo.py connects: `import desk_lo`.
ENV QT_LINUX_ACCESSIBILITY_ALWAYS_ON=1
RUN apt-get update && apt-get install -y --no-install-recommends \
        python3-odf xclip wmctrl python3-pyatspi gir1.2-atspi-2.0 \
        python3-pandas python3-openpyxl python3-scipy python3-matplotlib python3-docx python3-ezdxf \
    && rm -rf /var/lib/apt/lists/* \
    && for name in soffice libreoffice; do \
        printf '#!/bin/sh\n# Listen for Python-UNO scripts (desk_lo.py) so they can drive the open window.\nexec /usr/bin/%s "--accept=socket,host=127.0.0.1,port=2002;urp;StarOffice.ComponentContext" "$@"\n' "$name" \
            > /usr/local/bin/$name && chmod 755 /usr/local/bin/$name; \
    done \
    && python3 -c "import uno, openpyxl, docx, odf, ezdxf, pyatspi"
# python-pptx (the Python environment) writes designed PowerPoint files directly. Carlito and Liberation have the
# metrics of Calibri and Arial, the fonts PowerPoint files usually name, so previews and checks lay text out as
# PowerPoint does.
RUN apt-get update && apt-get install -y --no-install-recommends fonts-crosextra-carlito fonts-liberation \
    && rm -rf /var/lib/apt/lists/* \
    && /opt/pyenv/bin/pip install --no-cache-dir python-pptx==1.0.2 \
    && python3 -c "import pptx" && fc-list | grep -q Carlito
COPY desk_lo.py /usr/local/lib/python3.13/dist-packages/desk_lo.py
RUN chmod 644 /usr/local/lib/python3.13/dist-packages/desk_lo.py && python3 -c "import desk_lo"

# Settings that skip first-start dialogs, so neither the agent nor the app launcher has to click through them:
# LibreOffice (Tip of the Day, What's New bar, Document Recovery after a kill, Keep Current Format, Impress template
# picker), LibreCAD Welcome,
# Octave Welcome wizard, OpenSCAD launcher, Valentina language, PSPP tips, OpenShot tutorial, Veusz tutorial,
# Scribus New Document, Spyder tour, KiCad settings path and library tables, GnuCash Tip of the Day,
# darktable Welcome, RawTherapee release notes (Avogadro's questions are skipped by its launcher).
# Still shown (no setting found): ParaView Welcome, PrusaSlicer language error, GRASS warning, SAGA and Hugin tips, vym warning,
# digiKam and KMyMoney first-run assistants (they set up a photo folder or a money file).
# Each file was written by the app itself after answering its dialog, or holds the key read from the app.
COPY app-settings/home/ /opt/desk/home-skel/
COPY app-settings/dconf/00-scrutifai /etc/dconf/db/local.d/00-scrutifai
RUN apt-get update && apt-get install -y --no-install-recommends dconf-cli && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /etc/dconf/profile \
    && printf 'user-db:user\nsystem-db:local\n' > /etc/dconf/profile/user \
    && dconf update \
    && cp /opt/kicad/share/kicad/template/sym-lib-table /opt/kicad/share/kicad/template/fp-lib-table \
        /opt/desk/home-skel/.config/kicad/10.0/ \
    && chmod -R a+rX /opt/desk/home-skel /etc/dconf

# The Knowledge Database: short topic files the agent searches with grep. World-readable, read-only in a run (read-only root).
# Last, so a content change rebuilds only this small layer.
COPY knowledge /knowledge
RUN chmod -R a+rX /knowledge

# The desktop `check_file` tool (checkfile.py): poppler-utils reads PDFs (pdfinfo, pdftotext) and draws a page
# (pdftoppm). Late, so adding it does not rebuild the slow layers above.
RUN apt-get update && apt-get install -y --no-install-recommends poppler-utils && rm -rf /var/lib/apt/lists/*
COPY checkfile.py /opt/desk/checkfile.py
RUN chmod 755 /opt/desk/checkfile.py

# The freeze script, last so a change rebuilds only this tiny layer.
COPY freeze.py login.py /opt/desk/
RUN chmod 755 /opt/desk/freeze.py /opt/desk/login.py

# Chromium never offers to save a password. A saved one would sit in the home folder, which the agent can read.
# Managed policies are root-owned and the root filesystem is read-only in a run, so the agent cannot undo this.
RUN mkdir -p /etc/chromium/policies/managed \
    && echo '{"PasswordManagerEnabled": false}' > /etc/chromium/policies/managed/scrutifai.json \
    && chmod 644 /etc/chromium/policies/managed/scrutifai.json

# The ScrutifAI logo as the desktop wallpaper. The settings file goes into the home skeleton,
# so xfdesktop reads it at start.
COPY wallpaper.png /usr/share/backgrounds/scrutifai/wallpaper.png
COPY xfce4-desktop.xml /opt/desk/home-skel/.config/xfce4/xfconf/xfce-perchannel-xml/xfce4-desktop.xml
RUN chmod -R a+rX /usr/share/backgrounds/scrutifai /opt/desk/home-skel/.config/xfce4

# Jalview settings: at start it opens an example file and a News window and asks jalview.org for news,
# questionnaires, database links and web services. The home skeleton's settings file turns all of that off.
RUN printf '%s\n' SHOW_STARTUP_FILE=false NONEWS=true NOQUESTIONNAIRES=true NOIDENTIFIERSSERVICE=true \
        SHOW_JWS2_SERVICES=false NOHTMLTEMPLATES=true USAGESTATS=false VERSION_CHECK=false \
        > /opt/desk/home-skel/.jalview_properties \
    && chmod a+r /opt/desk/home-skel/.jalview_properties

# Jalview's launcher takes a kernel name with "microsoft" in it (Docker Desktop's WSL kernel on the PC host) for
# Windows and looks for java.exe, so that branch is turned off.
RUN sed -i 's/^  elif uname -r | grep -i microsoft | grep -i wsl >\/dev\/null; then # WSL$/  elif false; then # WSL (off: see Dockerfile)/' \
        /opt/jalview/bin/jalview.sh \
    && grep -q 'elif false; then # WSL' /opt/jalview/bin/jalview.sh

# Kdenlive 26.08 stops at start without a D-Bus session bus. Apps started outside the XFCE session (the app
# launcher, the agent's Bash) have none, so its launcher starts one for it.
# Its AppImage also forces SDL audio to PulseAudio. The desktop has no sound server, so MLT's audio output fails and
# Kdenlive loops on "Could not create the video preview window", then crashes. SDL's dummy driver plays nothing.
RUN sed -i 's/^SDL_AUDIODRIVER=pulseaudio$/SDL_AUDIODRIVER=dummy/' /opt/kdenlive/apprun-hooks/craft-runenv-hook.sh \
    && grep -q '^SDL_AUDIODRIVER=dummy$' /opt/kdenlive/apprun-hooks/craft-runenv-hook.sh \
    && printf '#!/bin/sh\nif [ -z "$DBUS_SESSION_BUS_ADDRESS" ]; then exec dbus-run-session -- /opt/kdenlive/AppRun "$@"; fi\nexec /opt/kdenlive/AppRun "$@"\n' \
        > /usr/local/bin/kdenlive \
    && chmod 755 /usr/local/bin/kdenlive && command -v dbus-run-session

# FreeCAD asks Gmsh for one thread per CPU. Multi-threaded Gmsh (4.8.4, measured with FreeCAD 0.20) gave corrupt
# second-order meshes in 11 of 21 test runs (stress spikes or a part 7-9% too stiff), and one thread was correct
# every time. Kept for FreeCAD 26.3's bundled Gmsh until it is measured again.
RUN f=$(find /opt/freecad -path '*Mod/Fem/femmesh/gmshtools.py' | head -n 1) \
    && test -n "$f" \
    && sed -i 's/General.NumThreads = {cpu_count};/General.NumThreads = 1;/' "$f" \
    && grep -q "General.NumThreads = 1;" "$f"

# The old command names, so platform code written for the Debian 12 image still starts these apps.
# (labplot2 is a launcher from upstream-apps.txt.)
RUN ln -s /usr/bin/firefox /usr/local/bin/firefox-esr

# What the run-end previews (host_agent/preview) need from the image:
#   ghostscript: PDF pages to thumbnails (the Debian 12 image had it through other packages).
#   qgis.pth: QGIS 4's Debian package keeps its Python module in /usr/share/qgis/python, outside Python's path.
#   gimp-console: the GIMP AppImage has no console launcher; `gimp -i` runs it without its window.
RUN apt-get update && apt-get install -y --no-install-recommends ghostscript && rm -rf /var/lib/apt/lists/* \
    && echo /usr/share/qgis/python > /usr/lib/python3/dist-packages/qgis.pth \
    && /usr/bin/python3 -c "import qgis.core" && python3 -c "import qgis.core" \
    && printf '#!/bin/sh\nexec /opt/gimp/AppRun -i "$@"\n' > /usr/local/bin/gimp-console \
    && chmod 755 /usr/local/bin/gimp-console && gs --version

# Developer tools (docs/superpowers/specs/2026-12-21-developer-desktop-design.md D5), pinned. apt has no use in a
# computer (no root), so system libraries a developer needs go here.
#   openssh-client, netcat-openbsd: git over ssh through the egress proxy (ssh/scrutifai.conf).
#   GOTOOLCHAIN=local: Go never downloads another toolchain.
#   SSL_CERT_FILE, PIP_CERT: uv and pip trust the system store, which holds the proxy CA.
#   NPM_CONFIG_PREFIX: `npm install -g` goes to the home folder (the root is read-only).
ARG TYPESCRIPT_VERSION=7.1.2
ARG PNPM_VERSION=12.30.1
ARG UV_VERSION=0.14.0
ARG UV_SHA256=5ef099434875a9c9178db4c6d058b829f9b0619aaf9258ee38dec848acc216b9
ARG GO_VERSION=1.27.5
ARG GO_SHA256=174b28eaedab04ef98bf14ee72d24122d14f66fcde618c76028b61d9f88fff91
COPY ssh/scrutifai.conf /etc/ssh/ssh_config.d/scrutifai.conf
COPY ssh/ssh_known_hosts /etc/ssh/ssh_known_hosts
RUN apt-get update && apt-get install -y --no-install-recommends openssh-client netcat-openbsd && rm -rf /var/lib/apt/lists/* \
    && npm install -g "typescript@$TYPESCRIPT_VERSION" "pnpm@$PNPM_VERSION" && npm cache clean --force \
    && curl -fsSL -o /tmp/uv.tar.gz "https://github.com/astral-sh/uv/releases/download/$UV_VERSION/uv-x86_64-unknown-linux-gnu.tar.gz" \
    && echo "$UV_SHA256  /tmp/uv.tar.gz" | sha256sum -c - \
    && tar -xzf /tmp/uv.tar.gz -C /usr/local/bin --strip-components=1 uv-x86_64-unknown-linux-gnu/uv uv-x86_64-unknown-linux-gnu/uvx \
    && curl -fsSL -o /tmp/go.tar.gz "https://go.dev/dl/go$GO_VERSION.linux-amd64.tar.gz" \
    && echo "$GO_SHA256  /tmp/go.tar.gz" | sha256sum -c - \
    && tar -xzf /tmp/go.tar.gz -C /usr/local && ln -s /usr/local/go/bin/go /usr/local/go/bin/gofmt /usr/local/bin/ \
    && rm -f /tmp/uv.tar.gz /tmp/go.tar.gz \
    && chmod 644 /etc/ssh/ssh_config.d/scrutifai.conf /etc/ssh/ssh_known_hosts \
    && tsc --version && pnpm --version && uv --version && go version && ssh -V && readlink -f /usr/bin/nc | grep -q openbsd
# The existing PATH (line of the pyenv layer) is kept in order; the three home directories are appended.
ENV GOTOOLCHAIN=local \
    SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt \
    PIP_CERT=/etc/ssl/certs/ca-certificates.crt \
    NPM_CONFIG_PREFIX=/home/agent/.npm-global \
    PATH=/opt/pyenv/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/home/agent/.npm-global/bin:/home/agent/.local/bin:/home/agent/go/bin

# The desktop look "L1 Clear light" (look/): a light wallpaper, one dock at the bottom centre and no top bar, light
# title bars (own xfwm4 theme ScrutifAI-Light), Breeze icons, a light terminal. Nothing is installed: it is settings and
# pictures for what the image already has. The theme, the wallpaper and the menu icon go to system paths. The settings
# go into the home skeleton, which entrypoint.sh copies to the home folder at start. This replaces the wallpaper and
# xfce4-desktop.xml of the layer above.
# One layer, last, so a change to the look rebuilds only this. Dockerfile.look builds the same layer on top of an
# existing image without rebuilding it. Keep the two RUN lines the same.
RUN --mount=type=bind,source=look,target=/look \
    mkdir -p /usr/share/themes /usr/share/backgrounds/scrutifai /opt/desk/home-skel/.config \
    && rm -rf /usr/share/themes/ScrutifAI-Light \
    && cp -r /look/themes/ScrutifAI-Light /usr/share/themes/ScrutifAI-Light \
    && cp /look/wallpaper.png /look/menu.svg /usr/share/backgrounds/scrutifai/ \
    && cp -r /look/home/.config/. /opt/desk/home-skel/.config/ \
    && for d in /usr/share/themes/ScrutifAI-Light /usr/share/backgrounds/scrutifai \
        /opt/desk/home-skel/.config/xfce4 /opt/desk/home-skel/.config/gtk-3.0; do \
        find "$d" -type d -exec chmod 755 {} + && find "$d" -type f -exec chmod 644 {} + || exit 1; done \
    && test -f /usr/share/themes/ScrutifAI-Light/xfwm4/themerc \
    && ! grep -rq /home/agent /opt/desk/home-skel/.config/xfce4 /opt/desk/home-skel/.config/gtk-3.0

# gantt: the project board of a job, kept by commands (the same file as in images/base). Late, so a change rebuilds
# only this small layer. Its notes come with the knowledge folder above.
COPY gantt.py /usr/local/bin/gantt
RUN chmod 755 /usr/local/bin/gantt && gantt --version

# Set last: build steps above download through the normal network, not through the run's proxy.
ENV HTTP_PROXY=http://scrutifai-egress:8080 \
    HTTPS_PROXY=http://scrutifai-egress:8080 \
    http_proxy=http://scrutifai-egress:8080 \
    https_proxy=http://scrutifai-egress:8080 \
    NO_PROXY=localhost,127.0.0.1,::1 \
    no_proxy=localhost,127.0.0.1,::1 \
    NODE_EXTRA_CA_CERTS=/usr/local/share/ca-certificates/scrutifai-egress.crt \
    OPENCODE_DISABLE_AUTOUPDATE=1 \
    OPENCODE_DISABLE_MODELS_FETCH=1 \
    OPENCODE_DISABLE_LSP_DOWNLOAD=1

USER agent
WORKDIR /home/agent
EXPOSE 5900
ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
