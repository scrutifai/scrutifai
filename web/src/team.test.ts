import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  TEAM_STRINGS, agentProblem, arrow, busyLabels, canMessage, chooseTab, clampChatWidth, downloadPath, dragWidth, filesTree,
  firstLine, formatSize, isSystem, keyWidth, layout, memberState, modelName, newestFirst, proposalButton, proposalRows, screenClass,
  forOwner, shouldStick, sharedLabel, showBig, storedChatWidth, tabs, thread, timeline, totalUnread, unread, type TeamMember, type TeamMessage,
  ALL_SAVED, LOST_FROM_COPY, LOST_NOT_SAVED, anySaved, lostLabels, stoppedLines,
  feedPollMs, savingLabels, sameJson, hiddenFile, outputTree, shownRows, ROWS_STEP, zipScope, type TeamFeed, offlineLine,
} from './team.ts'

// The team page (pages/TeamView.tsx) reads GET /teams/{id}: members, pins and every message with its sender and receiver.
const msg = (id: string, from: string, to: string, text = 'x'): TeamMessage => ({ id, ts: '2026-12-19T12:00:00Z', from, to, text, files: [] })
const member = (label: string, activity = 'quiet', status = 'running'): TeamMember => ({
  label, role: label === 'Lead' ? 'lead' : 'worker', run_id: `r-${label}`, status, activity,
})
const team = [member('Lead'), member('W1', 'busy'), member('W2', 'waiting'), member('W3')]

const messages = [
  msg('t1', 'Lead', '#team', 'Plan: @W1 AARP'),
  msg('e2', 'owner', 'W1', 'use 2026'),
  msg('e3', 'W1', 'owner', 'ok'),
  msg('t4', 'W1', 'Lead', 'found 3'),
  msg('t5', 'W2', 'W3', 'see sheet'),
  msg('t6', 'owner', '#team', 'add Ohio'),
]

test('#team can be written while a member the owner controls chats; a member tab needs it running', () => {
  const held = [member('Lead', 'quiet', 'user_control'), member('W1', 'quiet', 'done'), member('W2')]
  assert.equal(canMessage(held.slice(0, 2), '#team'), true)
  assert.equal(canMessage(held, 'Lead'), false)
  assert.equal(canMessage(held, 'W1'), false)
  assert.equal(canMessage(held, 'W2'), true)
  assert.equal(canMessage([member('Lead', 'quiet', 'done')], '#team'), false)
})

test('screen classes are all team- names, so app-wide rules (.lead has max-width 640px) never shrink a screen', () => {
  assert.equal(screenClass(true, 'lead'), 'team-screen team-big team-lead')
  assert.equal(screenClass(false, 'worker'), 'team-screen team-small')
  const css = readFileSync(new URL('./team.css', import.meta.url), 'utf8')
  assert.match(css, /\.team-screen\.team-lead \{[^}]*border-color/)
  assert.doesNotMatch(css, /\.team-screen\.(lead|big|small)\b/)
})

test('tabs are #team then each member in order', () => {
  assert.deepEqual(tabs(team), ['#team', 'Lead', 'W1', 'W2', 'W3'])
})

test('#team shows only the channel', () => {
  assert.deepEqual(thread(messages, '#team').map((m) => m.id), ['t1', 't6'])
})

test("a member's tab is its chat with the owner and its private messages", () => {
  assert.deepEqual(thread(messages, 'W1').map((m) => m.id), ['e2', 'e3', 't4'])
  assert.deepEqual(thread(messages, 'Lead').map((m) => m.id), ['t4'])
  assert.deepEqual(thread(messages, 'W3').map((m) => m.id), ['t5'])
})

test('unread counts what came after the last seen message, to the owner only', () => {
  const counts = unread(messages, team, { '#team': 't1', W1: 'e2' })
  assert.equal(counts['#team'], 0) // t6 is the owner's own
  assert.equal(counts.W1, 1) // e3 to the owner; t4 is to the Lead
  assert.equal(counts.Lead, 0) // t4 is member-to-member
  assert.equal(counts.W2, 0)
})

