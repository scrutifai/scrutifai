import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import type { PcRequest } from './localAgents.ts'
import {
  BASIC_CARD,
  BASIC_SAYS,
  BUILDING_NOW,
  COMMUNITY_HEAD,
  COMMUNITY_LEAVES,
  KEEP,
  LONG_NOTE,
  POLL_MS,
  REASONS,
  SET_KIND,
  STATUS_KIND,
  askPrograms,
  cardDismissed,
  communityPrograms,
  dismissCard,
  groupsOf,
  leavesCommunity,
  ownPrograms,
  picksOf,
  reasonLine,
  recommendedNames,
  savePrograms,
  setPayload,
  showBasicCard,
  sizeText,
  statusOf,
  watchBuild,
  type ProgramsStatus,
} from './programs.ts'

// The Programs page (pages/Programs.tsx) and Home's card: what they ask the user's own PC and what they read back.
// The contract is section 4 of reports/T9-image-cli-report.md (K1 `apps_status`, K2 `apps_set`), and the PC's side is
// cli/src/helper_apps.ts. The PC here is a stand-in: nothing in these tests builds or downloads anything.

const read = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf-8')
const noSleep = async () => {}

const pack = (id: string, name: string, category: string, more: Record<string, unknown> = {}) => ({
  id, name, summary: `${name} does things.`, category, size_mb: 0, recommended: false, tested: true, needs: [], chosen: false, installed: false, failed: false, ...more,
})
// As the PC sends it: sorted by category, then name.
const PACKS = [
  pack('blender', 'Blender', '3D, rendering and BIM', { size_mb: 1400, recommended: true, chosen: true, installed: true }),
  pack('freecad', 'FreeCAD', '3D, rendering and BIM', { size_mb: 0, tested: false }),
  pack('gimp', 'GIMP', 'Graphics and photo', { size_mb: 350, recommended: true, chosen: true, failed: true }),
  pack('inkscape', 'Inkscape', 'Graphics and photo', { summary: 'Draw logos and posters.', needs: ['gimp'] }),
]
const RESULT = { available: true, reason: '', choice: 'recommended', image: true, building: null, recommended_mb: 1750, packs: PACKS }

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

test('the two kinds are the contract\'s, and the page\'s constants match the PC\'s own code', () => {
  assert.equal(STATUS_KIND, 'apps_status')
  assert.equal(SET_KIND, 'apps_set')
  const helper = read('../../cli/src/helper_apps.ts')
  assert.ok(helper.includes(`export const APPS_STATUS = '${STATUS_KIND}'`))
  assert.ok(helper.includes(`export const APPS_SET = '${SET_KIND}'`))
  assert.ok(helper.includes(`const KEEP = '${KEEP}'`), 'the sentence about running computers is the PC\'s own')
  assert.equal(POLL_MS, 10_000)
})

test('setPayload: the three shapes apps_set takes, and nothing else', () => {
  assert.deepEqual(setPayload('recommended', ['gimp']), { apps: 'recommended' })
  assert.deepEqual(setPayload('basic', ['gimp']), { apps: 'basic' })
  assert.deepEqual(setPayload('custom', ['gimp', 'blender', 'gimp']), { apps: ['gimp', 'blender'] })
  assert.deepEqual(setPayload('custom', []), { apps: [] }) // the PC reads an empty list as Basic
  // ids only as the PC gave them: anything that is not a plain id is never sent
  assert.deepEqual(setPayload('custom', ['gimp', '../x', 'Blender', '']), { apps: ['gimp'] })
  // 200 at most
  const many = Array.from({ length: 250 }, (_, i) => `p${i}`)
  assert.equal((setPayload('custom', many).apps as string[]).length, 200)
})

