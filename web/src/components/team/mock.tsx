// Dev only (TeamView loads it for ?mock=1, ?mock=lead or ?mock=stopped when import.meta.env.DEV): a fixture team in the
// shape of the WS-A feed contract, so the page can be built and looked at with no API or computers.
import type { CSSProperties } from 'react'
import type { MemberOutputs, TeamFeed, TeamFiles, TeamMember, TeamMessage, TeamProposal, TeamResults } from '../../team'
import type { ScreenProps, TeamSource } from './source'

const T0 = Date.parse('2026-12-19T10:00:00Z')
const at = (min: number) => new Date(T0 + min * 60_000).toISOString()

const MODELS = [
  { id: 'claude-opus-5-5', name: 'Opus 5.5', harness: 'claude' },
  { id: 'claude-sonnet-5-5', name: 'Sonnet 5.5', harness: 'claude' },
  { id: 'claude-haiku-5-5', name: 'Haiku 5.5', harness: 'claude' },
]

const TASKS = {
  W1: 'Find every state grant for small food businesses in Ohio, Indiana and Michigan.\nFor each: name, amount, deadline, link. Save grants.csv in /home/agent/team/data.',
  W2: 'Read the rules of each grant W1 finds and mark which ones a two-person bakery can apply for.\nWrite eligibility.md.',
  W3: 'Draft a one-page summary for the owner from grants.csv and eligibility.md once both exist.',
}

const member = (label: string, over: Partial<TeamMember> = {}): TeamMember => ({
  label,
  role: label === 'Lead' ? 'lead' : 'worker',
  run_id: `00000000-0000-4000-8000-00000000000${label === 'Lead' ? 0 : label[1]}`,
  status: 'running',
  activity: 'quiet',
  model: label === 'Lead' ? 'claude-opus-5-5' : null,
  task: label === 'Lead' ? null : TASKS[label as keyof typeof TASKS],
  agent: { state: 'started', detail: null },
  ...over,
})

const msg = (id: string, min: number, from: string, to: string, text: string, extra: Partial<TeamMessage> = {}): TeamMessage => ({
  id,
  ts: at(min),
  from,
  to,
  text,
  files: [],
  ...extra,
})

function proposal(status: string): TeamProposal {
  return {
    id: 'p-1',
    status,
    note: 'Sonnet for the searching and reading, Haiku for the short summary. Tell me in the chat to change anything.',
    created_at: at(2),
    workers: [
      { label: 'W1', task: TASKS.W1, model: 'claude-sonnet-5-5', model_name: 'Sonnet 5.5' },
      { label: 'W2', task: TASKS.W2, model: 'claude-sonnet-5-5', model_name: 'Sonnet 5.5' },
      { label: 'W3', task: TASKS.W3, model: 'claude-haiku-5-5', model_name: 'Haiku 5.5' },
    ],
  }
}

const LEAD_MESSAGES: TeamMessage[] = [
  msg('m1', 0, 'owner', '#team', 'Find grants a small bakery in the Midwest can apply for before March.'),
  msg('m2', 1, 'Lead', '#team', 'I read the task. I will split it into searching, checking the rules and a short summary.'),
  msg('m3', 2, 'system', '#team', 'Lead proposes 3 workers'),
]

function fullFeed(): TeamFeed {
  return {
    id: 'mock',
    name: 'Midwest bakery grants',
    created_at: at(0),
    stopped_at: null,
    models: MODELS,
    proposal: proposal('accepted'),
    seats: { used: 4, max: 13 },
    add: { most: 3, why: { code: 'pc', max: 7 }, asked: 0 },
    watch_url: 'http://localhost:5191/teams/mock',
    members: [
      member('Lead', { activity: 'busy' }),
      member('W1', { activity: 'busy', model: 'claude-sonnet-5-5' }),
      member('W2', { activity: 'waiting', model: 'claude-sonnet-5-5' }),
      member('W3', { model: 'claude-haiku-5-5', agent: { state: 'failed', detail: 'claude is not on PATH on this computer' } }),
    ],
    pins: [
      { id: 1, text: `W1 (Sonnet 5.5): ${TASKS.W1}`, ts: at(3) },
      { id: 2, text: `W2 (Sonnet 5.5): ${TASKS.W2}`, ts: at(3) },
      { id: 3, text: `W3 (Haiku 5.5): ${TASKS.W3}`, ts: at(3) },
    ],
    messages: [
      ...LEAD_MESSAGES,
      msg('m4', 3, 'owner', 'Lead', 'The owner pressed Start workers: W1, W2, W3 are starting.', { system: true }),
      msg('m5', 4, 'system', '#team', "W3's agent could not start: claude is not on PATH on this computer"),
      msg('m6', 6, 'W1', '#team', 'Found 14 grants so far. Ohio has the most. Saving them to data/grants.csv.'),
      msg('m7', 7, 'owner', 'W1', 'Skip anything with a deadline before February.'),
      msg('m8', 7, 'W1', 'owner', 'Done, I dropped 3 of them. 11 left.'),
      msg('m9', 9, 'W1', 'Lead', 'grants.csv is ready for W2.', { files: ['grants.csv'] }),
      msg('m10', 10, 'Lead', '#team', '@W2 grants.csv is in the shared folder. Please start on the rules.', { mentions: ['W2'] }),
      msg('m11', 11, 'W2', 'owner', 'Is the bakery registered as an LLC or a sole trader?', { question: true }),
    ],
  }
}