test('unread counts only messages addressed to the owner, never member-to-member or channel posts', () => {
  const all = [
    msg('a1', 'W1', 'W2', 'between'),
    msg('a2', 'Lead', '#team', 'to everyone'),
    msg('a3', 'W1', 'owner', 'for you'),
    { ...msg('a4', 'W2', 'Lead', 'question'), question: true },
    msg('a5', 'owner', 'W1', 'mine'),
  ]
  const counts = unread(all, team, {})
  assert.equal(counts['#team'], 0)
  assert.equal(counts.W1, 1) // a3; a1 is not shown here and a5 is the owner's
  assert.equal(counts.W2, 1) // the question
  assert.equal(counts.Lead, 1) // the question shows in the Lead's tab too
  assert.equal(unread([msg('b1', 'W1', 'W2')], team, {}).W1, 0)
})

test('forOwner: to the owner, a question, a system line or the owner own; not member-to-member or channel posts', () => {
  assert.equal(forOwner(msg('1', 'W1', 'owner')), true)
  assert.equal(forOwner(msg('2', 'owner', 'W1')), true)
  assert.equal(forOwner(msg('3', 'owner', '#team')), true)
  assert.equal(forOwner({ ...msg('4', 'W1', 'Lead'), question: true }), true)
  assert.equal(forOwner({ ...msg('5', 'system', '#team'), system: true }), true)
  assert.equal(forOwner(msg('6', 'W1', 'W2')), false)
  assert.equal(forOwner(msg('7', 'Lead', '#team')), false)
})

test('shouldStick follows only a view at or within 80px of the bottom', () => {
  assert.equal(shouldStick(500, 1000, 500), true) // exactly at the bottom
  assert.equal(shouldStick(420, 1000, 500), true) // 80 px up
  assert.equal(shouldStick(419, 1000, 500), false)
  assert.equal(shouldStick(0, 1000, 500), false)
  assert.equal(shouldStick(0, 300, 500), true) // nothing to scroll
})

test('layout puts the big one first and the rest in label order', () => {
  assert.deepEqual(layout(['Lead', 'W1', 'W2', 'W3'], 'W2'), { big: 'W2', small: ['Lead', 'W1', 'W3'] })
  assert.deepEqual(layout(['Lead', 'W1', 'W2', 'W3'], 'nobody'), { big: 'Lead', small: ['W1', 'W2', 'W3'] })
})

test('arrow names the sender and receiver, with the owner as You', () => {
  assert.equal(arrow(msg('a', 'W2', 'Lead'), 'You'), 'W2 → Lead')
  assert.equal(arrow(msg('a', 'owner', '#team'), 'You'), 'You → #team')
  assert.equal(arrow(msg('a', 'W1', 'owner'), 'You'), 'W1 → You')
})

test('busy labels are the members working now', () => {
  assert.deepEqual(busyLabels(team), ['W1'])
  assert.deepEqual(busyLabels([member('W1', 'busy', 'done')]), [])
  assert.deepEqual(busyLabels([member('W1', 'thinking'), member('W2', 'quiet')]), ['W1']) // thinking shows the dots too
})

for (const lang of ['ar-PS', 'ar-SD', 'so', 'tr', 'ur']) {
  test(`${lang} translates the team page strings`, () => {
    const dict = JSON.parse(readFileSync(new URL(`./locales/${lang}.json`, import.meta.url), 'utf-8')) as Record<string, string>
    for (const k of TEAM_STRINGS) assert.ok(dict[k]?.trim(), k)
  })
}

// ---- v2 (docs/superpowers/specs/2026-12-19-agent-team-v2-design.md D17-D19) ----

test('the chat width stays between 280 px and half the window, 340 px by default', () => {
  assert.equal(clampChatWidth(100, 1920), 280)
  assert.equal(clampChatWidth(500, 1920), 500)
  assert.equal(clampChatWidth(1200, 1920), 960)
  assert.equal(clampChatWidth(700, 1366), 683)
  assert.equal(clampChatWidth(400, 500), 280) // a tiny window still gets the minimum
  assert.equal(storedChatWidth(null, 1920), 340)
  assert.equal(storedChatWidth('junk', 1920), 340)
  assert.equal(storedChatWidth('520', 1920), 520)
  assert.equal(storedChatWidth('900', 1366), 683)
})

