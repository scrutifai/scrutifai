import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import {
  OPEN_COMMAND,
  OPEN_COMMAND_SAYS,
  OPEN_COMMAND_WHEN,
  ONE_COMMAND_SAYS,
  WEB_TOOLS_NOTE,
  COMMAND_TOOLS,
  openOnThisPc,
  OR_BY_HAND,
  TOOL_COMMAND_SAYS,
  toolCommand,
  commandSays,
  isLoopbackAddress,
  oneCommand,
  toolOffered,
  toolsFor,
  ONE_COMMAND,
  TOOLS,
  base64Utf8,
  connectedTools,
  cursorLink,
  isTool,
  mcpUrlFor,
  setupFor,
  splitTeams,
  toolOrDefault,
  vscodeLink,
  type TeamRow,
} from './connect.ts'

const M = 'https://app.scrutifai.com/mcp'
const A = 'https://app.scrutifai.com'
const T = 'scr_abc123'

test('the one command is npx scrutifai', () => {
  assert.equal(ONE_COMMAND, 'npx scrutifai')
})

test('every tool the plan names has a tab, Any MCP client first', () => {
  assert.deepEqual(
    TOOLS.map((x) => x.id),
    ['any', 'claude-code', 'claude-desktop', 'chatgpt', 'codex', 'gemini', 'cursor', 'vscode', 'windsurf', 'opencode', 'grok', 'muse', 'api'],
  )
  assert.equal(isTool('codex'), true)
  assert.equal(isTool('nope'), false)
  assert.equal(isTool(null), false)
})

test('the Connect page opens on Any MCP client, not on one vendor\'s tool, unless ?tool= names one', () => {
  assert.equal(toolOrDefault(null), 'any')
  assert.equal(toolOrDefault(''), 'any')
  assert.equal(toolOrDefault('nope'), 'any')
  assert.equal(toolOrDefault('codex'), 'codex')
  assert.equal(toolOrDefault('claude-code'), 'claude-code')
})

// The Profile page went with the job product's pages, and its card for one vendor's tool with it. Home and Connect
// give the one command for every tool (oneCommand).
test('no page has a card with a Claude Code command only', () => {
  assert.equal(existsSync(new URL('./components/ClaudeCodeCard.tsx', import.meta.url)), false)
  assert.equal(existsSync(new URL('./pages/Profile.tsx', import.meta.url)), false)
  for (const page of ['Home', 'Connect']) {
    const src = readFileSync(new URL(`./pages/${page}.tsx`, import.meta.url), 'utf8')
    assert.match(src, /text=\{oneCommand\(OPEN_EDITION\)\}/, page)
  }
})

test('the MCP address is the page origin plus /mcp, without a double slash', () => {
  assert.equal(mcpUrlFor('https://app.scrutifai.com'), M)
  assert.equal(mcpUrlFor('http://localhost:5183/'), 'http://localhost:5183/mcp')
})

test('base64Utf8 matches Buffer for ASCII and non-ASCII text', () => {
  for (const s of ['{"url":"https://x/mcp"}', 'Türkçe ✓']) assert.equal(base64Utf8(s), Buffer.from(s, 'utf-8').toString('base64'))
})

test('the Cursor link carries the name and the base64 server config', () => {
  const link = cursorLink('scrutifai', { url: M })
  const u = new URL(link)
  assert.equal(u.protocol, 'cursor:')
  assert.equal(link.startsWith('cursor://anysphere.cursor-deeplink/mcp/install?'), true)
  assert.equal(u.searchParams.get('name'), 'scrutifai')
  assert.deepEqual(JSON.parse(Buffer.from(u.searchParams.get('config') ?? '', 'base64').toString('utf-8')), { url: M })
})

test('the VS Code link is vscode:mcp/install with the URL-encoded JSON, name included', () => {
  const link = vscodeLink({ name: 'scrutifai', type: 'http', url: M })
  assert.equal(link.startsWith('vscode:mcp/install?'), true)
  assert.deepEqual(JSON.parse(decodeURIComponent(link.slice('vscode:mcp/install?'.length))), { name: 'scrutifai', type: 'http', url: M })
})

