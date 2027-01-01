import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  KEY_PROVIDERS,
  NO_ANSWER,
  STALE_MS,
  SUBSCRIPTIONS,
  agentChoices,
  agentsOf,
  askPc,
  FIRST_STEPS,
  showFirstSteps,
  keyPayload,
  placeChoices,
  placeOf,
  teamIntro,
  memberLabels,
  progressLine,
  serversOf,
  teamIdOf,
  teamPayload,
  BIG_TEAM,
  bigTeamError,
  bigTeamLine,
  limitsOf,
  type AgentState,
  type PcRequest,
} from './localAgents.ts'

// A fake server: the queue of answers GET /local/requests/{id} gives, in order (the last one repeats).
function fakeApi(answers: (Partial<PcRequest> | Error)[], post: { fail?: Error } = {}) {
  const calls: { method: string; path: string; body?: unknown }[] = []
  let i = 0
  const api = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    calls.push({ method, path, body })
    if (method === 'POST') {
      if (post.fail) throw post.fail
      return { id: 'r1' } as T
    }
    const a = answers[Math.min(i++, answers.length - 1)]
    if (a instanceof Error) throw a
    return { id: 'r1', kind: 'install_agent', status: 'queued', message: '', result: null, ...a } as T
  }
  return { api, calls }
}
const noSleep = async () => {}

test('askPc sends the request, follows it and returns the end', async () => {
  const { api, calls } = fakeApi([
    { status: 'queued' },
    { status: 'running', message: 'Installing Codex. This can take a few minutes.' },
    { status: 'done', message: 'ChatGPT is ready.', result: { tool: 'codex' } },
  ])
  const seen: string[] = []
  const end = await askPc(api, 'install_agent', { tool: 'codex' }, { sleep: noSleep, onUpdate: (r) => seen.push(`${r.status}:${r.message}`) })
  assert.deepEqual(calls[0], { method: 'POST', path: '/local/requests', body: { kind: 'install_agent', payload: { tool: 'codex' } } })
  assert.deepEqual(calls.slice(1).map((c) => `${c.method} ${c.path}`), Array(3).fill('GET /local/requests/r1'))
  assert.deepEqual(seen, ['queued:', 'running:Installing Codex. This can take a few minutes.', 'done:ChatGPT is ready.'])
  assert.deepEqual([end.status, end.message, end.result], ['done', 'ChatGPT is ready.', { tool: 'codex' }])
})

test('askPc returns a failure as it is, with the PC\'s own words', async () => {
  const { api } = fakeApi([{ status: 'failed', message: 'The sign-in to ChatGPT was not finished. Press Connect to try again.' }])
  const end = await askPc(api, 'install_agent', { tool: 'codex' }, { sleep: noSleep })
  assert.deepEqual([end.status, end.message], ['failed', 'The sign-in to ChatGPT was not finished. Press Connect to try again.'])
})

test('askPc rides out a few failed reads, and gives up after five in a row', async () => {
  const blip = new Error('network')
  const ok = fakeApi([blip, blip, { status: 'done', message: 'ok' }])
  assert.equal((await askPc(ok.api, 'agent_status', {}, { sleep: noSleep })).status, 'done')
  const bad = fakeApi([blip])
  await assert.rejects(askPc(bad.api, 'agent_status', {}, { sleep: noSleep }), /network/)
  assert.equal(bad.calls.filter((c) => c.method === 'GET').length, 5)
})

test('askPc stops asking when the page is left', async () => {
  const { api, calls } = fakeApi([{ status: 'running' }])
  const gone = { aborted: false }
  let polls = 0
  const end = await askPc(api, 'install_agent', {}, { signal: gone, sleep: async () => { if (++polls === 3) gone.aborted = true } })
  assert.equal(end.status, 'running')
  assert.equal(calls.filter((c) => c.method === 'GET').length, 3)
})

