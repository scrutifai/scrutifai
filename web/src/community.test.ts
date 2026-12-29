import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import type { PcRequest } from './localAgents.ts'
import { statusOf, type ProgramsStatus } from './programs.ts'
import {
  ADD_KIND,
  DOWNLOAD_URL,
  ELSEWHERE,
  GET_IT,
  LIST_PATH,
  LIST_URL,
  NONE_YET,
  NOTICE,
  NOT_REACHED,
  NO_AUTHOR,
  OUT_OF_DATE,
  REPORT_URL,
  TAKEN_OFF,
  TAKEN_OFF_NO_REASON,
  WARNING,
  addPayload,
  askList,
  groupsOf,
  installPack,
  installPayload,
  listOf,
  needNames,
  removePack,
  removePayload,
  rowState,
  takenOffHere,
  takenOffLine,
  warningLine,
} from './community.ts'

// The Community page (pages/Community.tsx): what it reads from the server (GET /community-packs,
// api/community_packs.py), what it shows for each program, and what it asks the user's own PC to do
// (cli/src/helper_apps.ts). The server and the PC here are stand-ins: nothing in these tests downloads or installs.

const read = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf-8')
const noSleep = async () => {}

// ---- the server's answer ------------------------------------------------------------------------------------------------

const entry = (id: string, name: string, category: string, more: Record<string, unknown> = {}) => ({
  id, name, summary: `${name} does things.`, category, version: '3.4.1', size_mb: 0, licence: 'MIT', source: 'Debian 13 (deb.debian.org)',
  author: 'some-github-login', tested: false, needs: [], apps: [name], removed: false, ...more,
})
// As the server sends it: sorted by category, then name.
const ANSWER = {
  available: true,
  stale: false,
  packs: [
    entry('ledger', 'Ledger', 'Business and planning', { summary: 'Keep accounts in a text file.', size_mb: 12, tested: true, author: 'book-keeper' }),
    entry('taskwarrior', 'Taskwarrior', 'Business and planning', { needs: ['ledger', 'gimp', 'not-listed'] }),
    entry('zim', 'Zim', 'Writing', { summary: 'A desktop wiki for notes.', size_mb: 1400, author: '' }),
  ],
  removed: [{ id: 'bad-pack', reason: 'It sent files to another server.' }],
  report_url: 'https://github.com/scrutifai/packs/issues/new',
  list_url: 'https://github.com/scrutifai/packs',
}

test('the addresses and the request are the ones the server and the PC have', () => {
  assert.equal(LIST_PATH, '/community-packs')
  assert.match(read('../../api/routes/community_packs.py'), /@router\.get\("\/community-packs"\)/)
  const server = read('../../api/community_packs.py')
  assert.ok(server.includes(`REPORT_URL = "${REPORT_URL}"`))
  assert.ok(server.includes(`LIST_URL = "${LIST_URL}"`))
  assert.equal(ADD_KIND, 'community_add')
  assert.ok(read('../../cli/src/helper_apps.ts').includes(`export const COMMUNITY_ADD = '${ADD_KIND}'`))
  assert.equal(DOWNLOAD_URL, 'https://scrutifai.com/#how')
  // the dev server sends the list's path to the API, and only that path: /community is the page
  assert.ok(read('../vite.config.ts').includes("'/community-packs': { target }"))
})

test('listOf reads the server\'s answer', () => {
  const l = listOf(ANSWER)!
  assert.deepEqual([l.available, l.stale, l.reportUrl, l.listUrl], [true, false, REPORT_URL, LIST_URL])
  assert.deepEqual(l.packs.map((p) => p.id), ['ledger', 'taskwarrior', 'zim'])
  assert.deepEqual(l.packs[0], {
    id: 'ledger', name: 'Ledger', summary: 'Keep accounts in a text file.', category: 'Business and planning', version: '3.4.1', sizeMb: 12,
    licence: 'MIT', source: 'Debian 13 (deb.debian.org)', author: 'book-keeper', tested: true, needs: [], apps: ['Ledger'],
  })
  assert.deepEqual(l.packs[1].needs, ['ledger', 'gimp', 'not-listed'])
  assert.deepEqual(l.removed, [{ id: 'bad-pack', reason: 'It sent files to another server.' }])
  assert.equal(listOf({ ...ANSWER, stale: true })!.stale, true)
  // the list is off, or cannot be reached and none is kept
  const off = listOf({ available: false, stale: false, packs: [], removed: [], report_url: REPORT_URL, list_url: LIST_URL })!
  assert.deepEqual([off.available, off.packs, off.removed], [false, [], []])
})