test('statusOf reads the PC\'s answer and drops anything that is not a program', () => {
  const s = statusOf(RESULT)!
  assert.deepEqual([s.available, s.reason, s.choice, s.building, s.recommendedMb], [true, '', 'recommended', null, 1750])
  assert.deepEqual(s.programs.map((p) => p.id), ['blender', 'freecad', 'gimp', 'inkscape'])
  assert.deepEqual(s.programs[0], {
    id: 'blender', name: 'Blender', summary: 'Blender does things.', category: '3D, rendering and BIM', sizeMb: 1400,
    recommended: true, tested: true, chosen: true, installed: true, failed: false, community: false, author: '',
  })
  assert.equal(s.programs[1].tested, false)
  assert.equal(s.programs[2].failed, true)
  // not an answer at all
  for (const bad of [null, undefined, 'x', [], {}, { available: 'yes', packs: [] }, { available: true, packs: 'no' }]) assert.equal(statusOf(bad), null)
  // odd entries and odd fields
  const odd = statusOf({
    available: true, choice: 'everything', building: 'yes', recommended_mb: -5,
    packs: [null, 7, { id: 'x' }, { id: '../x', name: 'X' }, { id: 'gimp', name: '  ' }, { id: 'ok', name: 'Ok', size_mb: 'big', category: 9 }, { id: 'ok', name: 'Again' }],
  })!
  assert.deepEqual([odd.reason, odd.choice, odd.building, odd.recommendedMb], ['', null, null, 0])
  assert.deepEqual(odd.programs, [{ id: 'ok', name: 'Ok', summary: '', category: 'Other', sizeMb: 0, recommended: false, tested: true, chosen: false, installed: false, failed: false, community: false, author: '' }])
  // a build under way, with or without a line
  assert.deepEqual(statusOf({ ...RESULT, building: { line: 'Getting Blender, 2 of 8' } })!.building, { line: 'Getting Blender, 2 of 8' })
  assert.deepEqual(statusOf({ ...RESULT, building: {} })!.building, { line: '' })
  assert.equal(statusOf({ ...RESULT, choice: null })!.choice, null)
  assert.equal(statusOf({ ...RESULT, choice: 'custom' })!.choice, 'custom')
})

test('the page takes nothing from the answer but the program list and the choice', () => {
  const s = statusOf({ ...RESULT, image: true, token: 'scr_x', packs: [{ ...PACKS[0], path: 'C:/x', needs: ['a'] }] })!
  assert.deepEqual(Object.keys(s).sort(), ['available', 'building', 'choice', 'programs', 'reason', 'recommendedMb'])
  assert.deepEqual(Object.keys(s.programs[0]).sort(), ['author', 'category', 'chosen', 'community', 'failed', 'id', 'installed', 'name', 'recommended', 'sizeMb', 'summary', 'tested'])
})

// ---- programs from the community list (community.ts, pages/Community.tsx) ---------------------------------------------

// As the PC sends a program it downloaded from the community list: in the same list, marked, with who made it.
const TASK = pack('taskwarrior', 'Taskwarrior', 'Business and planning', { community: true, author: 'some-github-login', tested: false, chosen: true, installed: true })
const ZIM = pack('zim', 'Zim', 'Writing', { community: true, author: 'zim-maker' })
const WITH_COMMUNITY = { ...RESULT, choice: 'custom', packs: [...PACKS, TASK, ZIM] }

test('statusOf reads which programs are from the community list and who made them', () => {
  const s = statusOf(WITH_COMMUNITY)!
  assert.deepEqual(s.programs.map((p) => [p.id, p.community, p.author]), [
    ['blender', false, ''], ['freecad', false, ''], ['gimp', false, ''], ['inkscape', false, ''],
    ['taskwarrior', true, 'some-github-login'], ['zim', true, 'zim-maker'],
  ])
  // only `true` marks one, and the author is a plain name of 39 characters at most or nothing
  const odd = (more: Record<string, unknown>) => statusOf({ ...RESULT, packs: [pack('x', 'X', 'C', more)] })!.programs[0]
  for (const community of ['yes', 1, null, undefined, false]) assert.equal(odd({ community }).community, false)
  assert.equal(odd({ community: true, author: 'a'.repeat(39) }).author, 'a'.repeat(39))
  for (const author of ['a'.repeat(40), 'two words', '<b>x</b>', '-dash', 'line\nbreak', '', 7, null, undefined]) assert.equal(odd({ community: true, author }).author, '', String(author))
})