function leadFeed(): TeamFeed {
  return {
    ...fullFeed(),
    proposal: proposal('pending'),
    seats: { used: 1, max: 4 },
    members: [member('Lead', { activity: 'waiting' })],
    pins: [],
    messages: LEAD_MESSAGES,
  }
}

// ?mock=tree: a tree team of 9 computers (the Lead, sub-Leads L1 and L2, three workers each), as in the message cue
// mockup (C:/work/demo-team/mockup/messages).
const TREE_TASKS: Record<string, string> = {
  L1: 'Body team',
  'L1·W1': 'Front body',
  'L1·W2': 'Rear body',
  'L1·W3': 'Interior',
  L2: 'Wheels and details team',
  'L2·W1': 'Wheels and brakes',
  'L2·W2': 'Lights and spoiler',
  'L2·W3': 'Badges',
}

function treeFeed(): TeamFeed {
  const labels = ['Lead', 'L1', 'L1·W1', 'L1·W2', 'L1·W3', 'L2', 'L2·W1', 'L2·W2', 'L2·W3']
  return {
    ...fullFeed(),
    name: 'Vespero V12',
    proposal: null,
    proposals: [],
    pins: [],
    seats: { used: 9, max: 9 },
    members: labels.map((label, i) =>
      member(label, {
        role: label === 'Lead' ? 'lead' : /^L\d+$/.test(label) ? 'sublead' : 'worker',
        run_id: `00000000-0000-4000-8000-0000000000${String(i).padStart(2, '0')}`,
        activity: i % 3 === 2 ? 'quiet' : 'busy',
        model: i % 2 ? 'claude-sonnet-5-5' : 'claude-opus-5-5',
        task: label === 'Lead' ? null : TREE_TASKS[label],
        group: label === 'Lead' ? null : label.slice(0, 2),
      }),
    ),
    messages: [
      msg('t1', 0, 'system', '#team', 'Lead proposed 2 sub-Leads with 3 workers each. You pressed Start.', { system: true }),
      msg('t2', 1, 'Lead', '#team', 'Plan: L1 the body, L2 the wheels and details. Each team lead runs its own workers.'),
      msg('t3', 2, 'L1', '#L1', 'Body team started. Rear shell v3 is in /team/L1/parts.'),
      msg('t4', 3, 'L2', '#L2', 'Wheels team started. First wheel preview in /team/L2/renders.'),
    ],
  }
}

function stoppedFeed(): TeamFeed {
  const f = fullFeed()
  return {
    ...f,
    stopped_at: at(40),
    members: f.members.map((m) => ({
      ...m,
      status: 'done',
      activity: 'quiet',
      saving: false,
      recording: m.label === 'W3' ? null : { bytes: 48_000_000 },
      files: { count: OUTPUTS[m.label]?.filter((f) => !f.hidden).length ?? 0, bytes: (OUTPUTS[m.label] ?? []).reduce((s, f) => s + (f.hidden ? 0 : f.size), 0) },
    })),
  }
}

const OUTPUTS: Record<string, MemberOutputs['files']> = {
  Lead: [
    { path: 'summary.pdf', size: 81234, hidden: false },
    { path: 'team/data/grants.csv', size: 5120, hidden: false },
    { path: 'team/final/summary.pdf', size: 81234, hidden: false },
    { path: 'team/.~lock.plan.md#', size: 90, hidden: true },
  ],
  W1: [{ path: 'grants.csv', size: 5120, hidden: false }],
}

