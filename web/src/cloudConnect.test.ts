import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  CLOUD_ENTRY,
  CLOUD_KIND,
  CLOUD_STRINGS,
  ENTERPRISE_MAIL,
  LINK_LEAD,
  NOT_PICKED_UP_MS,
  PLANS_URL,
  SERVERS_WEB,
  SERVER_WAIT_MS,
  STARTUP_MAIL,
  cloudLink,
  cloudText,
  signInParts,
  connectToCloud,
  pendingRequest,
  rememberConnected,
  rememberRequest,
  wasConnected,
  type CloudState,
} from './cloudConnect.ts'
import open from './addon/none.ts'
import { CORE_NAV, OPEN_NAV, isOpenPage, navItems } from './lib/coreNav.ts'

// The open edition's "More computers" page (pages/MoreComputers.tsx): the button sends the host helper request
// `cloud_login` (contract C3) and the page follows it. The API here is a stand-in: nothing leaves the test.

const read = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf-8')

class HttpError extends Error {
  status: number
  constructor(status: number) {
    super(`HTTP ${status}`)
    this.status = status
  }
}

type Answer = Record<string, unknown> | Error
// A mocked API: the POST answer, then one GET answer after another (the last one repeats).
function mock(post: Answer, gets: Answer[] = []) {
  const calls: { method: string; path: string; body?: unknown }[] = []
  let n = 0
  const api = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    calls.push({ method, path, body })
    const a = method === 'POST' ? post : gets[Math.min(n++, gets.length - 1)]
    if (a instanceof Error) throw a
    return a as T
  }
  return { api, calls }
}

// A clock that only moves when the page sleeps.
function clock() {
  let now = 0
  return { now: () => now, sleep: async (ms: number) => void (now += ms) }
}

async function run(post: Answer, gets: Answer[] = [], opts: Record<string, unknown> = {}) {
  const m = mock(post, gets)
  const c = clock()
  const states: CloudState[] = []
  const end = await connectToCloud({ api: m.api, sleep: c.sleep, now: c.now, onState: (s) => states.push(s), ...opts })
  return { end, states, calls: m.calls, now: c.now }
}

const req = (status: string, message: string | null = null) => ({ id: 'r1', kind: 'cloud_login', status, message, result: null })

test('the button sends POST /local/requests {kind: "cloud_login"} and then reads that request', async () => {
  const { calls } = await run({ id: 'r1' }, [req('done', 'Connected.')])
  assert.equal(CLOUD_KIND, 'cloud_login')
  assert.deepEqual(calls[0], { method: 'POST', path: '/local/requests', body: { kind: 'cloud_login', payload: {} } })
  assert.deepEqual(calls[1], { method: 'GET', path: '/local/requests/r1', body: undefined })
})

test('nothing is sent until the button is pressed', () => {
  const page = read('./pages/MoreComputers.tsx')
  assert.doesNotMatch(page, /useEffect\([^)]*api\(/s)
  assert.equal((page.match(/connectToCloud\(/g) ?? []).length, 1)
  assert.match(page, /onClick=\{connect\}/)
  // the one thing the page does on its own: it goes on reading a request this tab already sent (pendingRequest)
  assert.match(page, /const id = pendingRequest\(\)\s+if \(id\) void follow\(id\)/)
})

// Fix round 1, M6: leaving the page and coming back does not start a second sign-in.
test('coming back to the page goes on reading the same request: no second POST', async () => {
  const { end, calls, states } = await run({ id: 'never' }, [req('running', 'Check the code.'), req('done', 'Signed in.')], { resumeId: 'r7' })
  assert.deepEqual(calls.map((c) => `${c.method} ${c.path}`), ['GET /local/requests/r7', 'GET /local/requests/r7'])
  assert.deepEqual(states.map((s) => s.step), ['waiting', 'waiting', 'connected'])
  assert.deepEqual(end, { step: 'connected', message: 'Signed in.' })
})

test('the request id is kept while the sign-in runs and dropped when it ends, but not when the page is left', async () => {
  const ids: (string | null)[] = []
  const done = await run({ id: 'r1' }, [req('running'), req('done')], { onId: (id: string | null) => ids.push(id) })
  assert.equal(done.end.step, 'connected')
  assert.deepEqual(ids, ['r1', null])
  ids.length = 0
  await run({ id: 'r1' }, [req('running'), req('failed', 'no')], { onId: (id: string | null) => ids.push(id) })
  assert.deepEqual(ids, ['r1', null])
  ids.length = 0
  let reads = 0
  await run({ id: 'r1' }, [req('running')], { onId: (id: string | null) => ids.push(id), stopped: () => ++reads > 2 })
  assert.deepEqual(ids, ['r1'], 'left the page: the id stays for the next visit')
  ids.length = 0
  await run(new HttpError(404), [], { onId: (id: string | null) => ids.push(id) })
  assert.deepEqual(ids, [], 'nothing was made, nothing to keep')
})

test('the request id lives in this tab only (sessionStorage) and survives broken storage', () => {
  const store = new Map<string, string>()
  const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) }
  assert.equal(pendingRequest(storage), null)
  rememberRequest('r9', storage)
  assert.equal(pendingRequest(storage), 'r9')
  rememberRequest(null, storage)
  assert.equal(pendingRequest(storage), null)
  const broken = { getItem: () => { throw new Error('x') }, setItem: () => { throw new Error('x') }, removeItem: () => { throw new Error('x') } }
  assert.equal(pendingRequest(broken), null)
  rememberRequest('r9', broken)
  assert.match(read('./cloudConnect.ts'), /sessionStorage/)
})

