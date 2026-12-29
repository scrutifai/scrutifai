// What the Home and Connect pages show (pages/Home.tsx, pages/Connect.tsx): the one command, the setup for each tool,
// the Cursor and VS Code install links, the connected tools and the user's teams. Pure functions with English text:
// the pages pass the steps through t(). Formats checked 2026-12-19, sources in docs/connect.md.

/** The one command (WS-C's CLI): signs in, finds the agents on this computer and adds ScrutifAI to each. */
export const ONE_COMMAND = 'npx scrutifai'
export const ONE_COMMAND_SAYS =
  'It signs you in, finds the agents on this computer and adds ScrutifAI to each one, with our skills where the tool has them.'

// The open edition (ScrutifAI on the user's own PC). The same command, named in full as the start window of
// `npx scrutifai start` names it (cli/src/local.ts). There is no sign-in to do: `up` saved this PC's address, and the
// command adds that address to the tools. Without `up` (the Compose file run by hand) the command does not know this
// PC and would ask for a sign-in to ScrutifAI's servers, which is what OPEN_COMMAND_WHEN is for.
export const OPEN_COMMAND = 'npx scrutifai connect'
export const OPEN_COMMAND_SAYS = 'It finds the agents on this computer and adds ScrutifAI to each one, with our skills where the tool has them.'
export const OPEN_COMMAND_WHEN = 'It works when you started ScrutifAI with npx scrutifai start.'

export function oneCommand(open: boolean): string {
  return open ? OPEN_COMMAND : ONE_COMMAND
}

export function commandSays(open: boolean): string {
  return open ? OPEN_COMMAND_SAYS : ONE_COMMAND_SAYS
}

// One tool at a time (easy-start round, W2): `scrutifai connect --tool <id>` adds ScrutifAI to that one tool. The
// command's ids (cli/src/connect/targets.ts TARGETS) are the tabs' ids. Claude Desktop's tab is claude.ai's set-up on
// the web, so it has no line. The page shows the line away from the user's own PC: there the app adds the tool itself.
export const COMMAND_TOOLS: readonly string[] = ['claude-code', 'codex', 'gemini', 'cursor', 'vscode', 'windsurf', 'opencode', 'grok', 'muse']
export const TOOL_COMMAND_SAYS = 'Easiest: paste this in a terminal. It adds ScrutifAI to {name}.'
export const OR_BY_HAND = 'Or by hand'

/** The one line for a tool's tab, or null for a tool the command does not set up. */
export function toolCommand(id: string): string | null {
  return COMMAND_TOOLS.includes(id) ? `${OPEN_COMMAND} --tool ${id}` : null
}

/** The MCP server's name in every tool's config. */
export const SERVER = 'scrutifai'

/** Shown where a token goes until the user makes one. */
export const TOKEN_PLACEHOLDER = 'scr_YOUR_TOKEN'

// Any MCP client first: it is the tab the Connect page opens on, so no one tool's setup is the default.
export const TOOLS = [
  { id: 'any', name: 'Any MCP client' },
  { id: 'claude-code', name: 'Claude Code' },
  { id: 'claude-desktop', name: 'Claude Desktop / claude.ai' },
  { id: 'chatgpt', name: 'ChatGPT' },
  { id: 'codex', name: 'Codex' },
  { id: 'gemini', name: 'Gemini CLI' },
  { id: 'cursor', name: 'Cursor' },
  { id: 'vscode', name: 'VS Code' },
  { id: 'windsurf', name: 'Windsurf' },
  { id: 'opencode', name: 'opencode' },
  { id: 'grok', name: 'Grok Build' },
  { id: 'muse', name: 'Muse Code' },
  { id: 'api', name: 'API' },
] as const

export type ToolId = (typeof TOOLS)[number]['id']

export function isTool(v: string | null | undefined): v is ToolId {
  return TOOLS.some((x) => x.id === v)
}

