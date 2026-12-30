"""The MCP server as a program (api/mcp_stdio.py): it lists the endpoint's own tools and passes calls on."""

import json
import os
import subprocess
import sys
from pathlib import Path

import httpx
import pytest

from api import mcp_stdio
from api.routes import mcp

ROOT = Path(__file__).resolve().parents[2]


def _msg(method: str, params: dict | None = None, msg_id=1) -> str:
    return json.dumps({"jsonrpc": "2.0", "id": msg_id, "method": method, "params": params or {}})


async def _ask(line: str, handler=None) -> dict | None:
    def unused(request):
        raise AssertionError("nothing may be sent")

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler or unused)) as client:
        return await mcp_stdio.answer(client, line)


@pytest.fixture
def connected(monkeypatch):
    monkeypatch.setenv("SCRUTIFAI_MCP_URL", "http://scrutifai.test/mcp")
    monkeypatch.setenv("SCRUTIFAI_MCP_TOKEN", "scr_test")


async def test_it_lists_the_endpoints_own_tools_and_sends_nothing():
    out = await _ask(_msg("tools/list"))
    assert out["result"]["tools"] == mcp.listed_tools()
    assert {"start_computer", "run_command", "screenshot", "start_team"} <= {t["name"] for t in out["result"]["tools"]}


async def test_a_call_without_a_scrutifai_says_so(monkeypatch):
    monkeypatch.delenv("SCRUTIFAI_MCP_URL", raising=False)
    monkeypatch.delenv("SCRUTIFAI_MCP_TOKEN", raising=False)
    out = await _ask(_msg("tools/call", {"name": "list_computers"}))
    assert out["result"] == {"content": [{"type": "text", "text": mcp_stdio.NOT_CONNECTED}], "isError": True}


async def test_a_call_goes_to_the_running_scrutifai_with_the_token(connected):
    seen = []

    def server(request):
        seen.append((str(request.url), request.headers["authorization"], json.loads(request.content)))
        return httpx.Response(200, json={"jsonrpc": "2.0", "id": 7, "result": {"content": []}})

    line = _msg("tools/call", {"name": "list_computers", "arguments": {}}, 7)
    assert await _ask(line, server) == {"jsonrpc": "2.0", "id": 7, "result": {"content": []}}
    assert seen == [("http://scrutifai.test/mcp", "Bearer scr_test", json.loads(line))]


@pytest.mark.parametrize("status, words", [(401, "refused SCRUTIFAI_MCP_TOKEN"), (502, "HTTP status 502")])
async def test_a_refused_or_broken_answer_is_an_error_result_without_the_token(connected, status, words):
    out = await _ask(_msg("tools/call", {"name": "list_computers"}), lambda r: httpx.Response(status, text="no"))
    assert out["result"]["isError"] and words in out["result"]["content"][0]["text"]
    assert "scr_test" not in json.dumps(out)


async def test_bad_lines_and_unknown_methods():
    assert (await _ask("not json"))["error"]["code"] == -32700
    assert (await _ask("[]"))["error"]["code"] == -32600
    assert (await _ask(_msg("resources/list")))["error"]["code"] == -32601
    assert await _ask(json.dumps({"jsonrpc": "2.0", "method": "notifications/initialized"})) is None


def test_as_a_program_it_needs_no_database_and_writes_only_messages():
    env = {k: v for k, v in os.environ.items() if not k.startswith("SCRUTIFAI_MCP_")}
    env["DATABASE_URL"] = "postgresql+asyncpg://nobody:x@127.0.0.1:1/none"
    lines = [_msg("initialize", {"protocolVersion": "2025-06-18"}, 1), json.dumps({"jsonrpc": "2.0", "method": "notifications/initialized"}), _msg("tools/list", None, 2)]
    done = subprocess.run([sys.executable, "-m", "api.mcp_stdio"], input="\n".join(lines) + "\n", capture_output=True,
                          text=True, encoding="utf-8", timeout=60, cwd=ROOT, env=env)
    assert done.returncode == 0, done.stderr
    out = {m["id"]: m["result"] for m in map(json.loads, done.stdout.splitlines())}
    assert out[1]["serverInfo"]["name"] == "scrutifai" and len(out[2]["tools"]) == len(mcp.listed_tools())


def test_the_container_file_holds_what_the_program_needs():
    text = (ROOT / "Dockerfile").read_text(encoding="utf-8")
    assert "images/linux-desktop-v1/desktop_mcp.py" in text and '"api.mcp_stdio"' in text
