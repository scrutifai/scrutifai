import uuid
from typing import AsyncIterator, Protocol


class Storage(Protocol):
    async def put(self, key: str, data: AsyncIterator[bytes]) -> int:
        """Write the stream under key, replacing any existing object. Returns bytes written."""
        ...

    def open(self, key: str, start: int = 0, end: int | None = None) -> AsyncIterator[bytes]:
        """Stream the object's bytes from offset start to end (inclusive, as in HTTP; None means to the end).
        Raises FileNotFoundError if missing."""
        ...

    async def copy(self, src: str, dest: str) -> int:
        """Copy the object at src to dest inside the store, replacing any object at dest, without streaming
        the bytes through this process. Returns the size. Raises FileNotFoundError if src is missing."""
        ...

    async def list(self, prefix: str) -> list[tuple[str, int]]:
        """Return (key, size) for every object whose key is under prefix."""
        ...

    async def delete_prefix(self, prefix: str) -> None:
        """Delete every object under prefix. Missing prefix is a no-op."""
        ...


def output_key(run_id: str, rel: str) -> str:
    return f"runs/{run_id}/output/{rel}"


def live_copy_key(run_id: str, rel: str) -> str:
    """A file of a live run's Save now copy (core.hostproto.SaveFiles), apart from its stop-time outputs."""
    return f"runs/{run_id}/live-copy/{rel}"


def live_copy_prefix(run_id: str) -> str:
    return f"runs/{run_id}/live-copy/"


def input_key(run_id: str, rel: str) -> str:
    return f"runs/{run_id}/input/{rel}"


def preview_key(run_id: str, rel: str) -> str:
    return f"runs/{run_id}/preview/{rel}"


def video_key(run_id: str) -> str:
    return f"runs/{run_id}/video.mp4"


def user_blob_key(user_id: str) -> str:
    return f"users/{user_id}/blobs/{uuid.uuid4().hex}"


# A key part that cannot be a file name on every platform the storage may sit on (Windows in dev).
# Windows silently renames a trailing dot or space and maps reserved device names, so they are refused.
# A lone surrogate has no UTF-8 form, so neither Postgres nor a file system can hold it.
_BAD_CHARS = set('<>:"|?*\\') | {chr(c) for c in range(32)} | {chr(c) for c in range(0xD800, 0xE000)}
_RESERVED = {"CON", "PRN", "AUX", "NUL"} | {f"{d}{i}" for d in ("COM", "LPT") for i in (*"0123456789", "¹", "²", "³")}


def key_part_ok(part: str) -> bool:
    """True if `part` (one `/`-separated segment of a key) is a portable file name."""
    if part in ("", ".", "..") or part.endswith((".", " ")):
        return False
    if any(c in _BAD_CHARS for c in part):
        return False
    return part.split(".", 1)[0].rstrip(" ").upper() not in _RESERVED


def rel_path_ok(path: str) -> bool:
    """True if `path` is a relative path whose every segment passes `key_part_ok`."""
    return bool(path) and not path.startswith("/") and all(key_part_ok(p) for p in path.split("/"))


# The name a computer's file is saved under when its own name is not a file name on every platform. A Linux program
# may name a file "Screenshot from 2026-12-31 10:22:33.png": the file is saved all the same, as "... 10_22_33.png".
_CLEANED = set('<>:"|?*')  # each becomes "_" (the desktop app does the same for a download, desktop/src/downloads.js)
_REFUSED = _BAD_CHARS - _CLEANED  # a backslash, a control sign, a lone surrogate: never part of a saved name


def clean_key_part(part: str) -> str | None:
    """The name `part` is saved under: itself when `key_part_ok`, else with each of `< > : " | ? *` as "_", a dot or
    space at its end taken off and a reserved device name given a "_" in front. None for a part that stays refused:
    "", ".", "..", and one with a backslash, a control sign or a lone surrogate."""
    if not isinstance(part, str) or part in ("", ".", "..") or any(c in _REFUSED for c in part):
        return None
    if key_part_ok(part):
        return part
    name = "".join("_" if c in _CLEANED else c for c in part).rstrip(". ") or "_"
    if name.split(".", 1)[0].rstrip(" ").upper() in _RESERVED:
        name = f"_{name}"
    return name if key_part_ok(name) else None


def clean_rel_path(path: str) -> str | None:
    """`path` with every segment as `clean_key_part` gives it, or None when a segment stays refused or the path is
    not relative. A path that is `rel_path_ok` comes back as it is."""
    if not isinstance(path, str) or not path or path.startswith("/"):
        return None
    parts = [clean_key_part(p) for p in path.split("/")]
    return None if any(p is None for p in parts) else "/".join(parts)


def free_name(path: str, taken: set[str]) -> str:
    """`path` if no saved file has it yet, else with a number before its ending: "a/b.txt" -> "a/b (2).txt". The
    name it gives is added to `taken`."""
    if path not in taken:
        taken.add(path)
        return path
    folder, slash, name = path.rpartition("/")
    stem, dot, ext = name.rpartition(".")
    base, ext = (stem, f".{ext}") if dot and stem else (name, "")
    i = 2
    while f"{folder}{slash}{base} ({i}){ext}" in taken:
        i += 1
    out = f"{folder}{slash}{base} ({i}){ext}"
    taken.add(out)
    return out