test('listOf drops anything that is not a program, and never breaks on an answer of another shape', () => {
  for (const bad of [null, undefined, 'x', 7, [], {}, { available: 'yes', packs: [] }, { available: true }, { available: true, packs: {} }]) assert.equal(listOf(bad), null)
  const odd = listOf({
    available: true,
    stale: 'yes',
    packs: [
      null, 7, 'x', { id: 'noname' }, { id: '../x', name: 'X' }, { id: 'Upper', name: 'X' }, { id: 'blank', name: '   ' },
      { id: 'ok', name: ' Ok ', size_mb: 'big', category: 9, author: 'two words', tested: 'yes', needs: 'gimp', apps: [1, '', ' Ok app '], licence: 5 },
      { id: 'ok', name: 'Again' },
      { id: 'flagged', name: 'Flagged', removed: true },
      { id: 'gone', name: 'Gone' },
      { id: 'long', name: 'n'.repeat(90), summary: 's'.repeat(300), needs: ['a', '../b', 5, 'c'], author: 'a'.repeat(40) },
    ],
    removed: [{ id: 'gone', reason: 5 }, { id: 'gone', reason: 'twice' }, { id: '../x', reason: 'x' }, 'x', null],
    report_url: 'javascript:alert(1)',
    list_url: 'http://example.com/list',
  })!
  assert.equal(odd.stale, false)
  assert.deepEqual(odd.packs.map((p) => p.id), ['ok', 'long'])
  assert.deepEqual(odd.packs[0], {
    id: 'ok', name: 'Ok', summary: '', category: 'Other', version: '', sizeMb: 0, licence: '', source: '', author: '', tested: false, needs: [], apps: ['Ok app'],
  })
  assert.deepEqual([odd.packs[1].name.length, odd.packs[1].summary.length, odd.packs[1].needs, odd.packs[1].author], [60, 200, ['a', 'c'], ''])
  // a program the list took off is never a row, whatever else the answer says
  assert.deepEqual(odd.removed, [{ id: 'gone', reason: '' }])
  // a link the page opens is a plain https address, or the one this file knows
  assert.deepEqual([odd.reportUrl, odd.listUrl], [REPORT_URL, LIST_URL])
  const own = listOf({ ...ANSWER, report_url: 'https://example.com/report', list_url: 'https://example.com/list' })!
  assert.deepEqual([own.reportUrl, own.listUrl], ['https://example.com/report', 'https://example.com/list'])
  for (const url of ['https://example.com/a b', 'https://example.com/"><script>', ' https://example.com', '//example.com', 7]) assert.equal(listOf({ ...ANSWER, list_url: url })!.listUrl, LIST_URL)
})

test('the page takes nothing from the answer but what a row shows: no file list, no hash', () => {
  const l = listOf({ ...ANSWER, token: 'scr_x', packs: [{ ...ANSWER.packs[0], files: [{ path: 'install.sh', sha256: 'a'.repeat(64), size: 1 }], path: 'C:/x' }] })!
  assert.deepEqual(Object.keys(l).sort(), ['available', 'listUrl', 'packs', 'removed', 'reportUrl', 'stale'])
  assert.deepEqual(Object.keys(l.packs[0]).sort(), ['apps', 'author', 'category', 'id', 'licence', 'name', 'needs', 'sizeMb', 'source', 'summary', 'tested', 'version'])
})

test('askList asks the server once, and gives nothing when the server cannot be asked', async () => {
  const calls: unknown[][] = []
  const api = async <T>(...a: unknown[]): Promise<T> => {
    calls.push(a)
    return ANSWER as T
  }
  assert.equal((await askList(api))?.packs.length, 3)
  assert.deepEqual(calls, [['GET', '/community-packs']])
  assert.equal(await askList(async () => { throw new Error('not signed in') }), null)
  assert.equal(await askList(async <T>() => '<html>' as T), null)
})

test('groupsOf: the programs by category in the server\'s order, and a search over name, summary and author', () => {
  const packs = listOf(ANSWER)!.packs
  const ids = (q: string) => groupsOf(packs, q).map((g) => [g.category, g.packs.map((p) => p.id)])
  assert.deepEqual(ids(''), [['Business and planning', ['ledger', 'taskwarrior']], ['Writing', ['zim']]])
  assert.deepEqual(ids('  TASK '), [['Business and planning', ['taskwarrior']]])
  // the summary and the author are searched too, every word must be there, in any order
  assert.deepEqual(ids('file text accounts'), [['Business and planning', ['ledger']]])
  assert.deepEqual(ids('book-keeper'), [['Business and planning', ['ledger']]])
  assert.deepEqual(ids('does things'), [['Business and planning', ['taskwarrior']]])
  assert.deepEqual(ids('nothing like this'), [])
  // the category is not searched: "planning" is in no name, summary or author
  assert.deepEqual(ids('planning'), [])
  // a program with no category is under Other
  assert.deepEqual(groupsOf(listOf({ ...ANSWER, packs: [entry('x', 'X', '')] })!.packs, '').map((g) => g.category), ['Other'])
})