test('dragging the chat edge sizes the chat from the far side (the left side in a right-to-left language)', () => {
  assert.equal(dragWidth({ x: 1500, left: 0, right: 1920, rtl: false, win: 1920 }), 420)
  assert.equal(dragWidth({ x: 1900, left: 0, right: 1920, rtl: false, win: 1920 }), 280)
  assert.equal(dragWidth({ x: 200, left: 0, right: 1920, rtl: false, win: 1920 }), 960)
  assert.equal(dragWidth({ x: 420, left: 0, right: 1920, rtl: true, win: 1920 }), 420)
})

test('arrow keys on the chat edge move it 16 px, Home and End jump to the limits', () => {
  assert.equal(keyWidth(340, 'ArrowLeft', false, 1920), 356)
  assert.equal(keyWidth(340, 'ArrowRight', false, 1920), 324)
  assert.equal(keyWidth(340, 'ArrowLeft', true, 1920), 324)
  assert.equal(keyWidth(340, 'Home', false, 1920), 280)
  assert.equal(keyWidth(340, 'End', false, 1920), 960)
  assert.equal(keyWidth(280, 'ArrowRight', false, 1920), 280)
  assert.equal(keyWidth(340, 'a', false, 1920), null)
})

test("making a computer big opens that agent's chat tab and shows the chat (D18)", () => {
  assert.deepEqual(showBig('W1'), { big: 'W1', tab: 'W1', open: true, panel: 'chat' })
})

test('choosing a tab does not move the computers (D18)', () => {
  const view = { big: 'W1', tab: 'W1', open: true, panel: 'chat' as const }
  assert.deepEqual(chooseTab(view, 'W2'), { big: 'W1', tab: 'W2', open: true, panel: 'chat' })
})

test('system lines are the system sender and owner-block notes marked system', () => {
  assert.equal(isSystem(msg('a', 'system', '#team')), true)
  assert.equal(isSystem({ ...msg('a', 'owner', 'Lead'), system: true }), true)
  assert.equal(isSystem(msg('a', 'owner', 'Lead')), false)
})

const proposal = (status = 'pending', created_at = '2026-12-19T12:00:30Z') => ({
  id: 'p1', status, note: 'Sonnet for the searches', created_at,
  workers: [
    { label: 'W1', task: 'Find grants in Ohio\nList each with its deadline', model: 'claude-sonnet-5-5', model_name: 'Sonnet 5.5' },
    { label: 'W2', task: 'Check the rules', model: 'claude-haiku-5-5', model_name: 'Haiku 5.5' },
  ],
})

test('the proposal card sits in #team and the Lead tab at the time it was made', () => {
  const list = [
    { ...msg('a', 'Lead', '#team'), ts: '2026-12-19T12:00:00Z' },
    { ...msg('b', 'owner', 'Lead'), ts: '2026-12-19T12:00:10Z' },
    { ...msg('c', 'W1', '#team'), ts: '2026-12-19T12:01:00Z' },
  ]
  const kinds = (tab: string) => timeline(list, tab, proposal()).map((i) => (i.kind === 'proposal' ? 'P' : i.msg.id))
  assert.deepEqual(kinds('#team'), ['a', 'P', 'c'])
  assert.deepEqual(kinds('Lead'), ['b', 'P'])
  assert.deepEqual(kinds('W1'), [])
  assert.deepEqual(timeline(list, '#team', null).length, 2)
})

test('proposal rows give the label, the model name and the first line of the task', () => {
  const rows = proposalRows(proposal())
  assert.deepEqual(rows[0], { label: 'W1', model: 'Sonnet 5.5', first: 'Find grants in Ohio', full: 'Find grants in Ohio\nList each with its deadline', more: true })
  assert.equal(rows[1].more, false)
  assert.equal(proposalRows({ ...proposal(), workers: [{ label: 'W1', task: 't', model: 'claude-opus-5-5' }] })[0].model, 'Opus 5.5')
})

test('a team made over MCP tags its Lead with the agent tool it runs in', () => {
  assert.equal(modelName('codex', [], null), 'Codex')
  assert.equal(modelName('claude', [], null), 'Claude Code')
  assert.equal(modelName('gemini', [], null), 'Gemini CLI')
  assert.equal(modelName('gpt-5-codex', [], null), 'gpt-5-codex')
})