test('community programs are apart from ScrutifAI\'s own, and stay part of what is ticked and sent', () => {
  const s = statusOf(WITH_COMMUNITY)!
  assert.deepEqual(ownPrograms(s.programs).map((p) => p.id), ['blender', 'freecad', 'gimp', 'inkscape'])
  assert.deepEqual(communityPrograms(s.programs).map((p) => p.id), ['taskwarrior', 'zim'])
  // Recommended lists ScrutifAI's own programs only
  assert.deepEqual(recommendedNames(s.programs), ['Blender', 'GIMP'])
  // the installed community program is ticked when the list opens, so Save sends it with the others
  assert.deepEqual(picksOf(s), ['blender', 'gimp', 'taskwarrior'])
  assert.deepEqual(setPayload('custom', picksOf(s)), { apps: ['blender', 'gimp', 'taskwarrior'] })
})

test('leavesCommunity: Recommended and Basic would take an installed community program away, Pick my own would not', () => {
  const s = statusOf(WITH_COMMUNITY)!
  assert.equal(leavesCommunity(s, 'recommended'), true)
  assert.equal(leavesCommunity(s, 'basic'), true)
  assert.equal(leavesCommunity(s, 'custom'), false)
  // nothing from the community is chosen or installed: nothing to say
  assert.equal(leavesCommunity(statusOf({ ...RESULT, packs: [...PACKS, ZIM] })!, 'recommended'), false)
  assert.equal(leavesCommunity(statusOf(RESULT)!, 'basic'), false)
  // installed but no longer chosen still counts until the next set-up
  assert.equal(leavesCommunity(statusOf({ ...RESULT, packs: [{ ...TASK, chosen: false }] })!, 'basic'), true)
})

test('sizeText: a size for people, as the command line writes it, and nothing for a size that was not measured', () => {
  assert.equal(sizeText(0), '')
  assert.equal(sizeText(-3), '')
  assert.equal(sizeText(350), '350 MB')
  assert.equal(sizeText(999), '999 MB')
  assert.equal(sizeText(1400), '1.4 GB')
  assert.equal(sizeText(1750), '1.8 GB')
  assert.equal(sizeText(12400), '12 GB')
  // the same rule as cli/src/packs.ts sizeText
  const cli = read('../../cli/src/packs.ts')
  assert.ok(cli.includes('if (mb < 1000) return `${Math.round(mb)} MB`;'))
  assert.ok(cli.includes('return `${gb >= 10 ? Math.round(gb) : Math.round(gb * 10) / 10} GB`;'))
})

test('recommendedNames: the names Recommended lists', () => {
  assert.deepEqual(recommendedNames(statusOf(RESULT)!.programs), ['Blender', 'GIMP'])
})

test('picksOf: what is ticked when the list opens is what the status says is chosen, a needed program included', () => {
  // Inkscape is chosen and needs GIMP: the PC says both are chosen, so both are ticked
  const s = statusOf({ ...RESULT, choice: 'custom', packs: [PACKS[0], PACKS[1], { ...PACKS[2], chosen: true }, { ...PACKS[3], chosen: true }] })!
  assert.deepEqual(picksOf(s), ['blender', 'gimp', 'inkscape'])
  assert.deepEqual(picksOf(statusOf({ ...RESULT, packs: PACKS.map((p) => ({ ...p, chosen: false })) })!), [])
})

test('groupsOf: the programs by category in the PC\'s order, and a search over name and summary', () => {
  const programs = statusOf(RESULT)!.programs
  assert.deepEqual(groupsOf(programs, '').map((g) => [g.category, g.programs.map((p) => p.id)]), [
    ['3D, rendering and BIM', ['blender', 'freecad']],
    ['Graphics and photo', ['gimp', 'inkscape']],
  ])
  assert.deepEqual(groupsOf(programs, '  GIM ').map((g) => [g.category, g.programs.map((p) => p.id)]), [['Graphics and photo', ['gimp']]])
  // the summary is searched too, every word must be there, in any order
  assert.deepEqual(groupsOf(programs, 'posters logos').flatMap((g) => g.programs.map((p) => p.id)), ['inkscape'])
  assert.deepEqual(groupsOf(programs, 'does things').flatMap((g) => g.programs.map((p) => p.id)), ['blender', 'freecad', 'gimp'])
  assert.deepEqual(groupsOf(programs, 'nothing like this'), [])
  // the category is not searched: "photo" is in no name and no summary
  assert.deepEqual(groupsOf(programs, 'photo'), [])
})

