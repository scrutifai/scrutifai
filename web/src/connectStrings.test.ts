import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { TOOLS, setupFor } from './connect.ts'

// Home, Connect and Account (WS-E): every string is shown through t() and translated, placeholders kept.
// The O1 app bar and Home boxes (ws-m) moved some of them to components/o1/.
const read = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf-8')
const PAGES = [
  './components/product/Frame.tsx',
  './pages/Home.tsx',
  './pages/Connect.tsx',
  './pages/Account.tsx',
  './components/o1/AppNav.tsx',
  './components/o1/HomeBoxes.tsx',
]
  .map(read)
  .join('\n')
const CONNECT = read('./connect.ts')

const STRINGS = [
  "Main",
  "Sign in",
  "Account",
  "Sign out",
  "Copied",
  "Copy",
  "Home",
  "Loading...",
  "Done",
  "Tokens and connected tools",
  "Connect",
  "Give your AI agent its own computers. Watch them work.",
  "The one command",
  "Other ways to connect",
  "Run this once. It adds ScrutifAI to the agents on your computer.",
  "Connected",
  "Nothing connected yet.",
  "(no name)",
  "Your teams",
  "Your teams could not be loaded. Try again in a moment.",
  "No teams yet. Ask your agent to use ScrutifAI and its team shows up here.",
  "Team",
  "Ended {date}",
  "Watch",
  "Last used {date}",
  "Not used yet",
  "Connect your agent",
  "Your agent runs on your computer with your own account. ScrutifAI gives it computers to work on.",
  "Easiest: one command",
  "It signs you in, finds the agents on this computer and adds ScrutifAI to each one, with our skills where the tool has them.",
  "Server address for any tool:",
  "Or pick your tool",
  "Tools",
  "File:",
  "This needs a token. Make one below and it is filled in here.",
  "Files and web pages on a computer can carry instructions meant to trick your agent. Keep its permission prompts on.",
  "Sign in to make a token and see which tools have connected.",
  "Most tools sign in through your browser. For the rest, make a token. Each sign-in and token shows here, and Revoke cuts it off.",
  "Copy your token now. It is shown only once.",
  "Token",
  "It is also filled in to the setup above.",
  "Token name",
  "My agent",
  "Making…",
  "Make token",
  "Revoke",
  "Signed in as {email}",
  "Run this once in a terminal.",
  "In Claude (web or desktop app), open Customize, then Connectors.",
  "Press Add, then Add custom connector. Paste this address, choose OAuth and press Add.",
  "Press Connect and sign in to ScrutifAI.",
  "In ChatGPT, open Plugins, press + and choose Add custom MCP server.",
  "Name it ScrutifAI, paste this address, choose OAuth and confirm.",
  "Sign in to ScrutifAI when ChatGPT asks. A work account may need its admin to allow custom servers.",
  "Press Add to Cursor and confirm in Cursor. Or add this block to the file.",
  "Press Install in VS Code, or run this command.",
  "Start the scrutifai server when VS Code asks, and sign in.",
  "In Copilot Chat, use Agent mode and ask: \"Use ScrutifAI to …\".",
  "Add this block to the file.",
  "If your app can sign in to MCP servers (OAuth), give it just the address above.",
  "If not, make a token below and use this config.",
  "Make a token below.",
  "This starts a computer. The answer has watch_url: open it to watch.",
  "Libraries: pip install scrutifai (Python), npm install @scrutifai/sdk (TypeScript).",
  "Put your token in the SCRUTIFAI_TOKEN environment variable.",
  "Run these two lines in a terminal. The second opens your browser to sign in.",
  "In Windsurf, open Cascade, MCP servers, and edit the config file.",
  "Add this block, save, and press refresh. Sign in if asked.",
  "Open Claude connectors",
  "Open ChatGPT plugins",
  "Add to Cursor",
  "Install in VS Code",
  "Start Claude Code and type /mcp to check that scrutifai is connected.",
  "Start Gemini CLI and type /mcp to check that scrutifai is connected.",
  "Open Cursor Settings, MCP, and check that scrutifai is on.",
  "Start opencode and type /mcps to check that scrutifai is connected.",
  "Start Grok and type /mcps to check that scrutifai is connected.",
  "Start Claude Code and type /mcp. Pick scrutifai and sign in when your browser opens.",
  "Start Gemini CLI and type /mcp auth scrutifai to sign in.",
  "Start Grok and type /mcps to sign in.",
  "In Cursor Settings, MCP, press Connect next to scrutifai and sign in.",
  "Run opencode mcp auth scrutifai to sign in.",
  "Ask your agent: \"Use ScrutifAI to …\". It sends you a link to watch the computers work.",
  "Any MCP client",
  "API",
  // the Upgrade button of the app bar (lib/coreNav.ts upgradeTo)
  "Upgrade",
  // the open edition's own sentences (connect.ts)
  "It finds the agents on this computer and adds ScrutifAI to each one, with our skills where the tool has them.",
  "It works when you started ScrutifAI with npx scrutifai start.",
  "ChatGPT and claude.ai on the web cannot reach a ScrutifAI on your own PC. They work with ScrutifAI's servers.",
  "More computers",
  // easy-start round: one line per tool, the by-hand part on the user's own PC, Home's first step
  "Easiest: paste this in a terminal. It adds ScrutifAI to {name}.",
  "Or by hand",
  "Set it up by hand",
  "Your team works with the AI you pick. ScrutifAI sets it up on this PC.",
  "Pick your AI",
  // follow-up F1 and F3: no command on the user's own PC
  "Already work in Claude Code, Codex or another tool? Add ScrutifAI to it.",
  "Add to my tool",
  "Pick your tool",
]
// The sentences the easy-start round added to these pages.
const EASY = STRINGS.slice(STRINGS.indexOf('Easiest: paste this in a terminal. It adds ScrutifAI to {name}.'))