test('a proposed worker with no model (a team made over MCP) has no model chip, and no Claude name', () => {
  const row = proposalRows({ ...proposal(), workers: [{ label: 'W1', task: 't', model: null, model_name: null }] })[0]
  assert.equal(row.model, null)
  assert.equal(proposalRows({ ...proposal(), workers: [{ label: 'W1', task: 't', model: 'codex', model_name: 'Codex (default model)' }] })[0].model, 'Codex (default model)')
})

test('the Start workers button reads Start, then Starting, then Started; a replaced proposal has none', () => {
  assert.deepEqual(proposalButton('pending', false), { text: 'Start workers', disabled: false })
  assert.deepEqual(proposalButton('pending', true), { text: 'Starting…', disabled: true })
  assert.deepEqual(proposalButton('accepted', false), { text: 'Started', disabled: true })
  assert.equal(proposalButton('replaced', false), null)
})

test('a model name comes from the team models, then the proposal, then the id itself', () => {
  const models = [{ id: 'claude-opus-5-5', name: 'Opus 5.5', harness: 'claude' }]
  assert.equal(modelName('claude-opus-5-5', models, null), 'Opus 5.5')
  assert.equal(modelName('claude-sonnet-5-5', models, proposal()), 'Sonnet 5.5')
  assert.equal(modelName('claude-haiku-5-5', [], null), 'Haiku 5.5')
  assert.equal(modelName('gpt-6', [], null), 'gpt-6')
  assert.equal(modelName(null, models, null), null)
})

test('a member state reads Working, Waiting, Idle, Starting or Stopped', () => {
  assert.equal(memberState(member('W1', 'busy')), 'Working')
  assert.equal(memberState(member('W1', 'waiting')), 'Waiting')
  assert.equal(memberState(member('W1', 'thinking')), 'Thinking') // the launcher saw its log move: not Idle
  assert.equal(memberState(member('W1', 'quiet', 'user_control')), 'Idle')
  assert.equal(memberState(member('W1', 'quiet', 'starting')), 'Starting')
  assert.equal(memberState(member('W1', 'busy', 'done')), 'Stopped')
})

test("an agent that could not start shows its reason", () => {
  assert.equal(agentProblem({ ...member('W2'), agent: { state: 'failed', detail: 'codex is not installed' } }), 'codex is not installed')
  assert.equal(agentProblem({ ...member('W2'), agent: { state: 'failed', detail: null } }), '')
  assert.equal(agentProblem({ ...member('W2'), agent: { state: 'started', detail: null } }), null)
  assert.equal(agentProblem(member('W2')), null)
})

test('the shared folder becomes a tree: folders first, then files, by name, with sizes added up', () => {
  const tree = filesTree([
    { path: '/home/agent/team/notes.md', size: 10, mtime: '2026-12-19T12:00:00Z', dir: false },
    { path: '/home/agent/team/data', size: 0, mtime: '2026-12-19T12:00:00Z', dir: true },
    { path: '/home/agent/team/data/b.csv', size: 200, mtime: '2026-12-19T12:00:00Z', dir: false },
    { path: '/home/agent/team/data/a.csv', size: 100, mtime: '2026-12-19T12:00:00Z', dir: false },
    { path: '/home/agent/team/raw/deep/x.txt', size: 5, mtime: '2026-12-19T12:00:00Z', dir: false },
    { path: '/home/agent/team', size: 0, mtime: null, dir: true },
  ])
  assert.deepEqual(tree.map((n) => n.name), ['data', 'raw', 'notes.md'])
  assert.deepEqual(tree[0].children.map((n) => n.name), ['a.csv', 'b.csv'])
  assert.equal(tree[0].size, 300)
  assert.equal(tree[0].files, 2)
  assert.equal(tree[1].children[0].name, 'deep') // a parent folder the list left out is made
  assert.equal(tree[1].children[0].children[0].path, '/home/agent/team/raw/deep/x.txt')
  assert.equal(tree[2].dir, false)
})