test('askPc never waits for ever: a request that shows no change for a long time ends as failed, with what to do', async () => {
  // the PC keeps saying the same thing (its window was closed and the server did not notice)
  const stuck = fakeApi([{ status: 'running', message: 'Installing Codex. This can take a few minutes.' }])
  let clock = 0
  const now = () => (clock += 60_000) // each look is a minute later
  const end = await askPc(stuck.api, 'install_agent', { tool: 'codex' }, { sleep: noSleep, now, staleMs: 5 * 60_000 })
  assert.equal(end.status, 'failed')
  assert.equal(end.message, NO_ANSWER)
  assert.equal(NO_ANSWER, 'This PC did not finish that. Check that ScrutifAI\'s window is open on this PC, then try again.')
  assert.ok(stuck.calls.filter((c) => c.method === 'GET').length <= 8)
  // a request that keeps moving is followed for as long as it takes
  const lines = Array.from({ length: 30 }, (_, i) => ({ status: 'running' as const, message: `Step ${i}` }))
  const moving = fakeApi([...lines, { status: 'done', message: 'Ready.' }])
  clock = 0
  assert.equal((await askPc(moving.api, 'install_agent', {}, { sleep: noSleep, now, staleMs: 5 * 60_000 })).status, 'done')
  // the limit when none is given: longer than the longest wait the PC itself allows (an install: 15 minutes)
  assert.ok(STALE_MS > 15 * 60_000)
})

test('askPc passes on a refusal to take the request', async () => {
  const { api } = fakeApi([], { fail: new Error('Not Found') })
  await assert.rejects(askPc(api, 'install_agent', {}, { sleep: noSleep }), /Not Found/)
})

test('progressLine: the PC\'s message, or what the wait means when there is none', () => {
  const r = (status: PcRequest['status'], message = ''): PcRequest => ({ id: 'r', kind: 'k', status, message, result: null })
  assert.equal(progressLine(r('running', 'Installing Codex.'), 0), 'Installing Codex.')
  assert.equal(progressLine(r('queued'), 500), 'Asking this PC…')
  assert.equal(progressLine(r('running'), 500), 'Working on this PC…')
  assert.equal(progressLine(r('queued'), 9000), 'Waiting for ScrutifAI\'s window on this PC. Keep that window open while you use ScrutifAI.')
  assert.equal(progressLine(r('failed'), 0), 'That did not work. Try again.')
  assert.equal(progressLine(r('done'), 0), 'Done.')
})

const AGENTS: AgentState[] = [
  { tool: 'claude', name: 'Claude', kind: 'subscription', installed: true, ready: true,
    models: [{ id: 'claude-opus-5-5', name: 'Opus 5.5' }, { id: 'claude-sonnet-5-5', name: 'Sonnet 5.5' }] },
  { tool: 'codex', name: 'ChatGPT', kind: 'subscription', installed: true, ready: false, models: [] },
  { tool: 'gemini', name: 'Gemini', kind: 'subscription', installed: true, ready: true, models: [{ id: 'gemini', name: 'Gemini (default model)' }] },
  { tool: 'opencode', name: 'API key or local model', kind: 'key', installed: true, ready: true,
    models: [{ id: 'ollama/llama3.2', name: 'llama3.2 (Ollama)' }] },
]

test('agentsOf reads the PC\'s answer and drops anything that is not an agent', () => {
  assert.deepEqual(agentsOf({ agents: AGENTS }), AGENTS)
  assert.deepEqual(agentsOf({ agents: [null, 5, { tool: 'x' }, AGENTS[1]] }), [AGENTS[1]])
  assert.deepEqual(agentsOf(null), [])
  assert.deepEqual(agentsOf({ agents: 'no' }), [])
})

test('agentChoices: one choice per model of every agent that is ready', () => {
  assert.deepEqual(agentChoices(AGENTS), [
    { value: 'claude|claude-opus-5-5', tool: 'claude', model: 'claude-opus-5-5', label: 'Claude: Opus 5.5' },
    { value: 'claude|claude-sonnet-5-5', tool: 'claude', model: 'claude-sonnet-5-5', label: 'Claude: Sonnet 5.5' },
    { value: 'gemini|gemini', tool: 'gemini', model: 'gemini', label: 'Gemini' },
    { value: 'opencode|ollama/llama3.2', tool: 'opencode', model: 'ollama/llama3.2', label: 'llama3.2 (Ollama)' },
  ])
  assert.deepEqual(agentChoices([AGENTS[1]]), [])
})