// Fix round 1, M7: the right words for two rare ends.
test('a sign-in still running after 20 minutes ends with "took too long", not "nothing started"', async () => {
  const { end, now } = await run({ id: 'r1' }, [req('running', 'Sign in on the page that opened.')])
  assert.deepEqual(end, { step: 'failed', reason: 'too-long', message: '' })
  assert.equal(cloudText(end).detail, 'The sign-in took too long. Try again.')
  assert.ok(now() >= 20 * 60_000)
})

test('a request that is gone when read (404) says the sign-in was lost, not "update ScrutifAI"', async () => {
  const { end } = await run({ id: 'r1' }, [req('running'), new HttpError(404)])
  assert.deepEqual(end, { step: 'failed', reason: 'lost', message: '' })
  assert.equal(cloudText(end).detail, 'ScrutifAI on this PC lost track of the sign-in. Try again.')
  const resumed = await run({ id: 'x' }, [new HttpError(404)], { resumeId: 'old' })
  assert.equal(resumed.end.step, 'failed')
})

test('the states in order: sending, waiting, the sign-in running with the helper’s words, connected', async () => {
  const code = 'Sign in on the page that opened in your browser. Check that it shows the code ABCD-EFGH, then press Allow.'
  const { end, states } = await run({ id: 'r1' }, [req('queued'), req('running', code), req('running', code), req('done', 'Connected. Added to: Cursor.')])
  assert.deepEqual(states.map((s) => s.step), ['sending', 'waiting', 'waiting', 'waiting', 'connected'])
  assert.deepEqual(states[1], { step: 'waiting', picked: false, slow: false, message: '' })
  assert.deepEqual(states[2], { step: 'waiting', picked: true, slow: false, message: code })
  assert.deepEqual(end, { step: 'connected', message: 'Connected. Added to: Cursor.' })
  assert.equal(cloudText(states[1]).detail, 'Waiting for ScrutifAI on this PC to start the sign-in.')
  assert.equal(cloudText(states[2]).detail, code)
  assert.equal(cloudText(end).title, 'Connected')
})

test('the request fails on the PC (the servers are offline): the page says what the helper said', async () => {
  const why = "ScrutifAI's servers did not answer. They may be offline for now. Nothing was changed on this PC. Try again later."
  const { end } = await run({ id: 'r1' }, [req('running'), req('failed', why)])
  assert.deepEqual(end, { step: 'failed', reason: 'helper', message: why })
  assert.deepEqual(cloudText(end), { title: 'Not connected', detail: why })
})

test('a failed request with no message still says something', async () => {
  const { end } = await run({ id: 'r1' }, [req('failed')])
  assert.equal(cloudText(end).detail, 'The sign-in did not work. Try again.')
})

test('not signed in on this PC (401 or 403): says so', async () => {
  for (const status of [401, 403]) {
    const { end, calls } = await run(new HttpError(status))
    assert.deepEqual(end, { step: 'failed', reason: 'signed-out', message: '' })
    assert.match(cloudText(end).detail, /not signed in to ScrutifAI on this PC/)
    assert.equal(calls.length, 1)
  }
})