// ---- this PC --------------------------------------------------------------------------------------------------------------

const pcPack = (id: string, name: string, more: Record<string, unknown> = {}) => ({
  id, name, summary: `${name} does things.`, category: 'Graphics and photo', size_mb: 0, recommended: false, tested: true, needs: [],
  chosen: false, installed: false, failed: false, community: false, author: '', ...more,
})
const pcStatus = (packs: Record<string, unknown>[], more: Record<string, unknown> = {}): ProgramsStatus =>
  statusOf({ available: true, reason: '', choice: 'custom', image: true, building: null, recommended_mb: 0, packs, ...more })!
const GIMP = pcPack('gimp', 'GIMP', { chosen: true, installed: true })
const BLENDER = pcPack('blender', 'Blender', { chosen: true, installed: true })
const community = (id: string, name: string, more: Record<string, unknown> = {}) => pcPack(id, name, { community: true, author: 'some-github-login', ...more })
// This PC has GIMP and Blender, and Taskwarrior from the community list.
const HERE = pcStatus([BLENDER, GIMP, community('taskwarrior', 'Taskwarrior', { chosen: true, installed: true })])

test('rowState: what the end of a row holds, from the program, what this PC has, and whether this is that PC', () => {
  const ledger = { id: 'ledger' }
  const task = { id: 'taskwarrior' }
  // the hosted service, or the open edition from another device: never a button, whatever a status would say
  assert.deepEqual(rowState(ledger, null, false), { kind: 'elsewhere' })
  assert.deepEqual(rowState(task, HERE, false), { kind: 'elsewhere' })
  // on this PC, before it has answered
  assert.deepEqual(rowState(ledger, null, true), { kind: 'waiting' })
  // the programs cannot be chosen here: no button, the page shows the PC's reason
  assert.deepEqual(rowState(task, pcStatus([], { available: false, reason: 'x' }), true), { kind: 'closed' })
  // not on this PC yet: Install
  assert.deepEqual(rowState(ledger, HERE, true), { kind: 'install' })
  // installed, or chosen and not set up yet: Installed and Remove
  assert.deepEqual(rowState(task, HERE, true), { kind: 'installed', failed: false })
  assert.deepEqual(rowState(task, pcStatus([community('taskwarrior', 'Taskwarrior', { chosen: true })]), true), { kind: 'installed', failed: false })
  assert.deepEqual(rowState(task, pcStatus([community('taskwarrior', 'Taskwarrior', { installed: true })]), true), { kind: 'installed', failed: false })
  // chosen, but it could not be installed the last time
  assert.deepEqual(rowState(task, pcStatus([community('taskwarrior', 'Taskwarrior', { chosen: true, failed: true })]), true), { kind: 'installed', failed: true })
  // downloaded and neither chosen nor installed: Install again
  assert.deepEqual(rowState(task, pcStatus([community('taskwarrior', 'Taskwarrior')]), true), { kind: 'install' })
  // a program of ScrutifAI's own with the same id is not this community program
  assert.deepEqual(rowState({ id: 'gimp' }, HERE, true), { kind: 'install' })
})

test('needNames: the other programs a program needs, by name where the list or this PC knows one', () => {
  const l = listOf(ANSWER)!
  assert.deepEqual(needNames(l.packs[1], l.packs, HERE), ['Ledger', 'GIMP', 'not-listed'])
  assert.deepEqual(needNames(l.packs[1], l.packs, null), ['Ledger', 'gimp', 'not-listed'])
  assert.deepEqual(needNames(l.packs[0], l.packs, HERE), [])
})

test('the payloads: community_add with the accepted warning, then apps_set with everything chosen now', () => {
  assert.deepEqual(addPayload('ledger'), { id: 'ledger', accept: true })
  // install: what is chosen now, and this program
  assert.deepEqual(installPayload(HERE, 'ledger'), { apps: ['blender', 'gimp', 'taskwarrior', 'ledger'] })
  assert.deepEqual(installPayload(HERE, 'taskwarrior'), { apps: ['blender', 'gimp', 'taskwarrior'] }) // never twice
  assert.deepEqual(installPayload(pcStatus([]), 'ledger'), { apps: ['ledger'] })
  // remove: what is chosen now without it. An empty list is Basic to the PC
  assert.deepEqual(removePayload(HERE, 'taskwarrior'), { apps: ['blender', 'gimp'] })
  assert.deepEqual(removePayload(pcStatus([community('taskwarrior', 'Taskwarrior', { chosen: true })]), 'taskwarrior'), { apps: [] })
  assert.deepEqual(removePayload(HERE, 'not-here'), { apps: ['blender', 'gimp', 'taskwarrior'] })
  // always a list of ids, never one of the two words: Recommended would take the community programs away
  const recommended = pcStatus([GIMP, community('taskwarrior', 'Taskwarrior', { chosen: true })], { choice: 'recommended' })
  assert.deepEqual(installPayload(recommended, 'ledger'), { apps: ['gimp', 'taskwarrior', 'ledger'] })
})