test('reasonLine: the three fixed sentences, without a command where the person started ScrutifAI from an icon', () => {
  const cliImage = read('../../cli/src/image.ts')
  const cliLocal = read('../../cli/src/local.ts')
  const cliApps = read('../../cli/src/apps.ts')
  // 1. no list: as it is (it names no command)
  assert.ok(cliImage.includes(`noList: '${REASONS.noList}'`))
  assert.deepEqual(reasonLine(REASONS.noList), { text: REASONS.noList })
  // 2. not set up
  assert.ok(cliLocal.includes(`export const NOT_SET_UP = '${REASONS.notSetUp}'`))
  // the sentence of today's tool, and the one of a tool from before the command was named `start`
  for (const said of ['ScrutifAI is not set up on this PC. Start it with: npx scrutifai start', 'ScrutifAI is not set up on this PC. Start it with: npx scrutifai up']) {
    assert.deepEqual(reasonLine(said), {
      text: 'ScrutifAI is not set up on this PC. Open ScrutifAI from its icon on the desktop, then try again.',
    })
  }
  // 3. a set of programs of its own: the name is kept, the command is left out
  assert.ok(cliApps.includes('ownImage: (image: string) => `This install uses a set of programs of its own (${image}), so they are not chosen here. To choose them here, start it with: npx scrutifai start --apps recommended`'))
  for (const name of ['start', 'up']) {
    assert.deepEqual(reasonLine(`This install uses a set of programs of its own (my-desktop:dev), so they are not chosen here. To choose them here, start it with: npx scrutifai ${name} --apps recommended`), {
      text: 'This install uses a set of programs of its own ({name}), so they are not chosen here.',
      vars: { name: 'my-desktop:dev' },
    })
  }
  // anything else is shown as it came: no free text is taken apart
  for (const other of ['Something new. Run: npx scrutifai start', 'This install uses a set of programs of its own (x), so there.', '']) assert.deepEqual(reasonLine(other), { text: other })
  for (const s of Object.values(REASONS)) assert.equal(typeof s, 'string')
})

test('askPrograms sends apps_status with an empty payload and gives the status', async () => {
  const pc = fakePc(() => [{ status: 'running' }, { status: 'done', result: RESULT }])
  const seen: string[] = []
  const end = await askPrograms(pc.api, { sleep: noSleep, onUpdate: (r) => seen.push(r.status) })
  assert.deepEqual(pc.calls[0], { method: 'POST', path: '/local/requests', body: { kind: 'apps_status', payload: {} } })
  assert.equal(end.status?.programs.length, 4)
  assert.deepEqual([end.line, end.failed], ['', false])
  assert.deepEqual(seen, ['running', 'done'])
})

test('askPrograms: when the PC does not answer, the page says what the agents box says', async () => {
  const notOpen = "ScrutifAI's window on this PC is not open. Start ScrutifAI again, keep its window open, then try again."
  assert.deepEqual(await askPrograms(fakePc(() => [{ status: 'failed', message: notOpen }]).api, { sleep: noSleep }), { status: null, line: notOpen, failed: true })
  // an older ScrutifAI on the PC does not know the request
  const old = 'This version of ScrutifAI on your PC cannot do that. Update ScrutifAI and try again.'
  assert.equal((await askPrograms(fakePc(() => [{ status: 'failed', message: old }]).api, { sleep: noSleep })).line, old)
  assert.deepEqual(await askPrograms(fakePc(() => [{ status: 'failed' }]).api, { sleep: noSleep }), { status: null, line: 'That did not work. Try again.', failed: true })
  assert.deepEqual(await askPrograms(fakePc(() => [], { fail: new Error('Not Found') }).api, { sleep: noSleep }), { status: null, line: 'Not Found', failed: true })
  // an answer that is no status
  assert.deepEqual(await askPrograms(fakePc(() => [{ status: 'done', result: { hello: 1 } }]).api, { sleep: noSleep }), { status: null, line: 'That did not work. Try again.', failed: true })
  // the page was left
  const gone = { aborted: false }
  assert.deepEqual(await askPrograms(fakePc(() => [{ status: 'queued' }]).api, { signal: gone, sleep: async () => { gone.aborted = true } }), { status: null, line: '', failed: false })
})

