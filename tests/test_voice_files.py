"""deploy/open/voice_files.py: the files of voice mode, downloaded by the image build and by the hosted install."""

import hashlib
import importlib.util
import io
import json
import tarfile
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("voice_files", ROOT / "deploy" / "open" / "voice_files.py")
voice_files = importlib.util.module_from_spec(spec)
spec.loader.exec_module(voice_files)


def _package(name: str = "package/index.js") -> bytes:
    out = io.BytesIO()
    with tarfile.open(fileobj=out, mode="w:gz") as tar:
        info = tarfile.TarInfo(name)
        info.size = 4
        tar.addfile(info, io.BytesIO(b"code"))
    return out.getvalue()


@pytest.fixture
def web(tmp_path):
    """Addresses that answer from a folder, and the list that names them."""
    source = tmp_path / "source"
    source.mkdir()
    parts = {"a.wasm": b"wasm", "model/big.onnx": b"model", "phonon/pkg": _package()}
    entries = []
    for i, (name, data) in enumerate(parts.items()):
        f = source / (f"{i}.tgz" if name.endswith("pkg") else f"{i}.bin")
        f.write_bytes(data)
        entries.append({"name": name, "url": f.as_uri(), "bytes": len(data), "sha256": hashlib.sha256(data).hexdigest()})
    listed = tmp_path / "list.json"
    listed.write_text(json.dumps(entries), encoding="utf-8")
    return listed, source


def test_every_file_lands_under_its_name_and_a_package_is_unpacked(web, tmp_path):
    voice_files.fetch(web[0], tmp_path / "out")
    assert (tmp_path / "out" / "a.wasm").read_bytes() == b"wasm"
    assert (tmp_path / "out" / "model" / "big.onnx").read_bytes() == b"model"
    assert (tmp_path / "out" / "phonon" / "pkg" / "package" / "index.js").read_bytes() == b"code"


def test_only_the_named_parts(web, tmp_path):
    voice_files.fetch(web[0], tmp_path / "out", ["a.wasm", "phonon"])
    assert (tmp_path / "out" / "a.wasm").exists() and (tmp_path / "out" / "phonon").exists()
    assert not (tmp_path / "out" / "model").exists()


def test_a_name_that_is_not_in_the_list_is_an_error(web, tmp_path):
    with pytest.raises(SystemExit, match="nemo"):
        voice_files.fetch(web[0], tmp_path / "out", ["nemo"])


def test_a_file_that_is_not_the_listed_one_is_refused_and_not_kept(web, tmp_path):
    (web[1] / "0.bin").write_bytes(b"evil")
    with pytest.raises(SystemExit, match="a.wasm"):
        voice_files.fetch(web[0], tmp_path / "out")
    assert [p for p in (tmp_path / "out").rglob("*") if p.is_file()] == []


def test_what_is_there_already_is_not_downloaded_again(web, tmp_path):
    voice_files.fetch(web[0], tmp_path / "out")
    for f in web[1].iterdir():
        f.unlink()
    voice_files.fetch(web[0], tmp_path / "out")  # nothing left to download from


def test_a_changed_file_and_a_changed_package_are_replaced(web, tmp_path):
    voice_files.fetch(web[0], tmp_path / "out")
    new = {"a.wasm": b"newer", "phonon/pkg": _package("package/other.js")}
    entries = json.loads(web[0].read_text(encoding="utf-8"))
    for i, e in enumerate(entries):
        if e["name"] in new:
            f = web[1] / (f"{i}.tgz" if e["name"].endswith("pkg") else f"{i}.bin")
            f.write_bytes(new[e["name"]])
            e.update(bytes=len(new[e["name"]]), sha256=hashlib.sha256(new[e["name"]]).hexdigest())
    web[0].write_text(json.dumps(entries), encoding="utf-8")
    voice_files.fetch(web[0], tmp_path / "out")
    assert (tmp_path / "out" / "a.wasm").read_bytes() == b"newer"
    assert [p.name for p in (tmp_path / "out" / "phonon" / "pkg" / "package").iterdir()] == ["other.js"]


def test_a_package_cannot_write_outside_its_folder(web, tmp_path):
    data = _package("../../../outside.js")
    entries = [e for e in json.loads(web[0].read_text(encoding="utf-8")) if e["name"] == "phonon/pkg"]
    (web[1] / "2.tgz").write_bytes(data)
    entries[0].update(bytes=len(data), sha256=hashlib.sha256(data).hexdigest())
    web[0].write_text(json.dumps(entries), encoding="utf-8")
    with pytest.raises(Exception):
        voice_files.fetch(web[0], tmp_path / "out")
    assert not list(tmp_path.rglob("outside.js"))