type Answer = Partial<PcRequest> | Error
/** A stand-in for the server and the PC behind it: `pc` answers each request by its kind and payload. */
function fakePc(pc: (kind: string, payload: Record<string, unknown>, n: number) => Answer[], post: { fail?: Error } = {}) {
  const calls: { method: string; path: string; body?: unknown }[] = []
  let answers: Answer[] = []
  let kind = ''
  let i = 0
  let n = 0
  const api = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    calls.push({ method, path, body })
    if (method === 'POST') {
      if (post.fail) throw post.fail
      const b = body as { kind: string; payload: Record<string, unknown> }
      kind = b.kind
      answers = pc(b.kind, b.payload, n++)
      i = 0
      return { id: 'r1' } as T
    }
    const a = answers[Math.min(i++, answers.length - 1)]
    if (a instanceof Error) throw a
    return { id: 'r1', kind, status: 'queued', message: '', result: null, ...a } as T
  }
  const posts = () => calls.filter((c) => c.method === 'POST').map((c) => c.body)
  return { api, calls, posts }
}
const RAW = { available: true, reason: '', choice: 'custom', image: true, building: null, recommended_mb: 0, packs: [BLENDER, GIMP] }
const DONE = 'Your computers have the programs you chose. Computers that are running now keep the programs they started with.'

test('installPack: the PC downloads and checks the program, what is chosen is read again, then one apps_set', async () => {
  const pc = fakePc((kind) =>
    kind === 'community_add'
      ? [{ status: 'running', message: 'Getting Ledger' }, { status: 'done', message: 'Ledger is ready to be set up.', result: { id: 'ledger' } }]
      : kind === 'apps_status'
        ? [{ status: 'done', result: { ...RAW, packs: [...RAW.packs, community('ledger', 'Ledger')] } }]
        : [{ status: 'running', message: 'Getting Ledger, 1 of 1' }, { status: 'done', message: DONE }],
  )
  const lines: string[] = []
  const end = await installPack(pc.api, 'ledger', { sleep: noSleep, onLine: (l) => lines.push(l) })
  assert.deepEqual(pc.posts(), [
    { kind: 'community_add', payload: { id: 'ledger', accept: true } },
    { kind: 'apps_status', payload: {} },
    { kind: 'apps_set', payload: { apps: ['blender', 'gimp', 'ledger'] } },
  ])
  assert.deepEqual(lines, ['Getting Ledger', 'Getting Ledger, 1 of 1'])
  assert.deepEqual(end, { line: DONE, failed: false })
})

test('installPack: a program the PC refuses is never set up', async () => {
  for (const message of ['The files of Ledger do not match the community list. Nothing was installed.', 'Read the warning and press Install anyway first.']) {
    const pc = fakePc(() => [{ status: 'failed', message }])
    assert.deepEqual(await installPack(pc.api, 'ledger', { sleep: noSleep }), { line: message, failed: true })
    assert.deepEqual(pc.posts(), [{ kind: 'community_add', payload: { id: 'ledger', accept: true } }])
  }
  // no words, a server that does not take the request, an id that is no id, a page that was left
  assert.deepEqual(await installPack(fakePc(() => [{ status: 'failed' }]).api, 'ledger', { sleep: noSleep }), { line: 'That did not work. Try again.', failed: true })
  assert.deepEqual(await installPack(fakePc(() => [], { fail: new Error('Not Found') }).api, 'ledger', { sleep: noSleep }), { line: 'Not Found', failed: true })
  const never = fakePc(() => [{ status: 'done' }])
  assert.deepEqual(await installPack(never.api, '../x', { sleep: noSleep }), { line: 'That did not work. Try again.', failed: true })
  assert.deepEqual(never.calls, [])
  const gone = { aborted: false }
  const left = fakePc(() => [{ status: 'running' }])
  assert.equal(await installPack(left.api, 'ledger', { signal: gone, sleep: async () => { gone.aborted = true } }), null)
  assert.equal(left.posts().length, 1)
})