test('savePrograms sends apps_set, shows each line the PC says, and ends with its last message', async () => {
  const done = 'Your computers have the programs you chose. Computers that are running now keep the programs they started with.'
  const pc = fakePc(() => [
    { status: 'queued' },
    { status: 'running', message: 'Setting up 2 programs for your computers, about 1.8 GB on your disk. This is done once. It downloads a lot and can take a long time.' },
    { status: 'running', message: 'Getting Blender, 1 of 2' },
    { status: 'running', message: 'Getting Blender, 1 of 2. Still working: 5 minutes on this step.' },
    { status: 'running', message: 'Finishing up.' },
    { status: 'done', message: done, result: { choice: 'custom', installed: ['blender', 'gimp'], failed: [], built: true } },
  ])
  const lines: string[] = []
  const end = await savePrograms(pc.api, setPayload('custom', ['blender', 'gimp']), { sleep: noSleep, onLine: (l) => lines.push(l) })
  assert.deepEqual(pc.calls[0], { method: 'POST', path: '/local/requests', body: { kind: 'apps_set', payload: { apps: ['blender', 'gimp'] } } })
  assert.deepEqual(lines, [
    'Asking this PC…',
    'Setting up 2 programs for your computers, about 1.8 GB on your disk. This is done once. It downloads a lot and can take a long time.',
    'Getting Blender, 1 of 2',
    'Getting Blender, 1 of 2. Still working: 5 minutes on this step.',
    'Finishing up.',
  ])
  assert.deepEqual(end, { line: done, failed: false })
  // one request, and only one
  assert.equal(pc.posts().length, 1)
})

test('savePrograms: a failure shows the PC\'s message as it is', async () => {
  for (const message of [
    'Docker is not running on this PC, so the programs cannot be set up.',
    'ScrutifAI does not know that program.',
    'The programs for your computers are being set up in another window. Wait until that is done, then try again.',
    'The programs for your computers could not be set up. Docker said: no space left on device',
  ]) {
    assert.deepEqual(await savePrograms(fakePc(() => [{ status: 'failed', message }]).api, { apps: 'basic' }, { sleep: noSleep }), { line: message, failed: true })
  }
  // some programs failed: the request is done, and the message says which
  const partly = 'GIMP could not be installed. The other programs are ready. Computers that are running now keep the programs they started with.'
  assert.deepEqual(await savePrograms(fakePc(() => [{ status: 'done', message: partly }]).api, { apps: 'recommended' }, { sleep: noSleep }), { line: partly, failed: false })
  // no words, a request the server does not take, a page that was left
  assert.deepEqual(await savePrograms(fakePc(() => [{ status: 'failed' }]).api, { apps: 'basic' }, { sleep: noSleep }), { line: 'That did not work. Try again.', failed: true })
  assert.deepEqual(await savePrograms(fakePc(() => [{ status: 'done' }]).api, { apps: 'basic' }, { sleep: noSleep }), { line: 'Done.', failed: false })
  assert.deepEqual(await savePrograms(fakePc(() => [], { fail: new Error('Not Found') }).api, { apps: 'basic' }, { sleep: noSleep }), { line: 'Not Found', failed: true })
  const gone = { aborted: false }
  assert.equal(await savePrograms(fakePc(() => [{ status: 'running' }]).api, { apps: 'basic' }, { signal: gone, sleep: async () => { gone.aborted = true } }), null)
})

