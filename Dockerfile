# ScrutifAI's MCP server as a program (api/mcp_stdio.py), for MCP directories that build a server and read its tools.
#
#   docker build -t scrutifai-mcp .
#   docker run -i --rm -e SCRUTIFAI_MCP_URL=... -e SCRUTIFAI_MCP_TOKEN=... scrutifai-mcp
#
# This is not how you install ScrutifAI: it lists the tools and passes calls on to a ScrutifAI that is already running.
# To install ScrutifAI, run `npx scrutifai@latest start` (docs/install.md). Its server image is
# deploy/open/Dockerfile.server.
FROM ghcr.io/astral-sh/uv:python3.11-bookworm-slim
WORKDIR /app
COPY pyproject.toml uv.lock ./
RUN uv sync --frozen --no-dev --no-install-project
COPY api api
COPY core core
COPY db db
COPY images/linux-desktop-v1/desktop_mcp.py images/linux-desktop-v1/desktop_mcp.py
RUN useradd --uid 10001 --no-create-home --home-dir /app scrutifai
ENV PATH=/app/.venv/bin:$PATH PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1
USER scrutifai
CMD ["python", "-m", "api.mcp_stdio"]