test('installPack: when the PC cannot say what is chosen now, nothing is set up', async () => {
  const pc = fakePc((kind) => (kind === 'community_add' ? [{ status: 'done' }] : [{ status: 'failed', message: 'ScrutifAI\'s window on this PC is not open.' }]))
  assert.deepEqual(await installPack(pc.api, 'ledger', { sleep: noSleep }), { line: 'ScrutifAI\'s window on this PC is not open.', failed: true })
  assert.deepEqual((pc.posts() as { kind: string }[]).map((p) => p.kind), ['community_add', 'apps_status'])
})

test('installPack: a failed set-up ends with the PC\'s own message', async () => {
  const message = 'The programs for your computers could not be set up. Docker said: no space left on device'
  const pc = fakePc((kind) => (kind === 'community_add' ? [{ status: 'done' }] : kind === 'apps_status' ? [{ status: 'done', result: RAW }] : [{ status: 'failed', message }]))
  assert.deepEqual(await installPack(pc.api, 'ledger', { sleep: noSleep }), { line: message, failed: true })
})

test('removePack: what is chosen is read, then one apps_set without the program', async () => {
  const have = { ...RAW, packs: [...RAW.packs, community('taskwarrior', 'Taskwarrior', { chosen: true, installed: true })] }
  const pc = fakePc((kind) => (kind === 'apps_status' ? [{ status: 'done', result: have }] : [{ status: 'running', message: 'Finishing up.' }, { status: 'done', message: DONE }]))
  const lines: string[] = []
  assert.deepEqual(await removePack(pc.api, 'taskwarrior', { sleep: noSleep, onLine: (l) => lines.push(l) }), { line: DONE, failed: false })
  assert.deepEqual(pc.posts(), [{ kind: 'apps_status', payload: {} }, { kind: 'apps_set', payload: { apps: ['blender', 'gimp'] } }])
  assert.deepEqual(lines, ['Finishing up.'])
  // never community_add, and nothing at all when the PC does not answer or the id is no id
  const silent = fakePc(() => [{ status: 'failed', message: 'x' }])
  assert.deepEqual(await removePack(silent.api, 'taskwarrior', { sleep: noSleep }), { line: 'x', failed: true })
  assert.deepEqual(silent.posts(), [{ kind: 'apps_status', payload: {} }])
  assert.deepEqual(await removePack(silent.api, 'Not An Id', { sleep: noSleep }), { line: 'That did not work. Try again.', failed: true })
  const gone = { aborted: false }
  assert.equal(await removePack(fakePc(() => [{ status: 'queued' }]).api, 'taskwarrior', { signal: gone, sleep: async () => { gone.aborted = true } }), null)
})

test('takenOffHere: a program that was taken off the list and that this PC still has', () => {
  const l = listOf({ ...ANSWER, removed: [{ id: 'bad-pack', reason: 'It sent files to another server.' }, { id: 'old', reason: '' }, { id: 'gimp', reason: 'x' }, { id: 'never-here', reason: 'x' }] })!
  const here = pcStatus([
    GIMP, // ScrutifAI's own program with an id the list took off: not the list's program
    community('bad-pack', 'Bad pack', { chosen: true, installed: true }),
    community('old', 'Old', { installed: true }),
    community('zim', 'Zim', { chosen: true }),
  ])
  assert.deepEqual(takenOffHere(l, here), [
    { id: 'bad-pack', name: 'Bad pack', reason: 'It sent files to another server.' },
    { id: 'old', name: 'Old', reason: '' },
  ])
  // downloaded once, neither chosen nor installed now: nothing to remove
  assert.deepEqual(takenOffHere(l, pcStatus([community('bad-pack', 'Bad pack')])), [])
  // away from this PC nothing is known of what it has
  assert.deepEqual(takenOffHere(l, null), [])
})

test('takenOffLine and warningLine: the sentences with what goes into them', () => {
  assert.deepEqual(takenOffLine({ id: 'bad-pack', name: 'Bad pack', reason: 'It sent files to another server.' }), {
    text: '{name} was taken off the community list: {reason}. Remove it unless you trust it.',
    vars: { name: 'Bad pack', reason: 'It sent files to another server' }, // the sentence ends the reason once
  })
  assert.deepEqual(takenOffLine({ id: 'old', name: 'Old', reason: '  ' }), {
    text: '{name} was taken off the community list. Remove it unless you trust it.',
    vars: { name: 'Old' },
  })
  assert.deepEqual(warningLine({ name: 'Ledger', author: 'book-keeper' }), { text: WARNING, vars: { name: 'Ledger', author: 'book-keeper' } })
  assert.deepEqual(warningLine({ name: 'Zim', author: '' }).vars, { name: 'Zim', author: 'an unknown author' })
  assert.deepEqual(warningLine({ name: 'Zim', author: '' }, 'bilinmeyen biri').vars, { name: 'Zim', author: 'bilinmeyen biri' })
  assert.equal(
    WARNING,
    '{name} is made by {author}, not by ScrutifAI. ScrutifAI has not checked it for safety. It will be installed on the computers ScrutifAI runs on this PC. It can read the files you give those computers and use the internet from them. Install it only if you trust its author.',
  )
  assert.equal(NOTICE, 'These programs are made by other people. ScrutifAI has not checked them for safety. They work on your own PC only.')
})