test('watchBuild: a build that was under way when the page opened is followed by asking the status, never by a second apps_set', async () => {
  const building = (line: string) => ({ status: 'done' as const, result: { ...RESULT, building: { line } } })
  const pc = fakePc((_kind, _payload, n) => [n === 0 ? building('Getting GIMP, 2 of 2') : n === 1 ? building('Finishing up.') : { status: 'done', result: RESULT }])
  const waits: number[] = []
  const lines: string[] = []
  const end = await watchBuild(pc.api, { sleep: async (ms) => { if (ms === POLL_MS) waits.push(ms) }, onStatus: (s) => lines.push(s.building?.line ?? '') })
  assert.deepEqual(lines, ['Getting GIMP, 2 of 2', 'Finishing up.'])
  assert.deepEqual(waits, [10_000, 10_000, 10_000])
  assert.equal(end.status?.building, null)
  assert.deepEqual(pc.posts(), Array(3).fill({ kind: 'apps_status', payload: {} }))
})

test('watchBuild stops when the PC stops answering, and when the page is left', async () => {
  const stopped = await watchBuild(fakePc(() => [{ status: 'failed', message: 'x' }]).api, { sleep: noSleep })
  assert.deepEqual(stopped, { status: null, line: 'x', failed: true })
  const gone = { aborted: false }
  const pc = fakePc(() => [{ status: 'done', result: { ...RESULT, building: { line: 'a' } } }])
  let n = 0
  const left = await watchBuild(pc.api, { signal: gone, sleep: async (ms) => { if (ms === POLL_MS && ++n === 2) gone.aborted = true } })
  assert.deepEqual(left, { status: null, line: '', failed: false })
  assert.equal(pc.posts().length, 1)
})

// ---- Home's card ------------------------------------------------------------------------------------------------------

const status = (over: Partial<ProgramsStatus>): ProgramsStatus => ({ ...statusOf(RESULT)!, ...over })

test('showBasicCard: the basic programs are chosen, they can be changed here, nothing is being set up, and it was not put away', () => {
  assert.equal(showBasicCard(status({ choice: 'basic' }), false), true)
  assert.equal(showBasicCard(status({ choice: 'basic' }), true), false)
  assert.equal(showBasicCard(status({ choice: 'recommended' }), false), false)
  assert.equal(showBasicCard(status({ choice: 'custom' }), false), false)
  assert.equal(showBasicCard(status({ choice: null }), false), false)
  assert.equal(showBasicCard(status({ choice: 'basic', available: false, reason: 'x' }), false), false)
  assert.equal(showBasicCard(status({ choice: 'basic', building: { line: '' } }), false), false)
  assert.equal(showBasicCard(null, false), false)
  assert.equal(BASIC_CARD, 'Your computers have the basic programs. Add Blender, GIMP and more.')
})

test('the card is put away for good in this browser, and storage that is not there never breaks the page', () => {
  const kept = new Map<string, string>()
  const store = { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v) }
  assert.equal(cardDismissed(store), false)
  dismissCard(store)
  assert.equal(cardDismissed(store), true)
  assert.deepEqual([...kept], [['scrutifai_programs_card', 'hidden']])
  const broken = { getItem: () => { throw new Error('no') }, setItem: () => { throw new Error('no') } }
  assert.equal(cardDismissed(broken), false)
  dismissCard(broken)
})

// ---- the page, the card and the links ---------------------------------------------------------------------------------

const PAGE = read('./pages/Programs.tsx')
const CARD = read('./components/o1/ProgramsCard.tsx')

