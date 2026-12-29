"""Downloads the files of voice mode that a list names (web/voice-files.json), and checks each one.

    python voice_files.py <list.json> <folder> [name ...]

A name takes one entry of the list, or all below it (`phonon`). Without names: the whole list. A file that is there
already with the right checksum is not downloaded again. An entry whose name ends in /pkg is an npm package: it is
unpacked. The server image (Dockerfile.server) runs this while it is built, so a PC that runs ScrutifAI does not.
Python's own modules only.
"""

import hashlib
import json
import shutil
import sys
import tarfile
import time
import urllib.request
from pathlib import Path

TRIES = 3


def _sha256(path: Path) -> str:
    with path.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def _download(entry: dict, to: Path) -> None:
    for attempt in range(1, TRIES + 1):
        try:
            with urllib.request.urlopen(entry["url"], timeout=60) as r, to.open("wb") as f:
                shutil.copyfileobj(r, f, 1 << 20)
            break
        except OSError as e:
            to.unlink(missing_ok=True)
            if attempt == TRIES:
                raise SystemExit(f"{entry['name']}: the download failed ({e})") from e
            time.sleep(attempt * 2)
    if _sha256(to) != entry["sha256"]:
        to.unlink()
        raise SystemExit(f"{entry['name']}: what came from {entry['url']} is not the listed file (checksum)")


def _file(entry: dict, target: Path) -> bool:
    if target.is_file() and _sha256(target) == entry["sha256"]:
        return False
    target.parent.mkdir(parents=True, exist_ok=True)
    part = target.with_name(target.name + ".part")
    _download(entry, part)
    part.replace(target)
    return True


def _package(entry: dict, target: Path) -> bool:
    mark = target / "from-sha256.txt"  # which package was unpacked here
    if mark.is_file() and mark.read_text(encoding="ascii") == entry["sha256"]:
        return False
    target.parent.mkdir(parents=True, exist_ok=True)
    part, new = (target.with_name(target.name + end) for end in (".part", ".new"))
    shutil.rmtree(new, ignore_errors=True)
    _download(entry, part)
    try:
        with tarfile.open(part, "r:gz") as tar:
            tar.extractall(new, filter="data")  # nothing outside the folder, no links that leave it
        (new / mark.name).write_text(entry["sha256"], encoding="ascii")
        shutil.rmtree(target, ignore_errors=True)
        new.replace(target)
    finally:
        part.unlink(missing_ok=True)
        shutil.rmtree(new, ignore_errors=True)
    return True


def fetch(listed: Path, folder: Path, names: list[str] | None = None) -> None:
    entries = json.loads(Path(listed).read_text(encoding="utf-8"))
    for name in names or []:
        if not any(e["name"] == name or e["name"].startswith(name + "/") for e in entries):
            raise SystemExit(f"{name} is not in {listed}")
    for e in entries:
        if names and not any(e["name"] == n or e["name"].startswith(n + "/") for n in names):
            continue
        target = Path(folder) / e["name"]
        new = _package(e, target) if e["name"].endswith("/pkg") else _file(e, target)
        print(f"{e['name']}: {'downloaded' if new else 'already there'}", flush=True)


if __name__ == "__main__":
    if len(sys.argv) < 3:
        raise SystemExit("usage: voice_files.py <list.json> <folder> [name ...]")
    fetch(Path(sys.argv[1]), Path(sys.argv[2]), sys.argv[3:])