test('a ScrutifAI that has no host helper yet (404): says to update, does not poll', async () => {
  const { end, calls } = await run(new HttpError(404))
  assert.deepEqual(end, { step: 'failed', reason: 'unavailable', message: '' })
  assert.match(cloudText(end).detail, /Update ScrutifAI on this PC/)
  assert.equal(calls.length, 1)
})

test('ScrutifAI on this PC does not answer the button: says to check it is running', async () => {
  const { end } = await run(new TypeError('Failed to fetch'))
  assert.deepEqual(end, { step: 'failed', reason: 'unreachable', message: '' })
  assert.match(cloudText(end).detail, /did not answer/)
})

test('one missed read is forgiven, five in a row end the wait', async () => {
  const blip = await run({ id: 'r1' }, [req('running'), new TypeError('Failed to fetch'), req('done', 'ok')])
  assert.equal(blip.end.step, 'connected')
  const gone = await run({ id: 'r1' }, [req('running'), new TypeError('Failed to fetch')])
  assert.deepEqual(gone.end, { step: 'failed', reason: 'unreachable', message: '' })
  assert.equal(gone.calls.filter((c) => c.method === 'GET').length, 6)
})

test('the page stops waiting for a pickup before the server does, and the server\'s limit is one number read from the server', () => {
  // api/routes/local.py fails a request nobody claimed after QUEUE_TTL. The page must stop first: then the user reads
  // the page's own sentence, in their language, and not the server's English one.
  const server = /^QUEUE_TTL = timedelta\(seconds=(\d+)\)$/m.exec(read('../../api/routes/local.py').replace(/\r\n/g, '\n'))
  assert.ok(server, 'QUEUE_TTL is in api/routes/local.py')
  assert.equal(SERVER_WAIT_MS, Number(server[1]) * 1000)
  assert.ok(NOT_PICKED_UP_MS < SERVER_WAIT_MS, 'the page stops first')
  assert.ok(SERVER_WAIT_MS - NOT_PICKED_UP_MS >= 10_000, 'with room for a slow read')
  assert.ok(NOT_PICKED_UP_MS >= 60_000, 'and still gives the window on this PC time to pick it up')
  // the page's wait is written from the server's number, not as a number of its own
  assert.match(read('./cloudConnect.ts'), /export const NOT_PICKED_UP_MS = SERVER_WAIT_MS - /)
})

test('nobody picks the request up: after 20 s the page says to keep the window open, and it stops before the server\'s limit', async () => {
  const { end, states, now } = await run({ id: 'r1' }, [req('queued')])
  const waiting = states.filter((s) => s.step === 'waiting')
  assert.equal(waiting[0].slow, false)
  assert.ok(waiting.some((s) => s.slow))
  assert.match(cloudText(waiting.find((s) => s.slow)!).detail, /Keep the window that started ScrutifAI open/)
  assert.deepEqual(end, { step: 'failed', reason: 'not-picked-up', message: '' })
  assert.match(cloudText(end).detail, /Keep the window that started ScrutifAI open/)
  assert.ok(now() >= NOT_PICKED_UP_MS && now() < NOT_PICKED_UP_MS + 4000 && now() < SERVER_WAIT_MS)
})

test('a sign-in that is running is waited for well past 3 minutes (the code lasts 15)', async () => {
  const gets = [...Array.from({ length: 300 }, () => req('running', 'Sign in on the page that opened.')), req('done', 'Connected.')]
  const { end, now } = await run({ id: 'r1' }, gets)
  assert.equal(end.step, 'connected')
  assert.ok(now() > 180_000)
})

test('leaving the page stops the reads', async () => {
  let reads = 0
  const m = mock({ id: 'r1' }, [req('running')])
  const c = clock()
  const end = await connectToCloud({ api: m.api, sleep: c.sleep, now: c.now, onState: () => {}, stopped: () => ++reads > 3 })
  assert.equal(end.step, 'waiting')
  assert.ok(m.calls.length <= 5)
})

test('the request id is escaped in the address', async () => {
  const { calls } = await run({ id: 'a/b c' }, [req('done')])
  assert.equal(calls[1].path, '/local/requests/a%2Fb%20c')
})

test('Connected is remembered in this browser, so the page still says it after a reload', () => {
  const store = new Map<string, string>()
  const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) }
  assert.equal(wasConnected(storage), false)
  rememberConnected(storage)
  assert.equal(wasConnected(storage), true)
  const broken = { getItem: () => { throw new Error('no storage') }, setItem: () => { throw new Error('no storage') } }
  assert.equal(wasConnected(broken), false)
  rememberConnected(broken)
})