test('saved shared files (team/... in the Lead outputs) make the same tree', () => {
  const tree = filesTree([{ path: 'team/data/a.csv', size: 1, mtime: null, dir: false }])
  assert.equal(tree[0].name, 'data')
  assert.equal(tree[0].children[0].path, 'team/data/a.csv')
})

test('sizes read in B, KB, MB and GB', () => {
  assert.equal(formatSize(0), '0 B')
  assert.equal(formatSize(999), '999 B')
  assert.equal(formatSize(1536), '1.5 KB')
  assert.equal(formatSize(25 * 1024 * 1024), '25 MB')
  assert.equal(formatSize(3 * 1024 ** 3), '3 GB')
})

test('files sent between agents are newest first', () => {
  const sent = [
    { id: 'a', from: 'W1', to: 'Lead', ts: '2026-12-19T12:00:00Z', files: [] },
    { id: 'b', from: 'W2', to: 'Lead', ts: '2026-12-19T12:05:00Z', files: [] },
    { id: 'c', from: 'W3', to: 'W1', ts: null, files: [] },
  ]
  assert.deepEqual(newestFirst(sent).map((s) => s.id), ['b', 'a', 'c'])
})

test('shared files download through a running member, else the Lead', () => {
  assert.equal(sharedLabel([member('Lead', 'quiet', 'done'), member('W1'), member('W2')]), 'W1')
  assert.equal(sharedLabel([member('Lead', 'quiet', 'done')]), 'Lead')
})

test('the file download link carries the computer and the path', () => {
  assert.equal(downloadPath('t1', 'Lead', '/home/agent/team/a b.csv'), '/teams/t1/files/download?label=Lead&path=%2Fhome%2Fagent%2Fteam%2Fa+b.csv')
})

test('the first line of a pin or task is shown, the rest folds away', () => {
  assert.deepEqual(firstLine('W1 (Sonnet 5.5): find grants\nAll of Ohio'), { first: 'W1 (Sonnet 5.5): find grants', more: true })
  assert.deepEqual(firstLine('  one line  '), { first: 'one line', more: false })
})

test('the hidden chat tab shows every unread message', () => {
  assert.equal(totalUnread({ '#team': 2, Lead: 0, W1: 3 }), 5)
})

test('the team page styles live in team.css, none are left in index.css', () => {
  const index = readFileSync(new URL('./index.css', import.meta.url), 'utf8')
  assert.doesNotMatch(index, /\.team-/)
})

const TEAM_FILES = [
  './pages/TeamView.tsx', './components/team/ChatPanel.tsx', './components/team/FilesPanel.tsx', './components/team/ProposalCard.tsx',
  './components/team/ScreenCard.tsx', './components/team/AllFiles.tsx', './components/team/Results.tsx', './components/team/VoiceMode.tsx',
  './components/team/Recordings.tsx', './components/team/PasswordPause.tsx', './components/team/LoginWindow.tsx',
]

test('every string the team page passes to t() is in TEAM_STRINGS, so the locale test covers it', () => {
  for (const f of TEAM_FILES) {
    const src = readFileSync(new URL(f, import.meta.url), 'utf8')
    for (const [, k] of src.matchAll(/\bt\('((?:[^'\\]|\\.)*)'/g)) assert.ok((TEAM_STRINGS as readonly string[]).includes(k), `${f}: ${k}`)
  }
})

test('the team page shows no cost, credit, balance or price (users never pay for computer time)', () => {
  for (const f of [...TEAM_FILES, './team.ts']) {
    const src = readFileSync(new URL(f, import.meta.url), 'utf8')
    assert.doesNotMatch(src, /\b(cost|credits?|balance|price|pricing|wallet)\b|£|\$\d/i, f)
  }
})

test('the pins are a strip of their own in the chat column, never laid over the messages', () => {
  const css = readFileSync(new URL('./team.css', import.meta.url), 'utf8')
  const rule = css.match(/\.team-pins \{([^}]*)\}/)?.[1] ?? ''
  assert.match(rule, /flex: none/)
  assert.doesNotMatch(rule, /position:\s*(absolute|fixed|sticky)/)
  const panel = readFileSync(new URL('./components/team/ChatPanel.tsx', import.meta.url), 'utf8')
  assert.ok(panel.indexOf('<Pins') < panel.indexOf('className="team-msgs"'), 'pins come before the message list')
  assert.match(panel, /aria-expanded=\{shown\}/) // they fold
})