const RESULTS: TeamResults = {
  source: 'saved',
  saving: false,
  delivered: true,
  zip_url: '#',
  files: [
    { label: 'Lead', path: '/home/agent/team/final/summary.pdf', name: 'summary.pdf', note: 'One page for the owner: the grants a bakery can apply for', size: 81234, image: false, missing: false, url: '#', thumb_url: null },
    { label: 'Lead', path: '/home/agent/team/data/grants.csv', name: 'grants.csv', note: 'Every grant found, with amount and deadline', size: 5120, image: false, missing: false, url: '#', thumb_url: null },
  ],
}

const FILES: TeamFiles = {
  source: 'live',
  shared: [
    { path: '/home/agent/team/data', size: 0, mtime: at(5), dir: true },
    { path: '/home/agent/team/data/grants.csv', size: 5120, mtime: at(9), dir: false },
    { path: '/home/agent/team/data/sources.txt', size: 1830, mtime: at(8), dir: false },
    { path: '/home/agent/team/notes/eligibility.md', size: 2310, mtime: at(12), dir: false },
    { path: '/home/agent/team/notes/raw/ohio-rules.pdf', size: 31_457_280, mtime: at(11), dir: false },
    { path: '/home/agent/team/plan.md', size: 940, mtime: at(2), dir: false },
  ],
  sent: [
    { id: 'm9', from: 'W1', to: 'Lead', ts: at(9), files: [{ name: 'grants.csv', label: 'Lead', path: '/home/agent/files/from-W1/grants.csv' }] },
    { id: 's2', from: 'Lead', to: 'W2', ts: at(10), files: [{ name: 'plan.md', label: 'W2', path: '/home/agent/files/from-Lead/plan.md' }] },
  ],
}