test('the plans link opens the plan page of the servers in a new tab, and nothing is paid for in this app', () => {
  assert.equal(PLANS_URL, 'https://app.scrutifai.com/plan')
  const page = read('./pages/MoreComputers.tsx')
  assert.match(page, /<a href=\{PLANS_URL\} target="_blank" rel="noopener noreferrer"/)
  // one link to the plans, shown as a filled button with the words See plans
  assert.equal(page.split('href={PLANS_URL}').length, 2)
  assert.match(page, /<a href=\{PLANS_URL\} target="_blank" rel="noopener noreferrer" className="o1-btn o1-btn-primary" data-track="See plans">\s*\{t\('See plans'\)\}\s*<\/a>/)
  for (const l of ['tr', 'ur', 'ar-PS', 'ar-SD', 'so']) {
    const words = JSON.parse(read(`./locales/${l}.json`)) as Record<string, string>
    assert.ok(words['See plans'], l)
  }
})

// Enterprise has its own block next to the plans: who it is for, and a link that writes to us.
const ENTERPRISE_STRINGS = ['Enterprise', 'For companies. We set ScrutifAI up for your systems, with the programs your staff use.', 'Talk to us']

test('Enterprise is its own block where the page speaks about plans, with a Talk to us link that writes to us', () => {
  assert.equal(ENTERPRISE_MAIL, 'mailto:support@scrutifai.com?subject=ScrutifAI%20Enterprise')
  const page = read('./pages/MoreComputers.tsx')
  const plans = page.slice(page.indexOf("<h2>{t('Plans')}</h2>"))
  assert.ok(plans.startsWith('<h2>'), 'the page has a Plans card')
  assert.ok(plans.includes('href={PLANS_URL}'))
  assert.match(plans, /<h3>\{t\('Enterprise'\)\}<\/h3>\s*<p>\{t\('For companies\. We set ScrutifAI up for your systems, with the programs your staff use\.'\)\}<\/p>/)
  assert.match(plans, /<a href=\{ENTERPRISE_MAIL\} className="o1-btn o1-btn-secondary" data-track="Enterprise talk to us">\s*\{t\('Talk to us'\)\}\s*<\/a>/)
  for (const s of ENTERPRISE_STRINGS) assert.ok(PAGE_STRINGS.includes(s), s)
})

// Startup is back with the plans, between the servers' plans and Enterprise. It is not on sale yet. So Coming soon
// stands right beside the price, as easy to see as the price, a line under it says the price and details can change,
// and the way in is an email to us.
const STARTUP_FOR = 'For small companies whose people share one plan.'
const STARTUP_PRICE = '£180 a month'
const STARTUP_NOTE = 'Price and details can change before it is on sale.'
const STARTUP_STRINGS = ['Startup', STARTUP_FOR, STARTUP_PRICE, 'Coming soon', STARTUP_NOTE, 'Talk to us']

test('Startup is its own block between the plans and Enterprise, with a Talk to us link that writes to us', () => {
  assert.equal(STARTUP_MAIL, 'mailto:support@scrutifai.com?subject=ScrutifAI%20Startup')
  const page = read('./pages/MoreComputers.tsx')
  const at = (s: string) => page.indexOf(s)
  assert.ok(at("<h2>{t('Plans')}</h2>") > 0)
  assert.ok(at("<h2>{t('Plans')}</h2>") < at('href={PLANS_URL}'))
  assert.ok(at('href={PLANS_URL}') < at("<h3>{t('Startup')}</h3>"), 'Startup comes after the plans of our servers')
  assert.ok(at("<h3>{t('Startup')}</h3>") < at("<h3>{t('Enterprise')}</h3>"), 'Startup comes before Enterprise')
  assert.match(page, /<h3>\{t\('Startup'\)\}<\/h3>\s*<p>\{t\('For small companies whose people share one plan\.'\)\}<\/p>/)
  assert.match(page, /<a href=\{STARTUP_MAIL\} className="o1-btn o1-btn-secondary" data-track="Startup talk to us">\s*\{t\('Talk to us'\)\}\s*<\/a>/)
  assert.equal(page.split('className="mc-plan"').length - 1, 3, 'three blocks in the Plans card')
  for (const s of STARTUP_STRINGS) assert.ok(PAGE_STRINGS.includes(s), s)
})