test('memberLabels: the Lead, then a worker per number chosen, at most three', () => {
  assert.deepEqual(memberLabels(0), ['Lead'])
  assert.deepEqual(memberLabels(2), ['Lead', 'W1', 'W2'])
  assert.deepEqual(memberLabels(9), ['Lead', 'W1', 'W2', 'W3'])
  assert.deepEqual(memberLabels(-1), ['Lead'])
})

test('teamPayload: the task and each member\'s agent; a member with no choice gets the first one', () => {
  const choices = agentChoices(AGENTS)
  assert.deepEqual(teamPayload('  Compare three laptops ', ['gemini|gemini', 'opencode|ollama/llama3.2', ''], choices, 'local'), {
    task: 'Compare three laptops',
    place: 'local',
    members: [
      { label: 'Lead', tool: 'gemini', model: 'gemini' },
      { label: 'W1', tool: 'opencode', model: 'ollama/llama3.2' },
      { label: 'W2', tool: 'claude', model: 'claude-opus-5-5' },
    ],
  })
  assert.equal(teamPayload('T', ['claude|claude-opus-5-5'], choices, 'cloud').place, 'cloud')
  assert.equal(teamPayload('', ['claude|claude-opus-5-5'], choices, 'local'), null)
  assert.equal(teamPayload('T', [''], [], 'local'), null)
  // the Subagents switch: sent only when it is on, to this PC and to the servers alike
  assert.equal(teamPayload('T', ['claude|claude-opus-5-5'], choices, 'local', undefined, true)!.subagents, true)
  assert.equal(teamPayload('T', ['claude|claude-opus-5-5'], choices, 'cloud', undefined, true)!.subagents, true)
  assert.equal('subagents' in teamPayload('T', ['claude|claude-opus-5-5'], choices, 'local', undefined, false)!, false)
  assert.equal('subagents' in teamPayload('T', ['claude|claude-opus-5-5'], choices, 'local')!, false)
  // the files added before the start are named only when there are some, and only for a team on this PC
  const files = ['teams/ab12cd34/brief.pdf', 'teams/ab12cd34/data/sales.csv']
  assert.deepEqual(teamPayload('T', ['claude|claude-opus-5-5'], choices, 'local', undefined, false, files)!.files, files)
  assert.equal('files' in teamPayload('T', ['claude|claude-opus-5-5'], choices, 'cloud', undefined, false, files)!, false)
  assert.equal('files' in teamPayload('T', ['claude|claude-opus-5-5'], choices, 'local', undefined, false, [])!, false)
  assert.equal('files' in teamPayload('T', ['claude|claude-opus-5-5'], choices, 'local')!, false)
})

test('the experimental bigger team: its shape goes with the request, for this PC only', () => {
  const choices = agentChoices(AGENTS)
  const shape = { sub_leads: 2, workers_each: 1, lead_workers: 0, group_leads: 2, group_workers: 3 }
  assert.deepEqual(teamPayload('T', ['claude|claude-opus-5-5'], choices, 'local', shape), {
    task: 'T',
    place: 'local',
    members: [{ label: 'Lead', tool: 'claude', model: 'claude-opus-5-5' }],
    layout: shape,
  })
  // ScrutifAI's servers have no such team: the shape is never sent there
  assert.equal('layout' in teamPayload('T', ['claude|claude-opus-5-5'], choices, 'cloud', shape)!, false)
  assert.equal('layout' in teamPayload('T', ['claude|claude-opus-5-5'], choices, 'local')!, false)
  assert.deepEqual(BIG_TEAM, { sub_leads: 1, workers_each: 0, lead_workers: 0, group_leads: 2, group_workers: 2 })
})