/** The Connect page's tab from its ?tool= value: that tool, else Any MCP client (never one vendor's tool). */
export function toolOrDefault(v: string | null | undefined): ToolId {
  return isTool(v) ? v : TOOLS[0].id
}

/** Whether an address is on the user's own PC: 127.x.x.x, localhost (or a name under it) or [::1]. */
export function isLoopbackAddress(url: string): boolean {
  let host: string
  try {
    host = new URL(url).hostname.toLowerCase()
  } catch {
    return false
  }
  return host === 'localhost' || host.endsWith('.localhost') || host === '[::1]' || /^127(\.\d{1,3}){3}$/.test(host)
}

// These two are set up by giving a web service the address (claude.ai's custom connectors, ChatGPT's custom servers).
// The service calls from its own servers, so it cannot reach an address on the user's PC (docs/connect.md: "the server
// must be reachable from the internet"). The Claude desktop app's own config file is written by `scrutifai connect`.
const CALLS_FROM_THE_WEB: readonly string[] = ['claude-desktop', 'chatgpt']

/** The sentence under the tool list when those tools are left out. The page links it to More computers. */
export const WEB_TOOLS_NOTE = "ChatGPT and claude.ai on the web cannot reach a ScrutifAI on your own PC. They work with ScrutifAI's servers."

/** The open edition opened at an address on the user's own PC, signed in or not. There the app adds ScrutifAI to a
 *  tool itself (the Connect page's Add buttons), so no page shows the command to run in a terminal. */
export function openOnThisPc(open: boolean, pageUrl: string): boolean {
  return open && isLoopbackAddress(pageUrl)
}

/** Whether a tool's setup can work at this address. Only the open edition at a loopback address leaves any out. */
export function toolOffered(id: string, mcpUrl: string, open: boolean): boolean {
  return !(open && isLoopbackAddress(mcpUrl) && CALLS_FROM_THE_WEB.includes(id))
}

/** The tools the Connect page offers, in TOOLS' order. */
export function toolsFor(mcpUrl: string, open: boolean): readonly (typeof TOOLS)[number][] {
  return TOOLS.every((x) => toolOffered(x.id, mcpUrl, open)) ? TOOLS : TOOLS.filter((x) => toolOffered(x.id, mcpUrl, open))
}

export function toolName(id: ToolId): string {
  return TOOLS.find((x) => x.id === id)?.name ?? id
}

/** The MCP address on this site: the API serves /mcp on the web origin (api/routes/api_tokens.py mcp_url). */
export function mcpUrlFor(origin: string): string {
  return `${origin.replace(/\/+$/, '')}/mcp`
}

/** Base64 of the UTF-8 bytes, in the browser and in node. */
export function base64Utf8(text: string): string {
  let bin = ''
  for (const b of new TextEncoder().encode(text)) bin += String.fromCharCode(b)
  return btoa(bin)
}

/** Cursor's MCP install link: `name` and the server's mcp.json entry as base64 JSON (Cursor docs, "Add to Cursor"). */
export function cursorLink(name: string, server: Record<string, unknown>): string {
  return `cursor://anysphere.cursor-deeplink/mcp/install?name=${encodeURIComponent(name)}&config=${encodeURIComponent(base64Utf8(JSON.stringify(server)))}`
}

/** VS Code's MCP install link: the server JSON with its name, URL-encoded (VS Code docs, MCP installation URL). */
export function vscodeLink(server: Record<string, unknown>): string {
  return `vscode:mcp/install?${encodeURIComponent(JSON.stringify(server))}`
}

export interface Setup {
  copy: string // the one block to copy: a command, a config or an address
  steps: string[] // 1 to 3 plain steps, English (the page translates them)
  file?: string // where a config block goes
  link?: { href: string; label: string } // a one-click install link or the tool's settings page
  needsToken?: boolean // the tab works only with a token (no sign-in in the browser)
}

export interface SetupInput {
  mcpUrl: string
  apiUrl: string // the site origin; the REST API is under /v1
  token?: string // a token the user just made: used in place of the browser sign-in
}

