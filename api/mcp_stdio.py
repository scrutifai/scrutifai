"""ScrutifAI's MCP server over stdin and stdout, for MCP clients and directories that start a server as a program:

    python -m api.mcp_stdio

It has no computers of its own and needs no database. It answers `initialize`, `ping` and `tools/list` itself, from the
same code as the `/mcp` endpoint (api/routes/mcp.py). It passes every `tools/call` on to a running ScrutifAI:

    SCRUTIFAI_MCP_URL     that ScrutifAI's MCP address, for example http://localhost:8642/mcp
    SCRUTIFAI_MCP_TOKEN   a token from its Connect page (scr_...)

Without both, a call returns an error that says so. An MCP client that can open a web address should use the `/mcp`
address itself (docs/connect.md).

One JSON-RPC message a line, as the MCP stdio transport has it. Nothing else goes to stdout.
"""

import asyncio
import json
import os
import sys

import httpx

from api.routes import mcp

CALL_TIMEOUT_S = 60.0  # the endpoint answers every call within about 55 s
NOT_CONNECTED = (
    "This is ScrutifAI's MCP server without a ScrutifAI behind it, so it can list its tools but not run them. Start "
    "ScrutifAI on your PC (npx scrutifai@latest start), then set SCRUTIFAI_MCP_URL to its MCP address and "
    "SCRUTIFAI_MCP_TOKEN to a token from its Connect page."
)


def _result(msg_id, result: dict) -> dict:
    return {"jsonrpc": "2.0", "id": msg_id, "result": result}


def _failed(msg_id, text: str) -> dict:
    return _result(msg_id, {"content": [{"type": "text", "text": text}], "isError": True})


async def _forward(client: httpx.AsyncClient, msg: dict) -> dict:
    url, token = os.environ.get("SCRUTIFAI_MCP_URL", "").strip(), os.environ.get("SCRUTIFAI_MCP_TOKEN", "").strip()
    if not url or not token:
        return _failed(msg["id"], NOT_CONNECTED)
    try:
        r = await client.post(url, json=msg, headers={"Authorization": f"Bearer {token}"})
    except httpx.HTTPError as e:
        return _failed(msg["id"], f"ScrutifAI did not answer at SCRUTIFAI_MCP_URL ({type(e).__name__}). Is it running?")
    if r.status_code == 401:
        return _failed(msg["id"], "ScrutifAI refused SCRUTIFAI_MCP_TOKEN. Make a new token on its Connect page.")
    try:
        answer = r.json()
    except ValueError:
        answer = None
    if r.status_code != 200 or not isinstance(answer, dict) or answer.get("jsonrpc") != "2.0":
        return _failed(msg["id"], f"ScrutifAI answered with HTTP status {r.status_code}, which is not an MCP answer.")
    return answer


async def answer(client: httpx.AsyncClient, line: str) -> dict | None:
    """The reply to one line, or None for a notification."""
    try:
        msg = json.loads(line)
    except ValueError:
        return mcp._error(None, -32700, "parse error")
    if not isinstance(msg, dict) or msg.get("jsonrpc") != "2.0" or not isinstance(msg.get("method"), str):
        return mcp._error(msg.get("id") if isinstance(msg, dict) else None, -32600, "invalid request")
    if "id" not in msg:
        return None
    method, params = msg["method"], msg.get("params") or {}
    if not isinstance(params, dict):
        return mcp._error(msg["id"], -32602, "params must be an object")
    if method == "initialize":
        asked = params.get("protocolVersion")
        return _result(msg["id"], {
            "protocolVersion": asked if asked in mcp.PROTOCOL_VERSIONS else mcp.LATEST,
            "capabilities": {"tools": {"listChanged": False}},
            "serverInfo": {"name": "scrutifai", "version": "1.0"},
            "instructions": mcp.instructions(),
        })
    if method == "ping":
        return _result(msg["id"], {})
    if method == "tools/list":
        return _result(msg["id"], {"tools": mcp.listed_tools()})
    if method == "tools/call":
        return await _forward(client, msg)
    return mcp._error(msg["id"], -32601, f"method not found: {method}")


async def main() -> None:
    writing = asyncio.Lock()
    tasks: set[asyncio.Task] = set()

    async def reply(client: httpx.AsyncClient, line: str) -> None:
        out = await answer(client, line)
        if out is not None:
            async with writing:
                sys.stdout.write(json.dumps(out) + "\n")
                sys.stdout.flush()

    async with httpx.AsyncClient(timeout=CALL_TIMEOUT_S) as client:
        # Each message in its own task: one waiting call (wait_for_message) must not hold up the others.
        while line := await asyncio.to_thread(sys.stdin.readline):
            if line.strip():
                task = asyncio.create_task(reply(client, line))
                tasks.add(task)
                task.add_done_callback(tasks.discard)
        await asyncio.gather(*tasks)


if __name__ == "__main__":
    for stream in (sys.stdin, sys.stdout):
        stream.reconfigure(encoding="utf-8", newline="\n")
    asyncio.run(main())