test('Coming soon stands right beside the Startup price, as easy to see as the price, and a line says both can change', () => {
  const page = read('./pages/MoreComputers.tsx')
  // one line holds the price and, straight after it, Coming soon. The line that says it can change comes next.
  assert.match(
    page,
    /<p className="mc-price">\s*\{t\('£180 a month'\)\} <span className="o1-chip-beta">\{t\('Coming soon'\)\}<\/span>\s*<\/p>\s*<p className="mc-note">\{t\('Price and details can change before it is on sale\.'\)\}<\/p>/,
  )
  assert.equal(page.split("t('Coming soon')").length - 1, 1, 'Coming soon is said once, at the price')
  // the label takes the size and weight of the price, on its coloured ground: it is not a faint corner label
  const css = read('./o1.css').replace(/\r\n/g, '\n')
  assert.match(css, /\.mc-price \{[^}]*font-size: 16px;[^}]*font-weight: 600;[^}]*\}/)
  assert.match(css, /\.mc-price \.o1-chip-beta \{[^}]*font-size: inherit;[^}]*font-weight: inherit;[^}]*\}/)
  assert.doesNotMatch(css, /\.mc-(price|note)[^{]*\{[^}]*(display: none|opacity|visibility)/)
})

test('the only price the page names is the Startup one: none for the plans or Enterprise, in any language', () => {
  const price = /[£$€₺]|\d|\b(GBP|USD|EUR|pounds?|dollars?)\b/i
  const mine = ['Plans', 'Plans for our servers', 'Pick a plan on our plan page. Nothing is paid for in this app.', 'Startup', STARTUP_FOR, 'Coming soon', STARTUP_NOTE, ...ENTERPRISE_STRINGS]
  for (const s of mine) assert.doesNotMatch(s, price, s)
  for (const l of ['tr', 'ur', 'ar-PS', 'ar-SD', 'so']) {
    const words = JSON.parse(read(`./locales/${l}.json`)) as Record<string, string>
    for (const s of mine) assert.doesNotMatch(words[s] ?? '', /[£$€₺]|[0-9٠-٩۰-۹]/, `${l}: ${s}`)
    // the Startup price is the same in every language
    assert.ok((words[STARTUP_PRICE] ?? '').includes('£180'), `${l}: the Startup price`)
    assert.equal(((words[STARTUP_PRICE] ?? '').match(/[0-9٠-٩۰-۹]+/g) ?? []).join(), '180', `${l}: one number`)
  }
  assert.deepEqual(read('./pages/MoreComputers.tsx').match(/[£$€₺]\s?\d+|\d+\s?[£$€₺]/g), ['£180'])
})

test('the page names the entry the agent uses: scrutifai-cloud', () => {
  assert.equal(CLOUD_ENTRY, 'scrutifai-cloud')
  assert.ok(CLOUD_STRINGS.includes('Ask your agent to use {entry}. It has the same tools as scrutifai, on our servers.'))
})

// The page's own words, which the brief fixes.
const PAGE_STRINGS = [
  'More computers',
  "Need more computers than this PC can run? Connect to ScrutifAI's servers.",
  'What changes',
  'The extra computers run on our servers, not on this PC.',
  'Computers on our servers need a paid plan. Computers on this PC stay free.',
  'Plans',
  'Plans for our servers',
  'Pick a plan on our plan page. Nothing is paid for in this app.',
  'See plans',
  'Startup',
  'For small companies whose people share one plan.',
  '£180 a month',
  'Coming soon',
  'Price and details can change before it is on sale.',
  'Enterprise',
  'For companies. We set ScrutifAI up for your systems, with the programs your staff use.',
  'Talk to us',
  'Your files go to our servers only for the computers that run there. Everything else stays on this PC.',
  'Your AI tools on this PC get a new entry, {entry}, and the sign-in is saved in their settings.',
  'Connect to ScrutifAI servers',
  'Try again',
  'Connect again',
  'How to use them',
  "When you start a team, choose ScrutifAI's servers.",
]