// ---- after the team stops (docs/superpowers/plans/ws-g-report.md) ----

const stoppedFeed = (members: TeamMember[], stopped: string | null = '2026-12-19T20:46:18Z'): TeamFeed => ({
  id: 't', name: 'Demo', created_at: null, stopped_at: stopped, members, pins: [], messages: [],
})

test('the feed is polled every 2 s while live, every 3 s while a computer saves, and not at all once all is saved', () => {
  assert.equal(feedPollMs(stoppedFeed([member('Lead')], null)), 2000)
  const lead = { ...member('Lead', 'quiet', 'finishing'), saving: true }
  const w1 = { ...member('W1', 'quiet', 'rating_pending'), saving: false }
  assert.equal(feedPollMs(stoppedFeed([lead, w1])), 3000)
  assert.equal(feedPollMs(stoppedFeed([{ ...lead, status: 'rating_pending', saving: false }, w1])), null)
})

test('the computers still saving are named in order', () => {
  const f = stoppedFeed([{ ...member('Lead'), saving: true }, { ...member('W1'), saving: false }, { ...member('W2'), saving: true }])
  assert.deepEqual(savingLabels(f), ['Lead', 'W2'])
  assert.deepEqual(savingLabels(stoppedFeed([{ ...member('Lead'), saving: true }], null)), [])
})

test('an unchanged feed is the same, so the page does not draw it again', () => {
  const a = stoppedFeed([member('Lead')])
  assert.equal(sameJson(a, JSON.parse(JSON.stringify(a))), true)
  assert.equal(sameJson(a, { ...a, name: 'Other' }), false)
  assert.equal(sameJson(null, a), false)
})

test('lock files, Blender and editor backups and caches are hidden; real files are not', () => {
  for (const p of ['team/.~lock.BOARD.ods#', 'team/parts/body.blend1', 'parts/x.blend12', 'notes.md~', 'a/.x.swp', 'a/__pycache__/m.cpython-312.pyc', '.DS_Store'])
    assert.equal(hiddenFile(p), true, p)
  for (const p of ['team/parts/body.blend', 'final/car.png', 'build_body_v9.py', 'preview11.log.peak', 'a#b.txt'])
    assert.equal(hiddenFile(p), false, p)
})

test("a computer's saved files make a tree by folder, hidden files left out unless asked for", () => {
  const files = [
    { path: 'team/renders/f2.png', size: 2, hidden: false },
    { path: 'team/renders/f1.png', size: 1, hidden: false },
    { path: 'team/parts/body.blend1', size: 5, hidden: true },
    { path: 'final_Lead.log', size: 3, hidden: false },
  ]
  const tree = outputTree(files, false)
  assert.deepEqual(tree.map((n) => [n.name, n.dir, n.path]), [['team', true, 'team'], ['final_Lead.log', false, 'final_Lead.log']])
  const team = tree[0]
  assert.deepEqual(team.children.map((n) => n.name), ['renders'])
  assert.deepEqual(team.children[0].children.map((n) => n.path), ['team/renders/f1.png', 'team/renders/f2.png'])
  assert.equal(team.files, 2)
  assert.equal(team.size, 3)
  const all = outputTree(files, true)
  assert.deepEqual(all[0].children.map((n) => n.name), ['parts', 'renders'])
})

test('a long folder shows its files a hundred at a time', () => {
  const list = Array.from({ length: 336 }, (_, i) => i)
  assert.equal(ROWS_STEP, 100)
  assert.deepEqual([shownRows(list, ROWS_STEP).rows.length, shownRows(list, ROWS_STEP).more], [100, 236])
  assert.deepEqual([shownRows(list, 300).rows.length, shownRows(list, 300).more], [300, 36])
  assert.deepEqual([shownRows(list.slice(0, 5), ROWS_STEP).rows.length, shownRows(list.slice(0, 5), ROWS_STEP).more], [5, 0])
})

test('a zip of a computer or one of its folders names the computer first', () => {
  assert.equal(zipScope('Lead'), 'Lead')
  assert.equal(zipScope('Lead', 'team/renders'), 'Lead/team/renders')
})