export function mockSource(kind: string): TeamSource {
  const full = fullFeed()
  // ?mock=two and ?mock=three: a small team, for its Overview
  const few = (n: number): TeamFeed => ({ ...full, seats: { used: n, max: 4 }, members: full.members.slice(0, n) })
  let feed = kind === 'two' ? few(2) : kind === 'three' ? few(3) : kind === 'lead' ? leadFeed() : kind === 'stopped' ? stoppedFeed() : kind === 'tree' ? treeFeed() : fullFeed()
  feed = { ...feed, login_window: true } // the private login window is on, as on every server that does not switch it off
  if (kind === 'idle') feed = { ...feed, idle: { minutes: 31, left: 29 } } // ?mock=idle: "Are you still there?"
  let n = 100
  let answers = 0
  // Dev only: window.__teamMock.post('L1', '#L1', 'text', ['a.blend']) adds a message, as an agent would; the page
  // sees it at its next poll.
  ;(window as unknown as { __teamMock?: unknown }).__teamMock = {
    post(from: string, to: string, text = 'A message', files: string[] = []) {
      n += 1
      feed = { ...feed, messages: [...feed.messages, msg(`x${n}`, 30, from, to, text, { files })] }
    },
  }
  return {
    feed: async () => structuredClone(feed),
    files: async () => (feed.stopped_at ? { ...FILES, source: 'saved', shared: FILES.shared.map((s) => ({ ...s, path: s.path.replace('/home/agent/', '') })) } : FILES),
    results: async () => (feed.stopped_at ? RESULTS : { ...RESULTS, source: 'live', zip_url: null }),
    outputs: async (label) => ({ label, saving: false, files: OUTPUTS[label] ?? [] }),
    link: async () => '#',
    async send(target, text, _channel, voice) {
      n += 1
      feed = { ...feed, messages: [...feed.messages, msg(`o${n}`, 20, 'owner', target ? target.label : '#team', text)] }
      // Said in voice mode: the Lead (or that computer) answers, so listening, reading and talking over it can be tried.
      if (!voice) return
      const label = target?.label ?? 'Lead'
      const replies = [
        `I heard: ${text.replace(/[.!?]+$/, '')}. I will plan the work first and share it with the team. Then W1 collects the facts, W2 checks them, and I put the result in one short document. Talk over me at any moment and I will be quiet and listen.`,
        `Understood: ${text.replace(/[.!?]+$/, '')}. I am changing the plan now and I will tell the others.`,
      ]
      const reply = replies[answers++ % 2]
      setTimeout(() => {
        n += 1
        feed = { ...feed, messages: [...feed.messages, msg(`r${n}`, 21, label, target ? 'owner' : '#team', reply)] }
      }, 700)
    },
    async accept() {
      await new Promise((r) => setTimeout(r, 1200))
      const full = fullFeed()
      feed = { ...feed, proposal: proposal('accepted'), seats: full.seats, members: full.members, pins: full.pins, messages: full.messages.slice(0, 5) }
    },
    async stop() {
      feed = stoppedFeed()
    },
    async stillHere() {
      feed = { ...feed, idle: null }
    },
    async setAway(away) {
      n += 1
      const line = away
        ? 'You are stepping away. The Lead asks its questions now, and the team carries on even when you do not answer.'
        : 'You are back. The Lead tells you what it decided without you.'
      feed = { ...feed, away_at: away ? new Date().toISOString() : null, messages: [...feed.messages, msg(`a${n}`, 20, 'system', '#team', line)] }
      setTimeout(() => {
        n += 1
        const text = away
          ? '1. Should the list include grants that need a co-signer? If you do not answer: yes, marked with a star.\n2. Which address goes on the forms? If you do not answer: I leave it empty.'
          : 'While you were away I kept the grants that need a co-signer, marked with a star. One question is open: the address for the forms.'
        feed = { ...feed, messages: [...feed.messages, msg(`q${n}`, 21, 'Lead', 'owner', text, { question: away })] }
      }, 700)
    },
    async setSubagents(on) {
      n += 1
      const line = on
        ? 'Subagents are on: each Claude Code agent that starts from now may start up to 2.'
        : 'Subagents are off for agents that start from now.'
      // The made-up team shows what a card looks like with them: two subagents on the first worker's computer.
      const first = feed.members.find((m) => m.role === 'worker')?.label
      const helpers = on ? [{ n: 1, text: 'check the price table' }, { n: 2, text: 'convert the 40 PDFs' }] : []
      feed = {
        ...feed,
        subagents: on,
        members: feed.members.map((m) => (m.label === first ? { ...m, helpers } : m)),
        messages: [...feed.messages, msg(`s${n}`, 20, 'system', '#team', line)],
      }
    },
    async addComputers(count) {
      n += 1
      const what = count === 1 ? '1 more computer. The Lead gives it a task, and it starts by itself.' : `${count} more computers. The Lead gives each a task, and they start by themselves.`
      feed = { ...feed, add: { ...feed.add!, asked: count }, messages: [...feed.messages, msg(`add${n}`, 20, 'system', '#team', `You added ${what}`)] }
      setTimeout(() => {
        const own = feed.members.filter((m) => /^W\d+$/.test(m.label)).length
        const more = Array.from({ length: count }, (_, i) => member(`W${own + 1 + i}`, { activity: 'busy', model: 'claude-sonnet-5-5' }))
        const members = [...feed.members, ...more]
        feed = { ...feed, members, add: { ...feed.add!, most: Math.max(0, feed.add!.most - count), asked: 0 }, seats: { used: members.length, max: 13 } }
      }, 2500)
    },
    async saveSetup(body) {
      const { models, ...layout } = body.layout
      feed = { ...feed, layout, setup: { auto_start: body.auto_start, models: models ?? null } }
      return { started: [] }
    },
    async addFiles() {
      await new Promise((r) => setTimeout(r, 400))
    },
    async saveNow() {
      const live = feed.members.filter((m) => m.status === 'running')
      feed = { ...feed, members: feed.members.map((m) => (m.status === 'running' ? { ...m, copy: { state: 'saving', ts: at(21) } } : m)) }
      setTimeout(() => {
        feed = {
          ...feed,
          members: feed.members.map((m) => (m.copy?.state === 'saving' ? { ...m, copy: { state: 'saved', ts: at(22), files: 3 }, files: { count: 3, bytes: 4096 } } : m)),
        }
      }, 1500)
      return { saving: live.map((m) => m.label), failed: {} }
    },
    async setJob(label, job) {
      feed = { ...feed, members: feed.members.map((m) => (m.label === label ? { ...m, job } : m)) }
    },
    async pausePassword(m) {
      const set = (over: Partial<TeamMember>) => {
        feed = { ...feed, members: feed.members.map((x) => (x.label === m.label ? { ...x, ...over } : x)) }
      }
      set({ status: 'user_control', password: 'pausing' })
      setTimeout(() => set({ password: 'ready' }), 2500)
    },
    async passwordEntered(m) {
      feed = { ...feed, members: feed.members.map((x) => (x.label === m.label ? { ...x, status: 'running', password: null } : x)) }
    },
    async login(m, press, url) {
      const site = press === 'open' ? new URL(url!.includes('://') ? url! : `https://${url}`).hostname : (m.login?.site ?? '')
      await new Promise((done) => setTimeout(done, 1500))
      const login = press === 'cancel' ? null : { state: press === 'open' ? 'ready' : 'shared', site }
      feed = { ...feed, members: feed.members.map((x) => (x.label === m.label ? { ...x, login } : x)) }
    },
    Screen: MockScreen,
  }
}