test('the experimental bigger team: the form says what the shape needs and what this PC can run', () => {
  const en = (m: { key: string; vars?: Record<string, number> } | null) => m && Object.entries(m.vars ?? {}).reduce((s, [k, v]) => s.split(`{${k}}`).join(String(v)), m.key)
  assert.deepEqual(limitsOf({ pc: 6, plain: 6, deep: 6 }), { pc: 6, plain: 6, deep: 6 })
  assert.deepEqual(limitsOf({ pc: null, plain: 16, deep: 52 }), { pc: null, plain: 16, deep: 52 })
  assert.equal(limitsOf({ detail: 'Not Found' }), null)
  assert.equal(limitsOf(null), null)
  assert.equal(limitsOf({ pc: '6', plain: 6, deep: 6 }), null)
  const six = { pc: 6, plain: 6, deep: 6 }
  assert.equal(en(bigTeamLine(BIG_TEAM, six)), 'This team needs 8 computers. This PC can run 6 at once.')
  assert.equal(en(bigTeamError(BIG_TEAM, six)), 'Choose a smaller team.')
  assert.equal(en(bigTeamError({ ...BIG_TEAM, group_workers: 1 }, six)), null) // 1 + 1 + 2 x 2 = 6
  assert.equal(en(bigTeamLine(BIG_TEAM, { pc: null, plain: 16, deep: 52 })), 'This team needs 8 computers. This PC can run 52 at once.')
  assert.equal(en(bigTeamError({ ...BIG_TEAM, sub_leads: 0 }, six)), 'Group Leads need at least 1 sub-Lead.')
  assert.equal(en(bigTeamError({ ...BIG_TEAM, group_leads: 0 }, six)), 'Workers per group Lead needs at least 1 group Lead.')
})