test('the page asks the PC on load, follows a build that is under way, and sends one apps_set from one button', () => {
  assert.match(PAGE, /askPrograms\(api, /)
  assert.match(PAGE, /watchBuild\(api, /)
  assert.match(PAGE, /savePrograms\(api, setPayload\(choice, picks\), /)
  assert.equal(PAGE.split('savePrograms(').length - 1, 1)
  // the controls are off while the PC works, and while a build from before is under way
  assert.match(PAGE, /const busy = saving \|\| Boolean\(status\?\.building\)/)
  assert.ok(PAGE.split('disabled={busy}').length - 1 >= 4, 'the choices, the search, the ticks and the button')
  // after a save the status is read again. A save that did not work leaves the choice and the ticks as they were
  assert.match(PAGE, /setSaving\(false\)\s*void load\(end\.failed\)/)
  assert.match(PAGE, /setStatus\(s\)\s*if \(keep\) return\s*setChoice\(s\.choice \?\? 'recommended'\)\s*setPicks\(picksOf\(s\)\)/)
  // the sentence about running computers is always next to the button, and the long-wait note while it runs
  assert.match(PAGE, /<p className="pr-muted">\{t\(KEEP\)\}<\/p>/)
  assert.match(PAGE, /\{busy && <p className="pr-muted">\{t\(LONG_NOTE\)\}<\/p>\}/)
  // not available: the reason and no controls
  assert.match(PAGE, /!status\.available \? \(\s*<p className="pr-note">\{t\(reason\.text, reason\.vars\)\}<\/p>\s*\) : \(/)
  // a size, a mark or a state only when the status says so
  assert.match(PAGE, /status\.recommendedMb > 0 &&/)
  assert.match(PAGE, /\{!p\.tested && /)
  assert.match(PAGE, /p\.installed \? /)
  assert.match(PAGE, /p\.failed \? /)
})

test('Pick my own lists community programs under a heading of their own, still ticked, and the page links to the community list', () => {
  // ScrutifAI's own programs by category, then the community ones under one heading that says nobody checked them
  assert.match(PAGE, /groupsOf\(ownPrograms\(status\.programs\), query\)/)
  assert.match(PAGE, /groupsOf\(communityPrograms\(status\.programs\), query\)/)
  assert.match(PAGE, /community\.length > 0 && \(\s*<div className="pr-panel">\s*<p className="o1-label">\{t\(COMMUNITY_HEAD\)\}<\/p>\s*<ul className="pr-list">\{community\.map\(row\)\}<\/ul>/)
  assert.equal(COMMUNITY_HEAD, 'Community programs (not checked for safety by ScrutifAI)')
  // one kind of row for both: the same tick box, so what is ticked is what is sent
  assert.equal(PAGE.split('type="checkbox"').length - 1, 1)
  assert.match(PAGE, /checked=\{picks\.includes\(p\.id\)\} disabled=\{busy\} onChange=\{\(\) => tick\(p\.id\)\}/)
  assert.match(PAGE, /\{p\.community && p\.author && <small>\{t\('by \{author\}', \{ author: p\.author \}\)\}<\/small>\}/)
  // nothing matches only when neither group has a match
  assert.match(PAGE, /groups\.length === 0 && community\.length === 0 && /)
  // Recommended and Basic say that saving takes the community programs away
  assert.match(PAGE, /\{leavesCommunity\(status, choice\) && <p className="pr-note">\{t\(COMMUNITY_LEAVES\)\}<\/p>\}/)
  // under the lead: where more programs are
  assert.match(PAGE, /\{t\('Looking for more\?'\)\} <a href="\/community">\{t\('See the programs made by the community\.'\)\}<\/a>/)
})

test('the page is only on the user\'s own PC in the open edition: its route, its entry in the bar, and Home\'s card', () => {
  const nav = read('./lib/coreNav.ts')
  assert.match(nav, /\{ to: '\/programs', label: 'Programs' \}/)
  assert.match(nav, /export const PC_ONLY: readonly string\[\] = \['\/programs'\]/)
  const app = read('./App.tsx')
  assert.match(app, /const thisPc = onThisPc\(OPEN_EDITION, signedIn, location\.origin\)/)
  assert.match(app, /isOpenPage\(addon, path, thisPc\)/)
  assert.match(app, /path === '\/programs' \? \(\s*<Programs \/>/)
  assert.match(read('./components/o1/AppNav.tsx'), /navItems\(addon, openOnThisPc\(OPEN_EDITION, location\.origin\)\)/)
  // Home asks only after this PC has answered the Start a team box, once, and never when the card was put away
  const home = read('./pages/Home.tsx')
  assert.match(home, /\{OPEN_EDITION && <ProgramsCard ask=\{pcAnswers\} \/>\}/)
  assert.match(CARD, /if \(!ask \|\| asked\.current \|\| cardDismissed\(\)\) return/)
  assert.equal(CARD.split('askPrograms(').length - 1, 1)
  assert.ok(!/watchBuild|setInterval|setTimeout/.test(CARD), 'no polling on Home')
  assert.match(CARD, /showBasicCard\(status, hidden\)/)
  assert.match(CARD, /<a className="o1-btn o1-btn-primary o1-btn-sm" href="\/programs">/)
  assert.match(CARD, /dismissCard\(\)/)
  // the Start a team box says whether this PC answered
  assert.match(read('./components/o1/StartTeam.tsx'), /onAgents\?\.\(list\.length, answered\)/)
})

// ---- every sentence is shown through t() and translated ----------------------------------------------------------------

const OWN = [
  'Programs',
  'Programs on your computers',
  'Choose the programs your computers start with.',
  'Recommended',
  'about {size}',
  'A browser, LibreOffice, Python and the everyday tools only',
  'Pick my own',
  'Search programs',
  'No program matches your search.',
  'Not tested yet, it may fail',
  'Installed',
  'Could not be installed last time',
  'Save and set up',
  'Setting up…',
  'This downloads a lot and can take a long time. You can leave this page open.',
  'Computers that are running now keep the programs they started with.',
  'The programs are being set up now.',
  'This copy of ScrutifAI has no list of programs for the computers. Install ScrutifAI again.',
  'ScrutifAI is not set up on this PC. Open ScrutifAI from its icon on the desktop, then try again.',
  'This install uses a set of programs of its own ({name}), so they are not chosen here.',
  'Your computers have the basic programs. Add Blender, GIMP and more.',
  'Choose programs',
  'Do not show this again',
  'Community programs (not checked for safety by ScrutifAI)',
  'This choice has no community programs. Saving it takes away the ones you installed.',
  'by {author}',
  'Looking for more?',
  'See the programs made by the community.',
]
const SHARED = ['Basic', 'Try again', 'Asking this PC…', 'That did not work. Try again.', 'Working on this PC…', 'Done.']
const STRINGS = [...OWN, ...SHARED]
const SOURCES = [PAGE, CARD, read('./programs.ts'), read('./localAgents.ts'), read('./lib/coreNav.ts')]

test('every sentence in the list is on the page, on the card or in the logic files', () => {
  const inSource = (s: string) => SOURCES.some((src) => src.includes(`'${s.replace(/'/g, "\\'")}'`))
  assert.deepEqual(STRINGS.filter((s) => !inSource(s)), [])
  for (const s of [KEEP, LONG_NOTE, BASIC_SAYS, BUILDING_NOW, BASIC_CARD, REASONS.noList, COMMUNITY_HEAD, COMMUNITY_LEAVES]) assert.ok(OWN.includes(s), s)
})

test('every sentence the page and the card show through t() is in the list, so it is translated', () => {
  const shown = [...`${PAGE}\n${CARD}`.matchAll(/\bt\(\s*'((?:[^'\\]|\\.)*)'/g)].map((m) => m[1].replace(/\\'/g, "'"))
  assert.ok(shown.length >= 12)
  assert.deepEqual(shown.filter((s) => !STRINGS.includes(s)), [])
  // the PC's lines, names and categories are shown as the agents box shows the PC's lines: through t()
  assert.match(PAGE, /\{t\(line\)\}/)
})

test('the page\'s own words are plain: none of the words a person should not need', () => {
  for (const s of OWN) assert.doesNotMatch(s, /\bpacks?\b|image|container|helper|docker|npx|MCP|CLI|config|[—;]/i, s)
})

for (const lang of ['ar-PS', 'ar-SD', 'so', 'tr', 'ur']) {
  test(`${lang} translates every sentence of the Programs page and the Home card and keeps its placeholders`, () => {
    const dict = JSON.parse(read(`./locales/${lang}.json`)) as Record<string, string>
    assert.deepEqual(STRINGS.filter((k) => !dict[k]?.trim()), [])
    assert.deepEqual(STRINGS.filter((k) => (k.match(/\{\w+\}/g) ?? []).some((v) => !dict[k].includes(v))), [])
    for (const k of OWN) {
      for (const name of ['ScrutifAI', 'LibreOffice', 'Python', 'Blender', 'GIMP']) if (k.includes(name)) assert.ok(dict[k].includes(name), `${lang}: ${k}`)
      assert.doesNotMatch(dict[k], /docker|npx|MCP/i, `${lang}: ${k}`)
    }
  })
}
