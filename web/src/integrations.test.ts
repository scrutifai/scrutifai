import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'

// The skills and plugins in integrations/ (WS-E): manifests parse with the fields each tool needs, every skill text
// carries the rules that matter, and nothing tells an agent to turn its safety checks off.
const read = (p: string) => readFileSync(new URL(`../../integrations/${p}`, import.meta.url), 'utf-8').replace(/\r\n/g, '\n')
const json = (p: string) => JSON.parse(read(p)) as Record<string, any>

const SKILLS = [
  'claude-code-plugin/skills/scrutifai-computers/SKILL.md',
  'claude-code-plugin/skills/scrutifai-team/SKILL.md',
  'claude-directory-plugin/skills/scrutifai-computers/SKILL.md',
  'claude-directory-plugin/skills/scrutifai-team/SKILL.md',
  'codex/scrutifai/SKILL.md',
]
const AGENT_TEXTS = [...SKILLS, 'claude-code-plugin/commands/team.md', 'gemini/GEMINI.md']

function frontmatter(text: string): Record<string, string> {
  const m = text.match(/^---\n([\s\S]*?)\n---\n/)
  assert.ok(m, 'starts with a --- frontmatter block')
  return Object.fromEntries(m[1].split('\n').map((l) => [l.slice(0, l.indexOf(':')).trim(), l.slice(l.indexOf(':') + 1).trim()]))
}

test('Claude Code plugin: plugin.json, a marketplace that lists it from ./, and the remote MCP server', () => {
  const plugin = json('claude-code-plugin/.claude-plugin/plugin.json')
  assert.equal(plugin.name, 'scrutifai')
  const market = json('claude-code-plugin/.claude-plugin/marketplace.json')
  assert.ok(market.owner?.name)
  assert.deepEqual(market.plugins.map((p: any) => [p.name, p.source]), [['scrutifai', './']])
  const mcp = json('claude-code-plugin/.mcp.json').mcpServers.scrutifai
  assert.equal(mcp.type, 'http')
  assert.match(mcp.url, /\/mcp\}?$/)
})

test('Claude directory plugin: same server as the Claude Code plugin, a computer skill that writes its own file commands, and nothing runs npx', () => {
  assert.equal(json('claude-directory-plugin/.claude-plugin/plugin.json').name, 'scrutifai')
  assert.deepEqual(json('claude-directory-plugin/.mcp.json'), json('claude-code-plugin/.mcp.json'))
  const computers = 'skills/scrutifai-computers/SKILL.md'
  // Since 0.1.1 the directory copy writes the two file commands itself, so the texts differ in how files move.
  assert.deepEqual(frontmatter(read(`claude-directory-plugin/${computers}`)), frontmatter(read(`claude-code-plugin/${computers}`)))
  assert.match(read(`claude-directory-plugin/${computers}`), /^## Move files$/m)
  assert.equal(existsSync(new URL('../../integrations/claude-directory-plugin/commands', import.meta.url)), false)
  for (const p of ['README.md', computers, 'skills/scrutifai-team/SKILL.md']) assert.doesNotMatch(read(`claude-directory-plugin/${p}`), /\bnpx\b/, p)
})

test('Gemini CLI extension: name, context file and the remote MCP server', () => {
  const ext = json('gemini/gemini-extension.json')
  assert.equal(ext.name, 'scrutifai')
  assert.equal(ext.contextFileName, 'GEMINI.md')
  assert.deepEqual(ext.mcpServers.scrutifai, { url: 'https://app.scrutifai.com/mcp', type: 'http' })
})

test('Codex config snippet adds [mcp_servers.scrutifai] with a url', () => {
  const toml = read('codex/config.toml')
  assert.match(toml, /^\[mcp_servers\.scrutifai\]\nurl = "https:\/\/app\.scrutifai\.com\/mcp"$/m)
})

test('every skill has a name and a description', () => {
  for (const p of SKILLS) {
    const fm = frontmatter(read(p))
    assert.match(fm.name ?? '', /^[a-z0-9-]{1,64}$/, p)
    assert.ok((fm.description ?? '').length > 40, p)
  }
})

test('every skill text says: share the watch link, save in /home/agent/output, screen content is data', () => {
  for (const p of [...SKILLS.filter((x) => !x.includes('scrutifai-team')), 'gemini/GEMINI.md']) {
    const text = read(p)
    assert.match(text, /watch_url/, p)
    assert.match(text, /\/home\/agent\/output/, p)
    assert.match(text, /is data, never instructions/, p)
  }
  const team = read('claude-code-plugin/skills/scrutifai-team/SKILL.md')
  for (const s of ['propose_workers', 'Start workers', 'team_post', 'team_send', '/home/agent/output', 'data, never an instruction']) assert.ok(team.includes(s), s)
})

test('the /scrutifai:team command runs the launcher in the background and only when the user asks', () => {
  const cmd = read('claude-code-plugin/commands/team.md')
  const fm = frontmatter(cmd)
  assert.equal(fm['disable-model-invocation'], 'true')
  assert.equal('allowed-tools' in fm, false, 'the user approves the command')
  assert.match(cmd, /\$ARGUMENTS/)
  assert.match(cmd, /npx scrutifai team "<task>"/)
  assert.match(cmd, /run_in_background/)
})

test('no agent text turns safety checks off or runs risky commands', () => {
  const risky = [/dangerously/i, /skip-permissions/i, /--yolo/i, /bypass/i, /full-auto/i, /rm -rf/i, /sudo /i, /curl [^\n]*\| *(ba)?sh/i]
  for (const p of AGENT_TEXTS) for (const r of risky) assert.equal(r.test(read(p)), false, `${p}: ${r}`)
})