test('the team page never fetches a file into memory: downloads are links', () => {
  for (const f of ['./components/team/source.ts', './components/team/FilesPanel.tsx', './components/team/AllFiles.tsx', './components/team/Results.tsx', './pages/TeamView.tsx']) {
    const src = readFileSync(new URL(f, import.meta.url), 'utf8')
    assert.doesNotMatch(src, /\.blob\(\)|createObjectURL/, f)
  }
})

test('thumbnails are the small server-made pictures, loaded lazily', () => {
  const src = readFileSync(new URL('./components/team/Results.tsx', import.meta.url), 'utf8')
  assert.match(src, /thumb_url/)
  assert.match(src, /loading="lazy"/)
  assert.doesNotMatch(src, /src=\{f\.url\}/)
})

// ---- ws-l: internet drops ----

test('a member whose agent waits for its internet shows Reconnecting, only while its computer runs', () => {
  const rec = { ...member('W1', 'busy'), agent: { state: 'reconnecting', detail: 'connection lost: api_error tls_untrusted_ca' } }
  assert.equal(memberState(rec), 'Reconnecting')
  assert.equal(agentProblem(rec), null) // not a failure
  assert.equal(memberState({ ...rec, status: 'done' }), 'Stopped')
  assert.equal(memberState({ ...member('W1', 'busy'), agent: { state: 'started', detail: null } }), 'Working')
  assert.ok(readFileSync(new URL('./components/team/ScreenCard.tsx', import.meta.url), 'utf8').includes("t('Reconnecting…')"))
})

test('the team page says Reconnecting… after two failed reads in a row, and stops saying it on the next good read', () => {
  assert.equal(offlineLine(0), null)
  assert.equal(offlineLine(1), null) // one miss is a blip
  assert.equal(offlineLine(2), 'Reconnecting…')
  assert.ok(TEAM_STRINGS.includes('Reconnecting…'))
  const view = readFileSync(new URL('./pages/TeamView.tsx', import.meta.url), 'utf8')
  assert.match(view, /offlineLine\(misses\)/)
  assert.match(view, /setMisses\(0\)/)
})

// The team page fills the window and has a bar of its own. It shows the app's pages there too (2026-12-25: on a
// stopped team's page nothing led to Programs, Connect or Account, only the logo to Home).
test('the team page\'s bar shows the same pages as the app bar, on a live and on a stopped team', () => {
  const view = readFileSync(new URL('./pages/TeamView.tsx', import.meta.url), 'utf8')
  const nav = readFileSync(new URL('./components/team/TeamNav.tsx', import.meta.url), 'utf8')
  // the same list as components/o1/AppNav.tsx: the core pages, then the edition's own, Programs only on this PC
  assert.match(nav, /navItems\(addon, openOnThisPc\(OPEN_EDITION, location\.origin\)\)/)
  assert.match(nav, /aria-label=\{t\('Main'\)\}/)
  const bar = view.slice(view.indexOf('<header className="team-bar">'), view.indexOf('</header>'))
  assert.match(bar, /<TeamNav \/>/)
  // in the bar itself, not inside a part that only a live team has
  const before = bar.slice(0, bar.indexOf('<TeamNav />'))
  assert.ok(!/stopped\s*&&|!stopped/.test(before), 'the pages show whether the team runs or not')
  assert.ok(before.includes('className="team-brand"'), 'after the logo')
})