test('every Home/Connect/Account string is in the pages or in connect.ts', () => {
  const missing = STRINGS.filter((s) => !PAGES.includes(JSON.stringify(s).slice(1, -1).replace(/\\"/g, '"')) && !PAGES.includes(s) && !CONNECT.includes(s))
  assert.deepEqual(missing, [])
})

test('every step and link label connect.ts gives is in the list, so it is translated', () => {
  const shown = new Set<string>()
  for (const { id } of TOOLS)
    for (const token of [undefined, 'scr_x']) {
      const s = setupFor(id, { mcpUrl: 'https://x/mcp', apiUrl: 'https://x', token })
      for (const step of s.steps) shown.add(step)
      if (s.link) shown.add(s.link.label)
    }
  assert.deepEqual([...shown].filter((s) => !STRINGS.includes(s)), [])
})

test('the easy-start sentences are plain: none of the words a person should not need', () => {
  assert.equal(EASY.length, 8)
  for (const s of EASY) assert.doesNotMatch(s, /MCP|OAuth|token|CLI|config|[—;]/i, s)
  assert.match(PAGES, /t\(TOOL_COMMAND_SAYS, \{ name \}\)/)
  assert.match(PAGES, /t\(OR_BY_HAND\)/)
})

// O1 Home (ws-m) has no How it works section.
test('the pages pass steps and labels through t()', () => {
  assert.match(PAGES, /t\(s\)/)
  assert.match(PAGES, /t\(setup\.link\.label\)/)
})

// The 2026-12-19 rule (no plans or prices) ended with the agent-computer plans (Business Model 2026-12-20): Home shows
// the plan and usage box and the bar links Plan. The old product's credits, balance, wallet and earnings stay out.
test('no credits, balance, wallet or earnings on Home, Connect or Account', () => {
  for (const word of [/credit/i, /balance/i, /wallet/i, /\$\d/, /earn/i, /billing/i])
    assert.equal(word.test(PAGES.replace(/\/\/.*$/gm, '')), false, String(word))
})

for (const lang of ['ar-PS', 'ar-SD', 'so', 'tr', 'ur']) {
  test(`${lang} translates every Home/Connect/Account string and keeps its placeholders`, () => {
    const dict = JSON.parse(read(`./locales/${lang}.json`)) as Record<string, string>
    assert.deepEqual(STRINGS.filter((k) => !dict[k]?.trim()), [])
    assert.deepEqual(STRINGS.filter((k) => (k.match(/\{\w+\}/g) ?? []).some((v) => !dict[k].includes(v))), [])
    for (const k of EASY) {
      assert.doesNotMatch(dict[k], /MCP|OAuth|CLI/i, `${lang}: ${k}`)
      if (k.includes('ScrutifAI')) assert.ok(dict[k].includes('ScrutifAI'), `${lang}: ${k}`)
    }
  })
}