const ASK = 'Ask your agent: "Use ScrutifAI to …". It sends you a link to watch the computers work.'

function json(v: unknown): string {
  return JSON.stringify(v, null, 2)
}

function bearer(token?: string): Record<string, string> | undefined {
  return token ? { Authorization: `Bearer ${token}` } : undefined
}

/** A remote server entry with headers only when there is a token. */
function server(key: string, url: string, token?: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  const headers = bearer(token)
  return { ...extra, [key]: url, ...(headers ? { headers } : {}) }
}

export function setupFor(id: ToolId, { mcpUrl, apiUrl, token }: SetupInput): Setup {
  const header = token ? ` --header "Authorization: Bearer ${token}"` : ''
  switch (id) {
    case 'claude-code':
      return {
        copy: `claude mcp add --transport http --scope user ${SERVER} ${mcpUrl}${header}`,
        steps: [
          'Run this once in a terminal.',
          token
            ? 'Start Claude Code and type /mcp to check that scrutifai is connected.'
            : 'Start Claude Code and type /mcp. Pick scrutifai and sign in when your browser opens.',
          ASK,
        ],
      }
    case 'claude-desktop':
      return {
        copy: mcpUrl,
        link: { href: 'https://claude.ai/customize/connectors', label: 'Open Claude connectors' },
        steps: [
          'In Claude (web or desktop app), open Customize, then Connectors.',
          'Press Add, then Add custom connector. Paste this address, choose OAuth and press Add.',
          'Press Connect and sign in to ScrutifAI.',
        ],
      }
    case 'chatgpt':
      return {
        copy: mcpUrl,
        link: { href: 'https://chatgpt.com/plugins', label: 'Open ChatGPT plugins' },
        steps: [
          'In ChatGPT, open Plugins, press + and choose Add custom MCP server.',
          'Name it ScrutifAI, paste this address, choose OAuth and confirm.',
          'Sign in to ScrutifAI when ChatGPT asks. A work account may need its admin to allow custom servers.',
        ],
      }
    case 'codex':
      return token
        ? {
            copy: `codex mcp add ${SERVER} --url ${mcpUrl} --bearer-token-env-var SCRUTIFAI_TOKEN`,
            steps: ['Put your token in the SCRUTIFAI_TOKEN environment variable.', 'Run this once in a terminal.', ASK],
          }
        : {
            copy: `codex mcp add ${SERVER} --url ${mcpUrl}\ncodex mcp login ${SERVER}`,
            steps: ['Run these two lines in a terminal. The second opens your browser to sign in.', ASK],
          }
    case 'gemini':
      return {
        copy: `gemini mcp add --transport http --scope user${header} ${SERVER} ${mcpUrl}`,
        steps: [
          'Run this once in a terminal.',
          token ? 'Start Gemini CLI and type /mcp to check that scrutifai is connected.' : 'Start Gemini CLI and type /mcp auth scrutifai to sign in.',
          ASK,
        ],
      }
    case 'cursor': {
      const entry = server('url', mcpUrl, token)
      return {
        copy: json({ mcpServers: { [SERVER]: entry } }),
        file: '~/.cursor/mcp.json',
        link: { href: cursorLink(SERVER, entry), label: 'Add to Cursor' },
        steps: [
          'Press Add to Cursor and confirm in Cursor. Or add this block to the file.',
          token ? 'Open Cursor Settings, MCP, and check that scrutifai is on.' : 'In Cursor Settings, MCP, press Connect next to scrutifai and sign in.',
          ASK,
        ],
      }
    }
    case 'vscode': {
      const entry = { name: SERVER, ...server('url', mcpUrl, token, { type: 'http' }) }
      return {
        copy: `code --add-mcp '${JSON.stringify(entry)}'`,
        link: { href: vscodeLink(entry), label: 'Install in VS Code' },
        steps: [
          'Press Install in VS Code, or run this command.',
          'Start the scrutifai server when VS Code asks, and sign in.',
          'In Copilot Chat, use Agent mode and ask: "Use ScrutifAI to …".',
        ],
      }
    }
    case 'windsurf':
      return {
        copy: json({ mcpServers: { [SERVER]: server('serverUrl', mcpUrl, token) } }),
        file: '~/.codeium/windsurf/mcp_config.json',
        steps: ['In Windsurf, open Cascade, MCP servers, and edit the config file.', 'Add this block, save, and press refresh. Sign in if asked.', ASK],
      }
    case 'opencode':
      return {
        copy: json({ $schema: 'https://opencode.ai/config.json', mcp: { servers: { [SERVER]: server('url', mcpUrl, token, { type: 'remote' }) } } }),
        file: '~/.config/opencode/opencode.json',
        steps: [
          'Add this block to the file.',
          token ? 'Start opencode and type /mcps to check that scrutifai is connected.' : 'Run opencode mcp auth scrutifai to sign in.',
          ASK,
        ],
      }
    case 'grok':
      return {
        copy: `grok mcp add --transport http ${SERVER} ${mcpUrl}${header}`,
        steps: [
          'Run this once in a terminal.',
          token ? 'Start Grok and type /mcps to check that scrutifai is connected.' : 'Start Grok and type /mcps to sign in.',
          ASK,
        ],
      }
    case 'muse':
      return token
        ? {
            copy: `muse mcp add ${SERVER} --url ${mcpUrl} -H "Authorization: Bearer ${token}"`,
            steps: ['Run this once in a terminal.', ASK],
          }
        : {
            copy: `muse mcp add ${SERVER} --url ${mcpUrl}\nmuse mcp login ${SERVER}`,
            steps: ['Run these two lines in a terminal. The second opens your browser to sign in.', ASK],
          }
    case 'any':
      return {
        copy: json({ mcpServers: { [SERVER]: server('url', mcpUrl, token ?? TOKEN_PLACEHOLDER) } }),
        needsToken: true,
        steps: [
          'If your app can sign in to MCP servers (OAuth), give it just the address above.',
          'If not, make a token below and use this config.',
        ],
      }
    case 'api':
      return {
        copy: [
          `curl -X POST ${apiUrl.replace(/\/+$/, '')}/v1/computers \\`,
          `  -H "Authorization: Bearer ${token ?? TOKEN_PLACEHOLDER}" \\`,
          `  -H "Content-Type: application/json" -d '{}'`,
        ].join('\n'),
        needsToken: true,
        steps: [
          'Make a token below.',
          'This starts a computer. The answer has watch_url: open it to watch.',
          'Libraries: pip install scrutifai (Python), npm install @scrutifai/sdk (TypeScript).',
        ],
      }
  }
}

// GET /me/api-tokens rows (api/routes/api_tokens.py). OAuth sign-ins are rows too, named after the tool.
export interface ApiToken {
  id: string
  name: string
  last4: string
  created_at: string | null
  last_used_at: string | null
  expires_at: string | null
}

/** The tools that have connected: most recently used first, never used last (newest made first among those). */
export function connectedTools(tokens: ApiToken[]): ApiToken[] {
  const ms = (iso: string | null) => (iso ? Date.parse(iso) : -Infinity)
  return [...tokens].sort((a, b) => ms(b.last_used_at) - ms(a.last_used_at) || ms(b.created_at) - ms(a.created_at))
}

// GET /teams rows (shared contract).
export interface TeamRow {
  id: string
  name: string
  created_at: string
  stopped_at: string | null
  watch_url: string
  members: number
  live: boolean
}

/** Live teams (Watch) and ended ones (Files), each newest first. */
export function splitTeams(rows: TeamRow[]): { live: TeamRow[]; ended: TeamRow[] } {
  const sorted = [...rows].sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))
  return { live: sorted.filter((r) => r.live), ended: sorted.filter((r) => !r.live) }
}