test('every string of the page is shown through t()', () => {
  const page = read('./pages/MoreComputers.tsx')
  const unescaped = (s: string) => JSON.stringify(s).slice(1, -1).replace(/\\"/g, '"')
  assert.deepEqual(PAGE_STRINGS.filter((s) => !page.includes(`t('${s.replace(/'/g, "\\'")}'`) && !page.includes(`t("${unescaped(s)}"`)), [])
  // the state texts come from cloudConnect.ts and the page passes them through t()
  assert.match(page, /t\(text\.title\)/)
  assert.match(page, /t\(text\.detail\)/)
  const logic = read('./cloudConnect.ts')
  assert.deepEqual(CLOUD_STRINGS.filter((s) => !logic.includes(s)), [])
})

test('every state text is in CLOUD_STRINGS (the list to translate), or is the helper’s own message', () => {
  const states: CloudState[] = [
    { step: 'idle' },
    { step: 'sending' },
    { step: 'waiting', picked: false, slow: false, message: '' },
    { step: 'waiting', picked: false, slow: true, message: '' },
    { step: 'waiting', picked: true, slow: false, message: '' },
    { step: 'connected', message: '' },
    { step: 'failed', reason: 'helper', message: '' },
    { step: 'failed', reason: 'signed-out', message: '' },
    { step: 'failed', reason: 'unavailable', message: '' },
    { step: 'failed', reason: 'unreachable', message: '' },
    { step: 'failed', reason: 'not-picked-up', message: '' },
    { step: 'failed', reason: 'too-long', message: '' },
    { step: 'failed', reason: 'lost', message: '' },
  ]
  for (const s of states) {
    const text = cloudText(s)
    for (const line of [text.title, text.detail]) if (line) assert.ok(CLOUD_STRINGS.includes(line), line)
  }
  assert.equal(cloudText({ step: 'waiting', picked: true, slow: false, message: 'From the helper.' }).detail, 'From the helper.')
})

test('plain words: no jargon on the page', () => {
  const words = [...PAGE_STRINGS, ...CLOUD_STRINGS].join('\n')
  for (const word of [/\bMCP\b/, /\bOAuth\b/, /\btoken\b/i, /\bendpoint\b/i, /\bAPI\b/, /\bhelper\b/i, /\bdevice code\b/i]) assert.doesNotMatch(words, word)
})

test('open edition: More computers is in the app bar after the core pages, and is a page of the app', () => {
  assert.deepEqual(OPEN_NAV[0], { to: '/more-computers', label: 'More computers' })
  // Programs comes after it, on the PC that runs ScrutifAI only (lib/coreNav.test.ts)
  assert.deepEqual(navItems(open, false).map((n) => n.to), [...CORE_NAV.map((n) => n.to), '/more-computers'])
  assert.deepEqual(navItems(open).map((n) => n.to), [...CORE_NAV.map((n) => n.to), '/more-computers', '/programs'])
  assert.equal(isOpenPage(open, '/more-computers'), true)
  assert.equal(isOpenPage(open, '/plan'), false)
})

test('hosted edition: an add-on that does not list the page has no More computers entry and no such page', () => {
  const hosted = { nav: [{ to: '/plan', label: 'Plan' }] }
  assert.deepEqual(navItems(hosted).map((n) => n.to), ['/', '/connect', '/account', '/community', '/plan'])
  assert.equal(isOpenPage(hosted, '/more-computers'), false)
  assert.equal(isOpenPage({}, '/more-computers'), false)
})

test('App.tsx shows the page inside the frame only when the add-on lists it', () => {
  const app = read('./App.tsx')
  assert.match(app, /isOpenPage\(addon, path, thisPc\)/)
  assert.match(app, /<MoreComputers \/>/)
})

// Fix round 1, M12: the page is translated like every other page.
for (const lang of ['ar-PS', 'ar-SD', 'so', 'tr', 'ur']) {
  test(`${lang} translates every More computers string and keeps its placeholders`, () => {
    const dict = JSON.parse(read(`./locales/${lang}.json`)) as Record<string, string>
    const all = [...PAGE_STRINGS, ...CLOUD_STRINGS]
    assert.deepEqual(all.filter((k) => !dict[k]?.trim()), [])
    assert.deepEqual(all.filter((k) => (k.match(/\{\w+\}/g) ?? []).some((v) => !dict[k].includes(v))), [])
    // the two names an agent types stay as they are
    assert.ok(dict[CLOUD_STRINGS.find((k) => k.includes('same tools as scrutifai'))!].includes('scrutifai'))
  })
}

// Follow-up round, W3: the line with the code ends with the link the servers gave (cli/src/helper_cloud.ts codeLine).
// The link is the servers' answer, so the page makes it a link only when it is an https address on the servers' own
// web address, which the page knows by itself. Otherwise the user gets the code and no link.
const CODE = 'Sign in on the page that opened in your browser. Check that it shows the code ABCD-EFGH, then press Allow.'
const withLink = (link: string) => `${CODE} ${LINK_LEAD} ${link}`

test('the page knows the servers by the address the command line signs in to, and finds the link by the command line’s words', () => {
  assert.match(read('../../cli/src/config.ts'), new RegExp(`export const DEFAULT_WEB = '${SERVERS_WEB.replace(/[.]/g, '\\.')}'`))
  assert.ok(read('../../cli/src/helper_cloud.ts').includes(`export const LINK_LEAD = '${LINK_LEAD}'`))
  assert.equal(SERVERS_WEB, 'https://app.scrutifai.com')
})

test('a sign-in link on the servers’ own https address is shown as a link, apart from the words', () => {
  const parts = signInParts(withLink('https://app.scrutifai.com/device?code=ABCD-EFGH'))
  assert.deepEqual(parts, { text: CODE, link: 'https://app.scrutifai.com/device?code=ABCD-EFGH' })
  const state: CloudState = { step: 'waiting', picked: true, slow: false, message: withLink('https://app.scrutifai.com/device?code=ABCD-EFGH') }
  assert.equal(cloudText(state).detail, CODE)
  assert.equal(cloudLink(state), 'https://app.scrutifai.com/device?code=ABCD-EFGH')
})

test('any other link is not shown at all: the user gets the code only', () => {
  const refused = [
    'http://app.scrutifai.com/device?code=ABCD-EFGH', // not https
    'https://evil.example/device?code=ABCD-EFGH', // another site
    'https://app.scrutifai.com.evil.example/device', // a name that only starts like ours
    'https://evil.example/app.scrutifai.com', // our name in the path
    'https://app.scrutifai.com@evil.example/device', // our name as a user name
    'https://user:pw@app.scrutifai.com/device', // a user name on our address
    'https://app.scrutifai.com:8443/device', // another port
    'https://evil.example#https://app.scrutifai.com/device',
    'javascript:alert(1)',
    'data:text/html,hello',
    '//app.scrutifai.com/device',
    'app.scrutifai.com/device',
    'https://app.scrutifai.com/device https://evil.example', // two addresses
    '',
  ]
  for (const link of refused) {
    const message = withLink(link)
    assert.deepEqual(signInParts(message), { text: CODE, link: null }, link)
    const state: CloudState = { step: 'waiting', picked: true, slow: false, message }
    assert.equal(cloudLink(state), null, link)
    assert.equal(cloudText(state).detail, CODE, link)
  }
})

test('a line with no link, and every state but the running sign-in, has no link', () => {
  assert.deepEqual(signInParts(CODE), { text: CODE, link: null })
  assert.deepEqual(signInParts(''), { text: '', link: null })
  const good = withLink('https://app.scrutifai.com/device?code=ABCD-EFGH')
  const others: CloudState[] = [
    { step: 'idle' },
    { step: 'sending' },
    { step: 'waiting', picked: false, slow: false, message: good },
    { step: 'connected', message: good },
    { step: 'failed', reason: 'helper', message: good },
  ]
  for (const s of others) assert.equal(cloudLink(s), null, s.step)
  // a link from the servers of another install is checked against that install's address
  assert.equal(signInParts(withLink('https://eu.example/device'), 'https://eu.example').link, 'https://eu.example/device')
})

test('the page shows the link as a link that opens in a new tab, with its own words before it', () => {
  const page = read('./pages/MoreComputers.tsx')
  assert.match(page, /const link = cloudLink\(state\)/)
  assert.match(page, /\{link && \(/)
  assert.match(page, /t\(LINK_LEAD\)/)
  assert.match(page, /<a href=\{link\} target="_blank" rel="noopener noreferrer">\s*\{link\}\s*<\/a>/)
  assert.equal((page.match(/<a /g) ?? []).length, 4, 'four links on the page: this one, the plans link and Talk to us for Startup and for Enterprise')
  // the link the servers gave is the only one whose address is not fixed in the code
  assert.deepEqual(page.match(/<a href=\{\w+\}/g), ['<a href={link}', '<a href={PLANS_URL}', '<a href={STARTUP_MAIL}', '<a href={ENTERPRISE_MAIL}'])
  assert.ok(CLOUD_STRINGS.includes(LINK_LEAD), 'the words before the link are translated')
})