// A drawn desktop: a wallpaper, the top panel and one app window, different per computer.
const APPS = ['calc', 'browser', 'writer', 'term'] as const

function MockScreen({ runId, active, path }: ScreenProps) {
  const app = path === 'login/live' ? 'browser' : APPS[Number(runId.slice(-1)) % APPS.length]
  const wrap: CSSProperties = {
    position: 'absolute',
    inset: 0,
    background: active ? 'linear-gradient(135deg, #1d3b53, #0f2333 60%, #263a2f)' : '#11161d',
    fontFamily: 'system-ui, sans-serif',
    fontSize: 11,
    color: '#222',
    overflow: 'hidden',
  }
  const bar: CSSProperties = { height: '4%', minHeight: 10, background: '#1b1e22', color: '#ccc', fontSize: 9, display: 'flex', alignItems: 'center', padding: '0 6px', gap: 10 }
  const win: CSSProperties = { position: 'absolute', left: '6%', top: '10%', width: '84%', height: '82%', background: '#fafafa', borderRadius: 6, boxShadow: '0 8px 30px rgba(0,0,0,.5)', overflow: 'hidden', display: 'flex', flexDirection: 'column' }
  const title: CSSProperties = { height: 18, background: '#e4e4e4', borderBottom: '1px solid #ccc', display: 'flex', alignItems: 'center', padding: '0 8px', fontSize: 10, color: '#444', flex: 'none' }
  const line = (w: string, h = 6, c = '#d8dde3'): CSSProperties => ({ width: w, height: h, background: c, borderRadius: 3, margin: '6px 0' })
  return (
    <div style={wrap}>
      <div style={bar}>
        <span>Activities</span>
        <span style={{ marginLeft: 'auto' }}>10:{runId.slice(-1)}4</span>
      </div>
      {active && (
        <div style={win}>
          <div style={title}>{{ calc: 'grants.csv - LibreOffice Calc', browser: 'Ohio Development Services - Firefox', writer: 'eligibility.md - Text Editor', term: 'Terminal' }[app]}</div>
          {app === 'calc' && (
            <div style={{ display: 'grid', gridTemplateColumns: '28px repeat(6, 1fr)', flex: 1 }}>
              {Array.from({ length: 7 * 22 }, (_, i) => (
                <div key={i} style={{ borderRight: '1px solid #e2e2e2', borderBottom: '1px solid #e2e2e2', background: i % 7 === 0 || i < 7 ? '#eef0f2' : '#fff', padding: '0 3px', fontSize: 8, color: '#555', overflow: 'hidden' }}>
                  {i < 7 ? ' ABCDEF'[i] : i % 7 === 0 ? i / 7 : i % 7 === 1 && i < 100 ? 'Grant' : ''}
                </div>
              ))}
            </div>
          )}
          {app === 'browser' && (
            <div style={{ padding: '4% 8%' }}>
              <div style={line('30%', 14, '#2a5d9f')} />
              <div style={line('90%')} />
              <div style={line('85%')} />
              <div style={line('60%')} />
              <div style={{ ...line('40%', 60, '#e7edf5'), margin: '14px 0' }} />
              <div style={line('92%')} />
              <div style={line('70%')} />
            </div>
          )}
          {app === 'writer' && (
            <div style={{ padding: '4% 10%' }}>
              <div style={line('45%', 10, '#333')} />
              {Array.from({ length: 12 }, (_, i) => (
                <div key={i} style={line(`${60 + ((i * 37) % 35)}%`)} />
              ))}
            </div>
          )}
          {app === 'term' && (
            <div style={{ flex: 1, background: '#171a1f', color: '#9fe39f', fontFamily: 'monospace', fontSize: 9, padding: 8, lineHeight: 1.6 }}>
              agent@desktop:~$ ls /home/agent/team
              <br />
              data notes plan.md
              <br />
              agent@desktop:~$ python3 summary.py
              <br />
              wrote /home/agent/output/summary.pdf
            </div>
          )}
        </div>
      )}
    </div>
  )
}