test('the Start a team box has the experimental bigger team: off at first, this PC only, never started when too big', () => {
  const box = read('./components/o1/StartTeam.tsx')
  assert.match(box, /useState\(false\) \/\/ the experimental bigger team: off until the user turns it on/)
  assert.match(box, /api<unknown>\('GET', '\/local\/team-limits'\)/)
  assert.match(box, /limits && here && \(/) // no limits (an older server, or not this PC): the choice is not shown
  assert.match(box, /t\('Bigger team \(experimental\)'\)/)
  assert.match(box, /t\('Every member is an AI agent that uses your own AI subscription\. A team of this size is not tested yet\.'\)/)
  assert.match(box, /disabled=\{busy \|\| !task\.trim\(\) \|\| !!tooBig \|\| !!typed\.error\}/) // typed: its GitHub repositories (github.test.ts)
  assert.match(box, /teamPayload\(task, .*deep \? shape : undefined, subagents, files\)/) // files: startFiles.test.ts
})

test('teamIdOf: the new team\'s id from the PC\'s answer', () => {
  assert.equal(teamIdOf({ team_id: '0b8f9c1e-1111-4222-8333-444455556666', watch_url: 'http://x/teams/0b8f' }), '0b8f9c1e-1111-4222-8333-444455556666')
  assert.equal(teamIdOf({ team_id: '../x' }), null)
  assert.equal(teamIdOf(null), null)
})

test('keyPayload: what the PC needs for a key or a local model, and nothing empty', () => {
  assert.deepEqual(keyPayload({ provider: 'openai', apiKey: ' sk-1 ', model: ' gpt-x ', baseUrl: '' }),
    { tool: 'opencode', provider: 'openai', model: 'gpt-x', apiKey: 'sk-1' })
  assert.deepEqual(keyPayload({ provider: 'custom', apiKey: '', model: 'm', baseUrl: ' http://10.0.0.9:8000/v1 ' }),
    { tool: 'opencode', provider: 'custom', model: 'm', baseUrl: 'http://10.0.0.9:8000/v1' })
  assert.deepEqual(keyPayload({ provider: 'ollama', apiKey: '', model: 'llama3.2', baseUrl: '' }), { tool: 'opencode', provider: 'ollama', model: 'llama3.2' })
  // Amazon Bedrock: the region goes with it when one was typed, and is left out when the box is empty
  assert.deepEqual(keyPayload({ provider: 'bedrock', apiKey: ' ABSK-1 ', model: 'amazon.nova-pro-v1:0', baseUrl: '', region: ' eu-west-1 ' }),
    { tool: 'opencode', provider: 'bedrock', model: 'amazon.nova-pro-v1:0', apiKey: 'ABSK-1', region: 'eu-west-1' })
  assert.deepEqual(keyPayload({ provider: 'bedrock', apiKey: 'ABSK-1', model: 'amazon.nova-pro-v1:0', baseUrl: '', region: ' ' }),
    { tool: 'opencode', provider: 'bedrock', model: 'amazon.nova-pro-v1:0', apiKey: 'ABSK-1' })
  assert.deepEqual(keyPayload({ provider: 'scaleway', apiKey: 'scw-1', model: 'gpt-oss-120b', baseUrl: '' }),
    { tool: 'opencode', provider: 'scaleway', model: 'gpt-oss-120b', apiKey: 'scw-1' })
})

test('serversOf: the local model servers the PC found', () => {
  const servers = [{ id: 'ollama', name: 'Ollama', baseUrl: 'http://127.0.0.1:11434/v1', running: true, models: ['llama3.2'] }]
  assert.deepEqual(serversOf({ servers }), servers)
  assert.deepEqual(serversOf({ servers: [{ id: 'x' }, null] }), [])
  assert.deepEqual(serversOf(undefined), [])
})

test('the three kinds of agent the spec names (A1)', () => {
  assert.deepEqual(SUBSCRIPTIONS.map((s) => [s.tool, s.name, s.app]), [['claude', 'Claude', 'Claude Code'], ['codex', 'ChatGPT', 'Codex'], ['gemini', 'Gemini', 'Gemini CLI']])
  assert.deepEqual(KEY_PROVIDERS.map((p) => p.id), ['anthropic', 'openai', 'openrouter', 'scaleway', 'bedrock', 'custom'])
})

test('Scaleway and Amazon Bedrock are in the provider list, each with a line that says where its key comes from', () => {
  const byId = Object.fromEntries(KEY_PROVIDERS.map((p) => [p.id, p]))
  assert.equal(byId.scaleway.name, 'Scaleway')
  assert.equal(byId.bedrock.name, 'Amazon Bedrock (AWS)')
  assert.equal(byId.scaleway.hint, 'Make an API key in the Scaleway console, under IAM, and paste its secret key here.')
  assert.equal(byId.bedrock.hint, 'Make a long-term API key in the Amazon Bedrock console, under API keys, and paste it here.')
  // one sentence each, and translated like every other sentence of the box
  for (const p of [byId.scaleway, byId.bedrock]) {
    assert.equal(p.hint!.split('. ').length, 1, p.hint)
    assert.ok(STRINGS.includes(p.hint!), p.hint)
  }
  // only Amazon Bedrock has a region: us-east-1 unless the user types another
  assert.deepEqual(KEY_PROVIDERS.filter((p) => p.region).map((p) => [p.id, p.region]), [['bedrock', 'us-east-1']])
  assert.deepEqual(KEY_PROVIDERS.filter((p) => p.hint).map((p) => p.id), ['scaleway', 'bedrock'])
})

test('the API key form shows the chosen provider\'s line under the key, and a region box for Amazon Bedrock only', () => {
  const box = read('./components/o1/LocalAgents.tsx')
  const key = box.slice(box.indexOf("{kind === 'key' && ("), box.indexOf("{kind === 'local' && ("))
  assert.match(box, /const chosen = KEY_PROVIDERS\.find\(\(p\) => p\.id === provider\)/)
  // the line comes after the key box, through t()
  assert.ok(key.indexOf('type="password"') > 0 && key.indexOf('{chosen?.hint && ') > key.indexOf('type="password"'))
  assert.match(key, /\{chosen\?\.hint && <p className="pr-muted">\{t\(chosen\.hint\)\}<\/p>\}/)
  // the region box: only for a provider with a region, empty to start with, its default shown and said
  assert.match(key, /\{chosen\?\.region && \(\s*<label>\s*\{t\('AWS region'\)\}\s*<input value=\{region\}[^\n]*placeholder=\{chosen\.region\}/)
  assert.match(key, /t\('Leave the region empty for \{region\}, or for the one you saved before\.', \{ region: chosen\.region \}\)/)
  assert.match(box, /useState\(''\) \/\/ the AWS region typed/)
  // the region is sent only for a provider that has one
  assert.match(box, /region: chosen\?\.region \? region : ''/)
})

// The pages: open edition only, and the key is typed into a password box that is emptied after sending.
const read = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf-8')

test('the Connect page shows the three choices and Home shows Start a team, only without an add-on', () => {
  const connect = read('./pages/Connect.tsx')
  const home = read('./pages/Home.tsx')
  assert.match(connect, /OPEN_EDITION && signedIn && <LocalAgents/)
  assert.match(home, /OPEN_EDITION && <StartTeam/)
  assert.match(read('./addon/open.ts'), /OPEN_EDITION = !addon\.Gate/)
})

test('the agents box offers a subscription, an API key and a local model, and never keeps the key', () => {
  const box = read('./components/o1/LocalAgents.tsx')
  for (const s of ['A subscription', 'An API key', 'A model on this PC']) assert.ok(box.includes(`'${s}'`), s)
  assert.match(box, /type="password"/)
  // "off" is ignored by browsers for a password box: "new-password" keeps a saved password out of it
  assert.match(box, /type="password"[^\n]*autoComplete="new-password"/)
  assert.match(box, /setApiKey\(''\)/) // emptied once it is sent
  assert.ok(!/localStorage|sessionStorage/.test(box))
  assert.match(box, /askPc\(api, 'install_agent'/)
  assert.match(box, /askPc\(api, 'list_local_models'/)
  assert.match(box, /askPc\(api, 'agent_status'/)
})

test('where the key is saved, the page says who can read it (NF1)', () => {
  const box = read('./components/o1/LocalAgents.tsx')
  const key = box.slice(box.indexOf("{kind === 'key' && ("), box.indexOf("{kind === 'local' && ("))
  assert.ok(key.length > 0)
  assert.ok(key.includes("t('Agents that run on this PC can read files on this PC, a ChatGPT (Codex) agent included. So a saved API key is only as private as the team is trusted.')"))
})

test('Connect again asks the PC to sign in once more, not to accept the sign-in that is there', () => {
  const box = read('./components/o1/LocalAgents.tsx')
  assert.match(box, /connect\(s\.tool, Boolean\(a\?\.ready\)\)/)
  assert.match(box, /again \? \{ tool, again: true \} : \{ tool \}/)
})

test('placeChoices: This PC always, ScrutifAI\'s servers only once the More computers page has connected', () => {
  assert.deepEqual(placeChoices(false), ['local'])
  assert.deepEqual(placeChoices(true), ['local', 'cloud'])
  // a choice that is not offered is never sent
  const choices = [{ value: 'claude|m', label: 'Claude', tool: 'claude', model: 'm' }]
  assert.equal(teamPayload('T', ['claude|m'], choices, placeOf('cloud', false))?.place, 'local')
  assert.equal(teamPayload('T', ['claude|m'], choices, placeOf('cloud', true))?.place, 'cloud')
  assert.equal(placeOf('local', true), 'local')
})

test('the Start a team box says where the computers run: this PC, or ScrutifAI\'s servers when they are chosen', () => {
  assert.equal(teamIntro('local'), 'A Lead and its workers each get a computer on this PC. You watch them work.')
  assert.equal(teamIntro('cloud'), "A Lead and its workers each get a computer on ScrutifAI's servers, not on this PC. You watch them work.")
  // the servers chosen but not offered (the connected mark is gone): the team runs on this PC, and the box says so
  assert.equal(teamIntro(placeOf('cloud', false)), teamIntro('local'))
  const box = read('./components/o1/StartTeam.tsx')
  assert.match(box, /t\(teamIntro\(placeOf\(place, wasConnected\(\)\)\)\)/)
  assert.ok(!box.includes('each get a computer on this PC'), 'the sentence is not fixed in the box')
})

test('the Start a team box offers the servers only when this browser has connected to them', () => {
  const box = read('./components/o1/StartTeam.tsx')
  assert.match(box, /import \{ wasConnected \} from '..\/..\/cloudConnect.ts'/)
  assert.match(box, /placeChoices\(wasConnected\(\)\)/)
  assert.match(box, /placeOf\(place, wasConnected\(\)\)/)
  // no option is written by hand: the list decides
  assert.equal((box.match(/<option value="cloud">/g) ?? []).length, 0)
  assert.equal(read('./cloudConnect.ts').includes("const KEY = 'scrutifai_cloud_connected'"), true)
})

test('the Start a team box asks for the task, the number of workers, each member\'s agent and where to run', () => {
  const box = read('./components/o1/StartTeam.tsx')
  for (const s of ['Start a team', 'What should the team do?', 'Workers', 'This PC', 'ScrutifAI\\\'s servers', 'Start team']) assert.ok(box.includes(s), s)
  assert.match(box, /askPc\(api, 'start_team'/)
  assert.match(box, /go\(`\/teams\/\$\{/)
})

// Easy-start round, W1 and W3: the first run is two steps, and each page names the next one.
test('the agents box links to the next step once an agent is ready', () => {
  const box = read('./components/o1/LocalAgents.tsx')
  assert.match(box, /\{ready\.length > 0 && \(\s*<a className="pr-link-button" href="\/">\s*\{t\('Next: start a team'\)\}\s*<\/a>\s*\)\}/)
})

test('showFirstSteps: the open edition, once this PC has answered that no agent is ready', () => {
  assert.equal(showFirstSteps(true, 0), true)
  assert.equal(showFirstSteps(true, null), false) // not known yet: the page does not jump for a user who has an agent
  assert.equal(showFirstSteps(true, 2), false)
  assert.equal(showFirstSteps(false, 0), false) // hosted
  assert.deepEqual(FIRST_STEPS, { pick: '1. Pick your AI', say: '2. Say what you want done' })
})

test('Home starts with the two steps when no agent is ready: pick your AI, then the Start a team box as it is', () => {
  const home = read('./pages/Home.tsx')
  assert.match(home, /const first = showFirstSteps\(OPEN_EDITION, ready\)/)
  const stack = home.slice(home.indexOf('<div className="o1-stack">'), home.indexOf('<ConnectBox />'))
  const at = (s: string) => {
    const i = stack.indexOf(s)
    assert.ok(i > 0, s)
    return i
  }
  const order = [
    at('{first && ('),
    at('{t(FIRST_STEPS.pick)}'),
    at('<a className="o1-btn o1-btn-primary" href="/connect#agents">'),
    at('{first && <h2 className="o1-box-title o1-step">{t(FIRST_STEPS.say)}</h2>}'),
    at('{OPEN_EDITION && <StartTeam onAgents={onAgents} />}'),
  ]
  assert.deepEqual(order, [...order].sort((a, b) => a - b))
  // the Start a team box tells Home what this PC answered, and nothing when it has not answered
  const box = read('./components/o1/StartTeam.tsx')
  assert.match(box, /onAgents\?\.\(list\.length, answered\)/)
  assert.match(box, /if \(r\.status === 'done'\) known\(agentChoices\(agentsOf\(r\.result\)\), true\)/)
  assert.match(read('./pages/Connect.tsx'), /location\.hash === '#agents'/)
})

test('the dev server sends /local to the API', () => {
  assert.match(read('../vite.config.ts'), /'\/local': \{ target/)
})

// ---- every sentence of the two boxes is shown through t() and translated --------------------------------------------

const STRINGS = [
  "Asking this PC…",
  "That did not work. Try again.",
  "Run agents from this app",
  "Pick how your agents think. ScrutifAI sets it up on this PC. You install nothing yourself.",
  "Kinds of agent",
  "Use a plan you already pay for. You sign in with that company in a window on this PC.",
  "{app} is on this PC. Sign in to use it.",
  "Uses {app}",
  "Connecting…",
  "Your key is saved on this PC only, in a file only you can read. The app never shows it again.",
  "Agents that run on this PC can read files on this PC, a ChatGPT (Codex) agent included. So a saved API key is only as private as the team is trusted.",
  "Provider",
  "API key",
  "Model name",
  "As the provider writes it",
  "Make an API key in the Scaleway console, under IAM, and paste its secret key here.",
  "Make a long-term API key in the Amazon Bedrock console, under API keys, and paste it here.",
  "AWS region",
  "Leave the region empty for {region}, or for the one you saved before.",
  "Use a model that runs on this PC with Ollama or LM Studio. Nothing leaves your PC.",
  "Another address (optional)",
  "Looking…",
  "Look for models",
  "Not running on this PC.",
  "Running, with no models yet.",
  "Use this model",
  "Small models often cannot work a computer well. They connect, but the results may be poor.",
  "Ready to use",
  "No agent is ready yet. Pick one above.",
  "API keys and models on this PC",
  "Start a team",
  "A Lead and its workers each get a computer on this PC. You watch them work.",
  "A Lead and its workers each get a computer on ScrutifAI's servers, not on this PC. You watch them work.",
  "No agent is ready yet.",
  "Connect one first",
  "What should the team do?",
  "Workers",
  "None to start with. The Lead asks for them.",
  "The Lead uses",
  "{label} uses",
  "Where the computers run",
  "This PC",
  "ScrutifAI's servers",
  "Start team",
  "Bigger team (experimental)",
  "Sub-Leads",
  "Workers per sub-Lead",
  "Group Leads per sub-Lead",
  "Workers per group Lead",
  "Lead's own workers",
  "Every member is an AI agent that uses your own AI subscription. A team of this size is not tested yet.",
  "The Lead starts alone and builds the team up to this shape by itself.",
  "This team needs {n} computers. This PC can run {max} at once.",
  "Choose a smaller team.",
  "This PC did not finish that. Check that ScrutifAI's window is open on this PC, then try again.",
  "Done.",
  "Working on this PC…",
  "Waiting for ScrutifAI's window on this PC. Keep that window open while you use ScrutifAI.",
  "Next: start a team",
  "1. Pick your AI",
  "2. Say what you want done",
  "Another provider",
  "A subscription",
  "An API key",
  "A model on this PC",
  // shared with other pages
  "Ready",
  "Connect again",
  "Connect",
  "Address",
  "Saving…",
  "Save",
  "Model",
  "Loading...",
  "Starting…",
  "Uploading {name}…", // a file added before the start goes to Files (its own lines: startFiles.test.ts)
  "Subagents", // its help line is SUBAGENTS_HELP in teamHelpers.ts, which teamHelpersStrings.test.ts checks
]
const BOXES = ['./components/o1/LocalAgents.tsx', './components/o1/StartTeam.tsx'].map(read).join('\n')
const LOGIC = read('./localAgents.ts')
const unquote = (s: string) => s.replace(/\\'/g, "'")

test('every sentence in the list is in the two boxes or in localAgents.ts', () => {
  const inSource = (s: string) => [BOXES, LOGIC].some((src) => src.includes(`'${s.replace(/'/g, "\\'")}'`))
  assert.deepEqual(STRINGS.filter((s) => !inSource(s)), [])
})

test('every sentence the two boxes show through t() is in the list, so it is translated', () => {
  const shown = [...BOXES.matchAll(/\bt\(\s*'((?:[^'\\]|\\.)*)'/g)].map((m) => unquote(m[1]))
  assert.ok(shown.length > 40)
  assert.deepEqual(shown.filter((s) => !STRINGS.includes(s)), [])
  // the lines localAgents.ts makes (the wait under a button, the kinds, a provider's name) go through t() too
  assert.match(BOXES, /t\(progressLine\(/)
  assert.match(BOXES, /t\(k\.label\)/)
  assert.match(BOXES, /t\(p\.name\)/)
  for (const s of [NO_ANSWER, progressLine({ id: '', kind: '', status: 'done', message: '', result: null }, 0),
    progressLine({ id: '', kind: '', status: 'failed', message: '', result: null }, 0),
    progressLine({ id: '', kind: '', status: 'running', message: '', result: null }, 0),
    progressLine({ id: '', kind: '', status: 'queued', message: '', result: null }, 0),
    progressLine({ id: '', kind: '', status: 'queued', message: '', result: null }, 9000)]) assert.ok(STRINGS.includes(s), s)
})

for (const lang of ['ar-PS', 'ar-SD', 'so', 'tr', 'ur']) {
  test(`${lang} translates every sentence of the agents box and the Start a team box and keeps its placeholders`, () => {
    const dict = JSON.parse(read(`./locales/${lang}.json`)) as Record<string, string>
    assert.deepEqual(STRINGS.filter((k) => !dict[k]?.trim()), [])
    assert.deepEqual(STRINGS.filter((k) => (k.match(/\{\w+\}/g) ?? []).some((v) => !dict[k].includes(v))), [])
    // the names of programs and companies stay as they are
    for (const k of STRINGS) for (const name of ['ScrutifAI', 'Ollama', 'LM Studio', 'ChatGPT (Codex)', 'API', 'Scaleway', 'IAM', 'Amazon Bedrock', 'AWS']) {
      if (k.includes(name)) assert.ok(dict[k].includes(name), `${lang}: ${k}`)
    }
  })
}