test('Claude Code: one claude mcp add line, OAuth by default, the token header only when given', () => {
  const s = setupFor('claude-code', { mcpUrl: M, apiUrl: A })
  assert.equal(s.copy, `claude mcp add --transport http --scope user scrutifai ${M}`)
  assert.ok(s.steps.length >= 1 && s.steps.length <= 3)
  const withToken = setupFor('claude-code', { mcpUrl: M, apiUrl: A, token: T })
  assert.equal(withToken.copy, `claude mcp add --transport http --scope user scrutifai ${M} --header "Authorization: Bearer ${T}"`)
})

test('Claude Desktop / claude.ai and ChatGPT copy just the address and link to their settings', () => {
  for (const id of ['claude-desktop', 'chatgpt'] as const) {
    const s = setupFor(id, { mcpUrl: M, apiUrl: A })
    assert.equal(s.copy, M)
    assert.match(s.link?.href ?? '', /^https:\/\//)
  }
})

test('Codex: codex mcp add --url then codex mcp login; with a token it reads it from an env var, never inline', () => {
  const s = setupFor('codex', { mcpUrl: M, apiUrl: A })
  assert.equal(s.copy, `codex mcp add scrutifai --url ${M}\ncodex mcp login scrutifai`)
  const withToken = setupFor('codex', { mcpUrl: M, apiUrl: A, token: T })
  assert.equal(withToken.copy, `codex mcp add scrutifai --url ${M} --bearer-token-env-var SCRUTIFAI_TOKEN`)
  assert.equal(withToken.copy.includes(T), false)
})

test('Gemini CLI: gemini mcp add --transport http, user scope, header only with a token', () => {
  assert.equal(setupFor('gemini', { mcpUrl: M, apiUrl: A }).copy, `gemini mcp add --transport http --scope user scrutifai ${M}`)
  assert.equal(
    setupFor('gemini', { mcpUrl: M, apiUrl: A, token: T }).copy,
    `gemini mcp add --transport http --scope user --header "Authorization: Bearer ${T}" scrutifai ${M}`,
  )
})

test('Cursor: an Add to Cursor link and the mcp.json block hold the same server', () => {
  const s = setupFor('cursor', { mcpUrl: M, apiUrl: A, token: T })
  const server = { url: M, headers: { Authorization: `Bearer ${T}` } }
  assert.deepEqual(JSON.parse(s.copy), { mcpServers: { scrutifai: server } })
  assert.equal(s.link?.href, cursorLink('scrutifai', server))
  assert.equal(s.file, '~/.cursor/mcp.json')
})

test('VS Code: an install link and the code --add-mcp command', () => {
  const s = setupFor('vscode', { mcpUrl: M, apiUrl: A })
  const server = { name: 'scrutifai', type: 'http', url: M }
  assert.equal(s.copy, `code --add-mcp '${JSON.stringify(server)}'`)
  assert.equal(s.link?.href, vscodeLink(server))
})

// The lines each tool's own help gives (grok 2.0.25 `grok mcp add --help`, Muse Code 1.5.5 `muse mcp --help`).
test('Grok Build and Muse Code: their own add commands', () => {
  const g = setupFor('grok', { mcpUrl: M, apiUrl: A })
  assert.equal(g.copy, `grok mcp add --transport http scrutifai ${M}`)
  assert.deepEqual(g.steps.slice(0, 2), ['Run this once in a terminal.', 'Start Grok and type /mcps to sign in.'])
  const gt = setupFor('grok', { mcpUrl: M, apiUrl: A, token: T })
  assert.equal(gt.copy, `grok mcp add --transport http scrutifai ${M} --header "Authorization: Bearer ${T}"`)
  assert.equal(gt.steps[1], 'Start Grok and type /mcps to check that scrutifai is connected.')
  const m = setupFor('muse', { mcpUrl: M, apiUrl: A })
  assert.equal(m.copy, `muse mcp add scrutifai --url ${M}\nmuse mcp login scrutifai`)
  assert.equal(m.steps[0], 'Run these two lines in a terminal. The second opens your browser to sign in.')
  const mt = setupFor('muse', { mcpUrl: M, apiUrl: A, token: T })
  assert.equal(mt.copy, `muse mcp add scrutifai --url ${M} -H "Authorization: Bearer ${T}"`)
  assert.equal(mt.steps[0], 'Run this once in a terminal.')
})

test('Windsurf and opencode: their config file blocks', () => {
  const w = setupFor('windsurf', { mcpUrl: M, apiUrl: A })
  assert.deepEqual(JSON.parse(w.copy), { mcpServers: { scrutifai: { serverUrl: M } } })
  assert.equal(w.file, '~/.codeium/windsurf/mcp_config.json')
  const o = setupFor('opencode', { mcpUrl: M, apiUrl: A })
  assert.deepEqual(JSON.parse(o.copy), { $schema: 'https://opencode.ai/config.json', mcp: { servers: { scrutifai: { type: 'remote', url: M } } } })
  assert.equal(o.file, '~/.config/opencode/opencode.json')
})

test('Any MCP client and the API show a token placeholder until a token is made', () => {
  const any = setupFor('any', { mcpUrl: M, apiUrl: A })
  assert.equal(any.needsToken, true)
  assert.deepEqual(JSON.parse(any.copy), { mcpServers: { scrutifai: { url: M, headers: { Authorization: 'Bearer scr_YOUR_TOKEN' } } } })
  const api = setupFor('api', { mcpUrl: M, apiUrl: A, token: T })
  assert.equal(api.needsToken, true)
  assert.match(api.copy, /^curl -X POST https:\/\/app\.scrutifai\.com\/v1\/computers/)
  assert.ok(api.copy.includes(`Authorization: Bearer ${T}`))
})

test('every tab has a copy block and 1 to 3 plain steps', () => {
  for (const { id } of TOOLS) {
    const s = setupFor(id, { mcpUrl: M, apiUrl: A })
    assert.ok(s.copy.length > 0, id)
    assert.ok(s.steps.length >= 1 && s.steps.length <= 3, id)
  }
})

test('connectedTools: newest use first, never-used last, names kept', () => {
  const rows = connectedTools([
    { id: '1', name: 'Codex', last4: 'aaaa', created_at: '2026-12-01T00:00:00Z', last_used_at: '2026-12-10T00:00:00Z', expires_at: null },
    { id: '2', name: '', last4: 'bbbb', created_at: '2026-12-02T00:00:00Z', last_used_at: null, expires_at: null },
    { id: '3', name: 'Claude Code', last4: 'cccc', created_at: '2026-12-03T00:00:00Z', last_used_at: '2026-12-18T00:00:00Z', expires_at: null },
  ])
  assert.deepEqual(rows.map((r) => r.id), ['3', '1', '2'])
})

test('splitTeams: live teams first with Watch, ended ones after, each newest first', () => {
  const row = (id: string, created_at: string, live: boolean): TeamRow => ({
    id, name: id, created_at, stopped_at: live ? null : created_at, watch_url: `http://x/teams/${id}`, members: 1, live,
  })
  const { live, ended } = splitTeams([
    row('a', '2026-12-01T00:00:00Z', false),
    row('b', '2026-12-03T00:00:00Z', true),
    row('c', '2026-12-04T00:00:00Z', false),
    row('d', '2026-12-02T00:00:00Z', true),
  ])
  assert.deepEqual(live.map((x) => x.id), ['b', 'd'])
  assert.deepEqual(ended.map((x) => x.id), ['c', 'a'])
})

// Follow-up round, W4 and W5: the open edition runs on the user's own PC, at a loopback address.
const read = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf-8')
const LOCAL = 'http://127.0.0.1:18642/mcp'

test('a loopback address is 127.x.x.x, localhost or [::1], with any port', () => {
  for (const url of [LOCAL, 'http://127.0.0.1/mcp', 'http://127.1.2.3:9/mcp', 'http://localhost:8642/mcp', 'http://LOCALHOST/mcp', 'http://[::1]:8642/mcp', 'http://app.localhost:5183/mcp'])
    assert.equal(isLoopbackAddress(url), true, url)
  for (const url of [M, 'http://192.168.1.5:8642/mcp', 'http://localhost.example.com/mcp', 'http://127.0.0.1.example.com/mcp', 'http://1270.0.0.1/mcp', 'not an address', ''])
    assert.equal(isLoopbackAddress(url), false, url)
})

test('open edition at a loopback address: claude.ai and ChatGPT are not offered, every other tool is, in the same order', () => {
  const ids = toolsFor(LOCAL, true).map((x) => x.id)
  assert.deepEqual(ids, TOOLS.map((x) => x.id).filter((id) => id !== 'claude-desktop' && id !== 'chatgpt'))
  assert.equal(toolOffered('claude-desktop', LOCAL, true), false)
  assert.equal(toolOffered('chatgpt', LOCAL, true), false)
  assert.equal(toolOffered('claude-code', LOCAL, true), true)
  assert.equal(toolOffered('any', LOCAL, true), true)
})

test('hosted pages do not change, and an open install at a public address keeps every tool', () => {
  assert.deepEqual(toolsFor(M, false), TOOLS)
  assert.deepEqual(toolsFor(LOCAL, false), TOOLS) // a hosted build on a developer's PC
  assert.deepEqual(toolsFor('https://scrutifai.example.org/mcp', true), TOOLS)
  assert.equal(toolOffered('chatgpt', LOCAL, false), true)
})

test('the sentence for the tools that are not offered says why, in plain words', () => {
  assert.equal(WEB_TOOLS_NOTE, "ChatGPT and claude.ai on the web cannot reach a ScrutifAI on your own PC. They work with ScrutifAI's servers.")
  assert.doesNotMatch(WEB_TOOLS_NOTE, /[—;]|MCP|OAuth|loopback|localhost/)
})

test('the Connect page offers the tools of toolsFor, falls back from a tool that is not offered, and links the sentence to More computers', () => {
  const page = read('./pages/Connect.tsx')
  assert.match(page, /const tools = toolsFor\(mcpUrl, OPEN_EDITION\)/)
  assert.match(page, /tools\.map\(\(x\) => \(/)
  assert.doesNotMatch(page, /TOOLS\.(map|findIndex)|TOOLS\[/)
  assert.match(page, /tools\.some\(\(x\) => x\.id === picked\) \? picked : tools\[0\]\.id/)
  assert.match(page, /\{tools\.length < TOOLS\.length && \(/)
  assert.match(page, /t\(WEB_TOOLS_NOTE\)\}\s*<a href="\/more-computers">\{t\('More computers'\)\}<\/a>/)
})

test('the Home card leaves the same tools out', () => {
  const box = read('./components/o1/HomeBoxes.tsx')
  assert.match(box, /HOME_TOOLS\.filter\(\(tool\) => toolOffered\(tool\.id, mcpUrl, OPEN_EDITION\)\)/)
})

// The start window of `up` no longer names this command (easy-start round: the rest is done in the browser), so
// nothing here reads cli/src/local.ts.
test('open edition: the command is npx scrutifai connect, and nothing says it signs you in', () => {
  assert.equal(OPEN_COMMAND, 'npx scrutifai connect')
  assert.equal(oneCommand(true), OPEN_COMMAND)
  assert.equal(commandSays(true), OPEN_COMMAND_SAYS)
  assert.doesNotMatch(`${OPEN_COMMAND_SAYS} ${OPEN_COMMAND_WHEN}`, /sign/i)
  assert.equal(OPEN_COMMAND_WHEN, 'It works when you started ScrutifAI with npx scrutifai start.')
})

test('hosted: the command and its sentence are as they were', () => {
  assert.equal(oneCommand(false), 'npx scrutifai')
  assert.equal(commandSays(false), ONE_COMMAND_SAYS)
  assert.equal(ONE_COMMAND_SAYS, 'It signs you in, finds the agents on this computer and adds ScrutifAI to each one, with our skills where the tool has them.')
})

test('Home and Connect take the command and its sentence from the edition', () => {
  const connect = read('./pages/Connect.tsx')
  const home = read('./pages/Home.tsx')
  const box = read('./components/o1/HomeBoxes.tsx')
  assert.match(connect, /t\(commandSays\(OPEN_EDITION\)\)/)
  assert.match(connect, /OPEN_EDITION && <>\s*\{t\(OPEN_COMMAND_WHEN\)\}/)
  for (const page of [connect, home, box]) {
    assert.match(page, /text=\{oneCommand\(OPEN_EDITION\)\}/)
    assert.doesNotMatch(page, /ONE_COMMAND\b(?!_)/)
  }
  assert.match(box, /OPEN_EDITION && <>\s*\{t\(OPEN_COMMAND_WHEN\)\}/)
})

// Easy-start round, W2: away from the user's own PC each tool's tab starts with one line for that tool.
test('a tool the command knows gets one line: npx scrutifai connect --tool <id>', () => {
  assert.deepEqual(COMMAND_TOOLS, ['claude-code', 'codex', 'gemini', 'cursor', 'vscode', 'windsurf', 'opencode', 'grok', 'muse'])
  for (const id of COMMAND_TOOLS) assert.equal(toolCommand(id), `npx scrutifai connect --tool ${id}`)
  assert.equal(toolCommand('claude-code'), 'npx scrutifai connect --tool claude-code')
  // set up on a web page or with a token: no line
  for (const id of ['claude-desktop', 'chatgpt', 'any', 'api'] as const) assert.equal(toolCommand(id), null, id)
  // every id is one the command takes for --tool (cli/src/connect/targets.ts TARGETS)
  const targets = read('../../cli/src/connect/targets.ts')
  for (const id of COMMAND_TOOLS) assert.ok(targets.includes(`id: '${id}'`), id)
})

test('the sentence over the line names the tool, in plain words', () => {
  assert.equal(TOOL_COMMAND_SAYS, 'Easiest: paste this in a terminal. It adds ScrutifAI to {name}.')
  assert.equal(OR_BY_HAND, 'Or by hand')
  assert.doesNotMatch(`${TOOL_COMMAND_SAYS} ${OR_BY_HAND}`, /[—;]|MCP|OAuth|token|CLI|config/i)
})

test('the tab shows the line first and the old block under Or by hand, but not on the user\'s own PC', () => {
  const page = read('./pages/Connect.tsx')
  // on the user's own PC the app adds the tool itself (the box above), so no tab sends anyone to a terminal first
  assert.match(page, /const easy = thisPc \? null : toolCommand\(tool\)/)
  const panel = page.slice(page.indexOf('role="tabpanel"'), page.indexOf('{tools.length < TOOLS.length && ('))
  const at = (s: string) => {
    const i = panel.indexOf(s)
    assert.ok(i > 0, s)
    return i
  }
  const order = [
    at('{easy && ('),
    at('{t(TOOL_COMMAND_SAYS, { name })}'),
    at('<CopyBlock text={easy} label={name} oneLine />'),
    at('{t(OR_BY_HAND)}'),
    at('{setup.link && ('),
    at('<CopyBlock text={setup.copy} label={name} />'),
    at('{setup.steps.map((s) => ('),
  ]
  assert.deepEqual(order, [...order].sort((a, b) => a - b))
  // the open edition away from this PC: the line works only for an install started with `up`, and the page says so
  assert.match(panel, /\{t\(TOOL_COMMAND_SAYS, \{ name \}\)\}\s*\{OPEN_EDITION && <> \{t\(OPEN_COMMAND_WHEN\)\}<\/>\}/)
})

// Follow-up F1 to F3: on the user's own PC the app adds ScrutifAI to a tool itself, so no page there shows the command.
test('openOnThisPc: the open edition opened at an address on the PC itself, signed in or not', () => {
  for (const url of ['http://127.0.0.1:8642', 'http://localhost:5183', 'http://[::1]:8642']) assert.equal(openOnThisPc(true, url), true, url)
  assert.equal(openOnThisPc(true, 'https://scrutifai.example.org'), false) // an open install at another address
  assert.equal(openOnThisPc(true, 'http://192.168.1.5:8642'), false)
  assert.equal(openOnThisPc(false, 'http://localhost:5183'), false) // a hosted build on a developer's PC
  assert.equal(openOnThisPc(false, 'https://app.scrutifai.com'), false)
})

test('F1: Home\'s Connect your agent box on this PC has a link to the Add buttons in place of the command', () => {
  const box = read('./components/o1/HomeBoxes.tsx')
  assert.match(box, /const thisPc = openOnThisPc\(OPEN_EDITION, location\.origin\)/)
  const top = box.slice(box.indexOf('<section className="o1-box" id="connect">'), box.indexOf("{t('Or add the connector by hand')}"))
  assert.match(top, /\{thisPc \? \(/)
  const [here, elsewhere] = top.split(') : (')
  assert.ok(here.includes("{t('Already work in Claude Code, Codex or another tool? Add ScrutifAI to it.')}"))
  assert.match(here, /<a className="o1-btn o1-btn-primary" href="\/connect#own-tools">\s*\{t\('Add to my tool'\)\}\s*<\/a>/)
  assert.ok(!/oneCommand|O1Copy|npx/.test(here), 'no command on this PC')
  // everywhere else the box is as it was
  assert.ok(elsewhere.includes("{t('Run this once. It adds ScrutifAI to the agents on your computer.')}"))
  assert.ok(elsewhere.includes('<O1Copy text={oneCommand(OPEN_EDITION)} prompt label={t(\'The one command\')} />'))
  // the rest of the box stays: the tools to set up by hand, the address, what has connected
  const rest = box.slice(box.indexOf("{t('Or add the connector by hand')}"))
  for (const s of ['HOME_TOOLS.filter(', "<O1Copy text={mcpUrl} label={t('Server address for any tool:')} />", "{t('Connected')}"]) assert.ok(rest.includes(s), s)
  // the link lands on the box (pages/Connect.tsx scrolls to it)
  assert.match(read('./pages/Connect.tsx'), /location\.hash === '#own-tools'/)
  assert.match(read('./components/o1/OwnTools.tsx'), /id="own-tools"/)
})

test('F3: the Connect page on this PC has no one-command card and no line for a terminal, and keeps the server address', () => {
  const page = read('./pages/Connect.tsx')
  assert.match(page, /const thisPc = openOnThisPc\(OPEN_EDITION, location\.origin\)/)
  // the card with the command is for everywhere else
  assert.match(page, /\{!thisPc && \(\s*<section className="pr-card">\s*<h2>\{t\('Easiest: one command'\)\}<\/h2>/)
  assert.match(page, /const easy = thisPc \? null : toolCommand\(tool\)/)
  // the address the by-hand steps need is under the tabs there
  const underTabs = page.slice(page.indexOf('role="tabpanel"'))
  assert.match(underTabs, /\{thisPc && \(\s*<p className="pr-muted">\s*\{t\('Server address for any tool:'\)\} <code className="pr-file">\{mcpUrl\}<\/code>\s*<\/p>\s*\)\}/)
  // with no card before it, the tabs' card does not start with "Or"
  assert.match(page, /<h2>\{thisPc \? t\('Pick your tool'\) : t\('Or pick your tool'\)\}<\/h2>/)
  // the address is on the page once in either case
  assert.equal(page.split("{t('Server address for any tool:')}").length - 1, 2)
})