// ---- the page ---------------------------------------------------------------------------------------------------------------

const PAGE = read('./pages/Community.tsx')
const LOGIC = read('./community.ts')

test('the page is in both editions: a core page in the bar, routed for a signed-in person, told whether this is the PC', () => {
  assert.match(read('./lib/coreNav.ts'), /export const CORE_NAV: readonly NavItem\[\] = \[[^\]]*\{ to: '\/community', label: 'Community' \},\s*\]/)
  const app = read('./App.tsx')
  assert.match(app, /const thisPc = onThisPc\(OPEN_EDITION, signedIn, location\.origin\)/)
  assert.match(app, /path === '\/community' && signedIn \? \(\s*<Community onThisPc=\{thisPc\} \/>/)
  // the logic file has no React and no page: node can run it
  assert.doesNotMatch(LOGIC, /from 'react'|document\.|window\./)
})

test('the notice is on top whatever the list says, with the link to add a program', () => {
  const top = PAGE.slice(PAGE.indexOf('<h1>'), PAGE.indexOf('{loading ?'))
  assert.match(top, /<section className="pr-card cm-notice" role="note">\s*<p>\{t\(NOTICE\)\}<\/p>\s*<a href=\{list\?\.listUrl \?\? LIST_URL\} target="_blank" rel="noopener noreferrer">\s*\{t\('How to add your own program'\)\}/)
  // away from the PC that runs ScrutifAI: one line above the list says where the programs work, with the download link
  assert.match(top, /\{!onThisPc && \(\s*<p className="pr-lead">\s*\{t\(GET_IT\)\}\{' '\}\s*<a href=\{DOWNLOAD_URL\} target="_blank" rel="noopener noreferrer">\s*\{t\('Get ScrutifAI for your PC'\)\}/)
})

test('the states: loading, a list that cannot be reached, an old list, an empty list, no match', () => {
  assert.match(PAGE, /\{loading \? \(\s*<p className="pr-muted" role="status">\s*\{t\('Loading…'\)\}/)
  assert.match(PAGE, /!list \|\| !list\.available \? \(\s*<>\s*<p className="pr-muted" role="status">\s*\{t\(NOT_REACHED\)\}\s*<\/p>\s*<button type="button" [^>]*onClick=\{listAgain\}>\s*\{t\('Try again'\)\}/)
  assert.match(PAGE, /\{list\.stale && <p className="pr-muted">\{t\(OUT_OF_DATE\)\}<\/p>\}/)
  assert.match(PAGE, /list\.packs\.length === 0 \? \(\s*<p className="pr-empty">\{t\(NONE_YET\)\}<\/p>/)
  assert.match(PAGE, /\{groups\.length === 0 && <p className="pr-empty">\{t\('No program matches your search\.'\)\}<\/p>\}/)
  assert.match(PAGE, /askList\(api\)/)
})

test('a row shows what the list says about a program, and a Report link', () => {
  assert.match(PAGE, /<strong>\{p\.name\}<\/strong>\s*<small>\{t\('by \{author\}', \{ author: p\.author \|\| t\(NO_AUTHOR\) \}\)\}<\/small>\s*<small>\{p\.summary\}<\/small>/)
  assert.match(PAGE, /sizeText\(p\.sizeMb\),/) // nothing for a size of 0
  assert.match(PAGE, /p\.licence && t\('Licence: \{licence\}', \{ licence: p\.licence \}\)/)
  assert.match(PAGE, /p\.source && t\('Downloads from \{source\}', \{ source: p\.source \}\)/)
  assert.match(PAGE, /\{!p\.tested && <small>\{t\('Not tested yet, it may fail'\)\}<\/small>\}/)
  assert.match(PAGE, /\{needs\.length > 0 && <small>\{t\('Needs \{names\}', \{ names: needs\.join\(', '\) \}\)\}<\/small>\}/)
  assert.match(PAGE, /<a href=\{list\.reportUrl\} target="_blank" rel="noopener noreferrer">\s*\{t\('Report'\)\}/)
  // other people's words are text, never markup
  assert.doesNotMatch(PAGE, /dangerouslySetInnerHTML|innerHTML/)
})

test('buttons only on the PC that runs ScrutifAI, from rowState, and all of them off while a set-up is under way', () => {
  assert.match(PAGE, /const state = rowState\(p, status, onThisPc\)/)
  assert.match(PAGE, /state\.kind === 'elsewhere' \? \(\s*<small>\{t\(ELSEWHERE\)\}<\/small>/)
  assert.match(PAGE, /state\.kind === 'install' \? \(\s*<button type="button" disabled=\{busy\} onClick=\{\(e\) => ask\(p, e\.currentTarget\)\}>\s*\{t\('Install'\)\}/)
  assert.match(PAGE, /state\.failed \? t\('Could not be installed last time'\) : t\('Installed'\)/)
  assert.match(PAGE, /const busy = working \|\| Boolean\(status\?\.building\)/)
  // Install, Remove in a row, Remove in a warning row: each is off while the PC works
  const labels = [...PAGE.matchAll(/\{t\('(Install|Remove)'\)\}/g)]
  assert.deepEqual(labels.map((m) => m[1]), ['Remove', 'Install', 'Remove'])
  for (const m of labels) assert.match(PAGE.slice(PAGE.lastIndexOf('<button', m.index), m.index), /^<button type="button" disabled=\{busy\}/)
  // this PC is asked only on this PC, a set-up under way is followed and never started a second time
  assert.match(PAGE, /if \(onThisPc\) void loadPc\(flag\)/)
  assert.match(PAGE, /askPrograms\(api, /)
  assert.match(PAGE, /watchBuild\(api, /)
  // the programs cannot be chosen here: the PC's reason, without a command for a terminal
  assert.match(PAGE, /!status\.available \? \(\s*<p className="pr-note">\{t\(reason\.text, reason\.vars\)\}<\/p>/)
  assert.match(PAGE, /const reason = reasonLine\(status\?\.reason \?\? ''\)/)
})

test('Install opens the warning box first, and only "Install anyway" asks the PC', () => {
  assert.match(PAGE, /role="alertdialog" aria-modal="true" aria-labelledby="cm-warn-title" aria-describedby="cm-warn-text"/)
  assert.match(PAGE, /const line = warningLine\(pack, t\(NO_AUTHOR\)\)/)
  assert.match(PAGE, /<p id="cm-warn-text">\{t\(line\.text, line\.vars\)\}<\/p>/)
  // Cancel has the focus, so Enter never installs. Escape closes the box
  assert.match(PAGE, /<button type="button" autoFocus onClick=\{onCancel\}>\s*\{t\('Cancel'\)\}/)
  assert.equal(PAGE.split('autoFocus').length - 1, 1)
  assert.match(PAGE, /if \(e\.key === 'Escape'\) \{\s*e\.preventDefault\(\)\s*onCancel\(\)/)
  assert.match(PAGE, /onClick=\{onInstall\}>\s*\{t\('Install anyway'\)\}/)
  // the one way to installPack is that button
  assert.equal(PAGE.split('installPack(').length - 1, 1)
  assert.match(PAGE, /function installAnyway\(\) \{\s*const p = asked\s*setAsked\(null\)\s*if \(p\) void install\(p\)/)
  assert.match(PAGE, /\{asked && <Warning pack=\{asked\} onCancel=\{cancel\} onInstall=\{installAnyway\} \/>\}/)
  // the box has its own small classes in the stylesheet of the Programs page
  const css = read('./o1.css')
  for (const cls of ['.cm-warn ', '.cm-warn-box ', '.cm-warn-actions ', '.cm-notice', '.cm-gone ', '.cm-side ', '.cm-said ']) assert.ok(css.includes(cls), cls)
})

test('while the PC works the page shows its lines as the Programs page does, then reads what this PC has again', () => {
  assert.match(PAGE, /const end = await run\(\{ signal: shown\.current, onLine: setLine \}\)/)
  assert.match(PAGE, /setLast\(end\)\s*setWorking\(false\)\s*void loadPc\(\)/)
  assert.match(PAGE, /\{line && <small className=\{failed \? 'error' : undefined\}>\{t\(line\)\}<\/small>\}/)
  assert.match(PAGE, /\{busy && <small>\{t\(LONG_NOTE\)\}<\/small>\}/)
  assert.match(PAGE, /<p className="pr-muted">\{t\(KEEP\)\}<\/p>/)
  assert.match(PAGE, /role="status" aria-live="polite"/)
})

test('a program that was taken off the list and is still on this PC gets a warning row with Remove', () => {
  assert.match(PAGE, /const takenOff = list \? takenOffHere\(list, status\) : \[\]/)
  assert.match(PAGE, /<div className="cm-gone" role="alert" key=\{x\.id\}>/)
  assert.match(PAGE, /const gone = takenOffLine\(x\)/)
  assert.match(PAGE, /onClick=\{\(\) => void remove\(x\.id\)\}>\s*\{t\('Remove'\)\}/)
})

// ---- every sentence is shown through t() and translated ----------------------------------------------------------------

const OWN = [
  'Community',
  'Community programs',
  'These programs are made by other people. ScrutifAI has not checked them for safety. They work on your own PC only.',
  'How to add your own program',
  'To use these programs, run ScrutifAI on your own PC. It is free.',
  'Get ScrutifAI for your PC',
  'The community list cannot be reached right now. Try again later.',
  'This list may be out of date.',
  'No community programs yet.',
  'Works on your own PC',
  'by {author}',
  'an unknown author',
  'Licence: {licence}',
  'Downloads from {source}',
  'Needs {names}',
  'Install',
  'Install anyway',
  'Install {name}?',
  '{name} is made by {author}, not by ScrutifAI. ScrutifAI has not checked it for safety. It will be installed on the computers ScrutifAI runs on this PC. It can read the files you give those computers and use the internet from them. Install it only if you trust its author.',
  '{name} was taken off the community list: {reason}. Remove it unless you trust it.',
  '{name} was taken off the community list. Remove it unless you trust it.',
]
const SHARED = [
  'Loading…', 'Try again', 'Cancel', 'Remove', 'Report', 'Installed', 'Could not be installed last time', 'Not tested yet, it may fail', 'Search programs',
  'No program matches your search.', 'Asking this PC…', 'Other', 'Computers that are running now keep the programs they started with.',
  'This downloads a lot and can take a long time. You can leave this page open.', 'The programs are being set up now.', 'That did not work. Try again.',
]
const STRINGS = [...OWN, ...SHARED]

test('every sentence in the list is on the page or in the logic files', () => {
  const sources = [PAGE, LOGIC, read('./programs.ts'), read('./localAgents.ts'), read('./lib/coreNav.ts')]
  const inSource = (s: string) => sources.some((src) => src.includes(`'${s.replace(/'/g, "\\'")}'`))
  assert.deepEqual(STRINGS.filter((s) => !inSource(s)), [])
  for (const s of [NOTICE, WARNING, NO_AUTHOR, NOT_REACHED, OUT_OF_DATE, NONE_YET, ELSEWHERE, GET_IT, TAKEN_OFF, TAKEN_OFF_NO_REASON]) assert.ok(OWN.includes(s), s)
})

test('every sentence the page shows through t() is in the list, so it is translated', () => {
  const shown = [...PAGE.matchAll(/\bt\(\s*'((?:[^'\\]|\\.)*)'/g)].map((m) => m[1].replace(/\\'/g, "'"))
  assert.ok(shown.length >= 12)
  assert.deepEqual(shown.filter((s) => !STRINGS.includes(s)), [])
  // every other t() takes a constant of the logic files, a sentence of the PC, or a category of the list
  const others = [...PAGE.matchAll(/\bt\(([A-Za-z_.]+)[,)]/g)].map((m) => m[1])
  assert.deepEqual([...new Set(others)].sort(), ['ELSEWHERE', 'GET_IT', 'KEEP', 'LONG_NOTE', 'NONE_YET', 'NOTICE', 'NOT_REACHED', 'NO_AUTHOR', 'OUT_OF_DATE', 'ended.text', 'g.category', 'gone.text', 'line', 'line.text', 'reason.text'])
})

test('the page\'s own words are plain: none of the words a person should not need', () => {
  for (const s of OWN) assert.doesNotMatch(s, /\bpacks?\b|image|container|helper|docker|npx|MCP|CLI|config|[—;]/i, s)
})

for (const lang of ['ar-PS', 'ar-SD', 'so', 'tr', 'ur']) {
  test(`${lang} translates every sentence of the Community page and keeps its placeholders`, () => {
    const dict = JSON.parse(read(`./locales/${lang}.json`)) as Record<string, string>
    assert.deepEqual(STRINGS.filter((k) => !dict[k]?.trim()), [])
    assert.deepEqual(STRINGS.filter((k) => (k.match(/\{\w+\}/g) ?? []).some((v) => !dict[k].includes(v))), [])
    for (const k of OWN) {
      if (k.includes('ScrutifAI')) assert.ok(dict[k].includes('ScrutifAI'), `${lang}: ${k}`)
      assert.doesNotMatch(dict[k], /docker|npx|MCP/i, `${lang}: ${k}`)
      assert.notEqual(dict[k], k, `${lang}: ${k}`)
    }
  })
}