// A window too narrow for the row of pages (the app's window can be made 640 wide) keeps them, in a menu.
test('in a narrow window the team page keeps its pages, in a menu', () => {
  const nav = readFileSync(new URL('./components/team/TeamNav.tsx', import.meta.url), 'utf8')
  const css = readFileSync(new URL('./o1.css', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
  assert.match(nav, /<details className="team-nav-menu">/)
  assert.match(nav, /<summary aria-label=\{t\('Main'\)\}>/)
  // both hold the one list
  assert.equal(nav.split('{links}').length - 1, 2)
  // hidden by itself, and shown exactly where the row is hidden
  assert.match(css, /\n\.team-nav-menu \{ display: none;/)
  assert.match(css, /@media \(max-width: 1720px\) \{\n  \.team-nav \{ display: none; \}\n  \.team-nav-menu \{ display: block; \}\n\}/)
})

// A computer that stopped suddenly (the PC or Docker was closed) saved nothing when it went. Seen on a Linux PC: the
// page said "Its files are saved below and in Files", every result said "Not saved" and the zip answered a raw line.
const lostMember = (label: string, state: string | null, ts: string | null = null, count = 0): TeamMember => ({
  ...member(label, 'quiet', 'failed'), files: { count, bytes: count * 10 }, lost: state === null ? null : { state, ts },
})

test('a stopped team says its files are saved only when they are', () => {
  const when = (iso: string) => `<${iso}>`
  assert.deepEqual(stoppedLines([member('Lead', 'quiet', 'done'), lostMember('W1', null)], when), [{ key: ALL_SAVED }])
  // saved from its kept folder: saved like any other
  assert.deepEqual(stoppedLines([lostMember('Lead', 'kept', null, 3)], when), [{ key: ALL_SAVED }])
  assert.deepEqual(stoppedLines([lostMember('Lead', 'none'), lostMember('W1', 'none'), lostMember('W2', 'kept')], when), [
    { key: LOST_NOT_SAVED, vars: { names: 'Lead, W1' } },
  ])
  // the copy: which one and from when (the oldest, when several computers have one)
  const lines = stoppedLines(
    [lostMember('Lead', 'copy', '2026-12-31T10:05:00+00:00', 2), lostMember('W1', 'copy', '2026-12-31T09:40:00+00:00', 1), lostMember('W2', 'none')],
    when,
  )
  assert.deepEqual(lines, [
    { key: LOST_NOT_SAVED, vars: { names: 'W2' } },
    { key: LOST_FROM_COPY, vars: { names: 'Lead, W1', time: '<2026-12-31T09:40:00+00:00>' } },
  ])
  assert.equal(stoppedLines([lostMember('Lead', 'copy', null, 2)], when)[0].vars?.time, '?')
  for (const line of lines) assert.doesNotMatch(line.key, /are saved below/)
  assert.match(LOST_FROM_COPY, /Save files now/)
})

test('the computers whose own last files are not what is saved, and whether there is anything to download', () => {
  const members = [lostMember('Lead', 'copy', null, 2), lostMember('W1', 'none'), lostMember('W2', 'kept', null, 1), lostMember('W3', 'saving')]
  assert.deepEqual(lostLabels(members), ['Lead', 'W1'])
  assert.deepEqual(lostLabels([member('Lead')]), [])
  assert.equal(anySaved(members), true)
  assert.equal(anySaved([lostMember('Lead', 'none'), member('W1')]), false)
})

test('the page uses these lines, shows Download everything only with something saved, and has the words in every language', () => {
  const page = readFileSync(new URL('./pages/TeamView.tsx', import.meta.url), 'utf-8')
  assert.match(page, /stoppedLines\(members\)\.map/)
  assert.doesNotMatch(page, /t\('Every computer has stopped\. Its files are saved below and in Files\.'\)/)
  // Open folder (on the person's own PC) is around the same button, under the same rule
  assert.match(page, /saving\.length === 0 && anySaved\(members\) && \(\s*<FolderButton [^>]*scope="all"[^>]*>\s*<DownloadButton/)
  assert.match(page, /m\.lost\?\.state === 'none' \? \(\s*<span className="team-file-note is-bad">\{t\('Not saved'\)\}/)
  assert.match(page, /<StartAgain [^>]*lost=\{lostLabels\(members\)\.length > 0\}/)
  for (const key of [ALL_SAVED, LOST_NOT_SAVED, LOST_FROM_COPY]) {
    assert.ok((TEAM_STRINGS as readonly string[]).includes(key), key)
    for (const lang of ['ar-PS', 'ar-SD', 'so', 'tr', 'ur']) {
      const dict = JSON.parse(readFileSync(new URL(`./locales/${lang}.json`, import.meta.url), 'utf-8')) as Record<string, string>
      assert.ok(dict[key]?.trim(), `${lang}: ${key}`)
      for (const v of key.match(/\{\w+\}/g) ?? []) assert.ok(dict[key].includes(v), `${lang}: ${key} keeps ${v}`)
    }
  }
})
