import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  FOLDER_KIND, FOLDER_STRINGS, NO_PROGRAM_MS, SAY, clearsItself, endLines, folderOffered, openFolder, stepLine, stepOf,
  type FolderEnd, type FolderStep,
} from './openFolder.ts'
import type { PcRequest } from './localAgents.ts'
import { TEAM_STRINGS } from './team.ts'

const read = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf-8')

type Answer = Partial<PcRequest> | Error
// A fake server. `reads` are the answers GET /local/requests/{id} gives, in order (the last one repeats); `stop` is
// what POST /local/requests/{id}/stop answers.
function fakeApi(reads: Answer[], opts: { post?: Error; stop?: Answer } = {}) {
  const calls: { method: string; path: string; body?: unknown }[] = []
  let i = 0
  const full = (a: Partial<PcRequest>): PcRequest => ({ id: 'r1', kind: FOLDER_KIND, status: 'queued', message: '', result: null, ...a })
  const api = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    calls.push({ method, path, body })
    if (method === 'POST' && path === '/local/requests') {
      if (opts.post) throw opts.post
      return { id: 'r1' } as T
    }
    if (method === 'POST') {
      const a = opts.stop ?? { status: 'failed', message: 'Stopped.' }
      if (a instanceof Error) throw a
      return full(a) as T
    }
    const a = reads[Math.min(i++, reads.length - 1)]
    if (a instanceof Error) throw a
    return full(a) as T
  }
  return { api, calls }
}

// A clock the test moves: every wait of the page adds its length.
function clock() {
  let at = 0
  return { now: () => at, sleep: async (ms: number) => void (at += ms) }
}

const stops = (calls: { method: string; path: string }[]) => calls.filter((c) => c.method === 'POST' && c.path.endsWith('/stop'))

test('the button is offered only in the open edition at an address of the person\'s own PC', () => {
  assert.equal(folderOffered(true, 'http://127.0.0.1:8642'), true)
  assert.equal(folderOffered(true, 'http://localhost:8642/teams/1'), true)
  assert.equal(folderOffered(true, 'http://[::1]:8642'), true)
  // ScrutifAI's servers: never
  assert.equal(folderOffered(false, 'https://app.scrutifai.com'), false)
  assert.equal(folderOffered(false, 'http://127.0.0.1:8642'), false)
  // the open edition on a server of the person's own, reached from another PC: the copy would land on the server
  assert.equal(folderOffered(true, 'https://files.example.org'), false)
  assert.equal(folderOffered(true, 'http://192.168.1.20:8642'), false)
})

test('a press sends ids only: the team, the scope, and big when the person said yes', async () => {
  const c = clock()
  const a = fakeApi([{ status: 'done', result: { folder: 'ScrutifAI/Grants', files: 3, copied: 3, there: 0, kept: 0, failed: 0, opened: true } }])
  const end = await openFolder(a.api, 'team-1', 'Lead/drafts', c)
  assert.deepEqual(a.calls[0], { method: 'POST', path: '/local/requests', body: { kind: 'open_folder', payload: { team: 'team-1', scope: 'Lead/drafts' } } })
  assert.deepEqual(end, { kind: 'opened', opened: true, folder: 'ScrutifAI/Grants', copied: 3, there: 0, kept: 0, failed: 0 })

  const b = fakeApi([{ status: 'done', result: { folder: 'ScrutifAI/Grants', opened: true } }])
  await openFolder(b.api, 'team-1', 'all', { ...c, big: true })
  assert.deepEqual(b.calls[0].body, { kind: 'open_folder', payload: { team: 'team-1', scope: 'all', big: true } })
  // no place on the PC is ever named by the page
  for (const call of [...a.calls, ...b.calls]) assert.doesNotMatch(JSON.stringify(call), /[A-Za-z]:\\|\/home\/|\/Users\//)
})

test('the steps are shown while this PC works', async () => {
  const c = clock()
  const steps: FolderStep[] = []
  const a = fakeApi([
    { status: 'queued' },
    { status: 'running', message: 'Looking at the files' },
    { status: 'running', message: 'Copying 120 of 3,400 files' },
    { status: 'done', result: { folder: 'ScrutifAI/Grants', copied: 3400, opened: true } },
  ])
  const end = await openFolder(a.api, 't', 'all', { ...c, onStep: (s) => steps.push(s) })
  assert.equal(end.kind, 'opened')
  assert.deepEqual(steps, [{ step: 'asking' }, { step: 'looking' }, { step: 'copying', done: 120, total: 3400 }])
  assert.equal(stops(a.calls).length, 0)
})

test('nobody on the PC takes the press up: after a few seconds the page takes it back and says so', async () => {
  const c = clock()
  const a = fakeApi([{ status: 'queued' }])
  const end = await openFolder(a.api, 't', 'all', c)
  assert.deepEqual(end, { kind: 'no-program' })
  assert.ok(c.now() >= NO_PROGRAM_MS && c.now() < NO_PROGRAM_MS + 1000, String(c.now()))
  assert.ok(NO_PROGRAM_MS <= 8000) // "within a few seconds"
  // taken back, so a window opened later does not start the copy
  assert.deepEqual(stops(a.calls).map((x) => x.path), ['/local/requests/r1/stop'])
  const shown = endLines(end)
  assert.deepEqual(shown, { lines: [{ text: SAY.noProgram }], bad: true, download: true })
})

test('the PC took the press up in the same moment it was taken back: its end stands', async () => {
  const c = clock()
  const a = fakeApi([{ status: 'queued' }], { stop: { status: 'done', result: { folder: 'ScrutifAI/T', copied: 1, opened: true } } })
  const end = await openFolder(a.api, 't', 'all', c)
  assert.equal(end.kind, 'opened')
})

test('a taking back that fails still ends as no program, never a dead button', async () => {
  const c = clock()
  const a = fakeApi([{ status: 'queued' }], { stop: new Error('offline') })
  assert.deepEqual(await openFolder(a.api, 't', 'all', c), { kind: 'no-program' })
})

test('more than 2 GB: the PC asks first, and the page shows the count and the size', async () => {
  const c = clock()
  const a = fakeApi([{ status: 'done', result: { ask: 'big', files: 5120, bytes: 3 * 1024 ** 3 } }])
  const end = await openFolder(a.api, 't', 'all', c)
  assert.deepEqual(end, { kind: 'ask', files: 5120, bytes: 3 * 1024 ** 3 })
  const shown = endLines(end)
  assert.equal(shown.lines.length, 1)
  assert.equal(shown.lines[0].text, SAY.big)
  assert.equal(shown.lines[0].vars?.n, '5,120')
  assert.match(String(shown.lines[0].vars?.size), /3(\.0)? GB/)
  assert.equal(shown.download, false)
  assert.equal(shown.bad, false)
})

test('Stop: the request is stopped on the server and the page says the copied files stay', async () => {
  const c = clock()
  const stop = { wanted: false }
  const a = fakeApi([{ status: 'running', message: 'Copying 1 of 9 files' }])
  const end = await openFolder(a.api, 't', 'all', { ...c, stop, onStep: () => void (stop.wanted = true) })
  assert.deepEqual(end, { kind: 'stopped' })
  assert.equal(stops(a.calls).length, 1)
  assert.deepEqual(endLines(end), { lines: [{ text: SAY.stopped }], bad: false, download: false })
})

test('Stop while nobody has taken the press up yet works too', async () => {
  const c = clock()
  const a = fakeApi([{ status: 'queued' }])
  const end = await openFolder(a.api, 't', 'all', { ...c, stop: { wanted: true } })
  assert.deepEqual(end, { kind: 'stopped' })
  assert.equal(stops(a.calls).length, 1)
})

test('a request the server shows as stopped reads as stopped, not as a fault', async () => {
  const c = clock()
  const a = fakeApi([{ status: 'failed', message: 'Stopped.' }])
  assert.deepEqual(await openFolder(a.api, 't', 'all', c), { kind: 'stopped' })
})

test('a fault: the PC\'s own sentence is shown as it is, and the download is offered', async () => {
  const c = clock()
  const a = fakeApi([{ status: 'failed', message: 'This team has no saved files yet.' }])
  const end = await openFolder(a.api, 't', 'all', c)
  assert.deepEqual(end, { kind: 'failed', message: 'This team has no saved files yet.' })
  const shown = endLines(end)
  assert.deepEqual(shown.lines, [{ text: 'This team has no saved files yet.', translate: false }, { text: SAY.orDownload }])
  assert.equal(shown.download, true)
  assert.equal(shown.bad, true)
  assert.deepEqual(endLines({ kind: 'failed', message: '' }), { lines: [{ text: SAY.failed }], bad: true, download: true })
})

test('the server cannot be read five times: the page stops asking and offers the download', async () => {
  const c = clock()
  const a = fakeApi([new Error('offline')])
  const end = await openFolder(a.api, 't', 'all', c)
  assert.deepEqual(end, { kind: 'failed', message: '' })
  assert.equal(a.calls.filter((x) => x.method === 'GET').length, 5)
})

test('one failed read is not the end', async () => {
  const c = clock()
  const a = fakeApi([new Error('blip'), { status: 'running', message: 'Looking at the files' }, { status: 'done', result: { folder: 'ScrutifAI/T', opened: true } }])
  assert.equal((await openFolder(a.api, 't', 'all', c)).kind, 'opened')
})

test('a PC that says the same thing for too long: the page takes the request back', async () => {
  const c = clock()
  const a = fakeApi([{ status: 'running', message: 'Copying 5 of 9 files' }])
  const end = await openFolder(a.api, 't', 'all', { ...c, staleMs: 4000 })
  assert.deepEqual(end, { kind: 'failed', message: '' })
  assert.equal(stops(a.calls).length, 1)
})

test('the server will not take the request at all: the press throws, and nothing is asked again', async () => {
  const a = fakeApi([], { post: new Error('Not Found') })
  await assert.rejects(openFolder(a.api, 't', 'all', clock()), /Not Found/)
  assert.equal(a.calls.length, 1)
})

test('the page was left: the asking stops', async () => {
  const c = clock()
  const signal = { aborted: false }
  const a = fakeApi([{ status: 'running', message: 'Looking at the files' }])
  const end = await openFolder(a.api, 't', 'all', { ...c, signal, onStep: (s) => void (s.step === 'looking' && (signal.aborted = true)) })
  assert.deepEqual(end, { kind: 'stopped' })
  assert.equal(a.calls.filter((x) => x.method === 'GET').length, 1)
})

test('stepOf reads the PC\'s line', () => {
  assert.deepEqual(stepOf('Copying 120 of 3,400 files'), { step: 'copying', done: 120, total: 3400 })
  assert.deepEqual(stepOf('Copying 1 of 1 file'), { step: 'copying', done: 1, total: 1 })
  assert.deepEqual(stepOf('Copying 1,234,567 of 2,000,000 files'), { step: 'copying', done: 1234567, total: 2000000 })
  assert.deepEqual(stepOf('Looking at the files'), { step: 'looking' })
  assert.deepEqual(stepOf(''), { step: 'looking' })
})

test('the helper\'s own copying line is the one stepOf reads', () => {
  const src = read('../../cli/src/helper_folder.ts')
  assert.match(src, /`Copying \$\{count\(done\)\} of \$\{files\(total\)\}`/)
  assert.match(src, /const files = \(n: number\) => `\$\{count\(n\)\} file\$\{n === 1 \? '' : 's'\}`/)
})

test('stepLine', () => {
  assert.deepEqual(stepLine({ step: 'asking' }), { text: SAY.asking })
  assert.deepEqual(stepLine({ step: 'looking' }), { text: SAY.looking })
  assert.deepEqual(stepLine({ step: 'copying', done: 1200, total: 3400 }), { text: SAY.copying, vars: { done: '1,200', total: '3,400' } })
})

test('the end of a press that opened the folder', () => {
  const base: FolderEnd = { kind: 'opened', opened: true, folder: 'ScrutifAI/Grants', copied: 3, there: 0, kept: 0, failed: 0 }
  assert.deepEqual(endLines(base), { lines: [{ text: SAY.opened, vars: { folder: 'ScrutifAI/Grants' } }], bad: false, download: false })
  assert.equal(clearsItself(base), true)

  // the folder is there but no window could be opened: the page says where the files are
  const quiet: FolderEnd = { ...base, opened: false }
  assert.equal(endLines(quiet).lines[0].text, SAY.notOpened)
  assert.equal(clearsItself(quiet), false)

  // the person's own changes were kept: said, and the line stays
  const kept: FolderEnd = { ...base, kept: 2 }
  assert.deepEqual(endLines(kept).lines[1], { text: SAY.kept, vars: { n: 2 } })
  assert.equal(endLines(kept).bad, false)
  assert.equal(clearsItself(kept), false)

  const failed: FolderEnd = { ...base, failed: 4 }
  assert.deepEqual(endLines(failed).lines[1], { text: SAY.notCopied, vars: { n: 4 } })
  assert.equal(endLines(failed).bad, true)
  assert.equal(clearsItself(failed), false)
})

test('every text of the button is in TEAM_STRINGS and in all five language files, with its {signs}', () => {
  for (const k of FOLDER_STRINGS) assert.ok((TEAM_STRINGS as readonly string[]).includes(k), k)
  for (const lang of ['tr', 'ur', 'ar-PS', 'ar-SD', 'so']) {
    const dict = JSON.parse(read(`./locales/${lang}.json`)) as Record<string, string>
    for (const k of FOLDER_STRINGS) {
      assert.ok(dict[k]?.trim(), `${lang}: ${k}`)
      for (const sign of k.match(/\{\w+\}/g) ?? []) assert.ok(dict[k].includes(sign), `${lang}: ${k}: ${sign}`)
    }
  }
})

test('the words are plain: no time estimate, no "free", no emoji', () => {
  for (const k of FOLDER_STRINGS) {
    assert.doesNotMatch(k, /\b(free|seconds?|minutes?|hours?)\b/i, k)
    assert.doesNotMatch(k, /\p{Extended_Pictographic}/u, k)
  }
})

test('every zip of the team page has Open folder around it, and single files keep Download', () => {
  const all = read('./components/team/AllFiles.tsx')
  const panel = read('./components/team/FilesPanel.tsx')
  const results = read('./components/team/Results.tsx')
  const view = read('./pages/TeamView.tsx')
  // one folder, one computer
  assert.match(all, /<FolderButton source=\{zip\.source\} scope=\{zip\.req\.kind === 'zip' \? zip\.req\.scope : ''\}/)
  assert.match(all, /<FolderButton source=\{source\} scope=\{zipScope\(m\.label\)\}/)
  // the whole team (the files panel and the stopped team's page) and the team's results
  assert.match(panel, /<FolderButton source=\{source\} scope="all"/)
  assert.match(view, /<FolderButton source=\{source\} scope="all"/)
  assert.match(results, /<FolderButton source=\{source\} scope="results"/)
  assert.equal([all, panel, results, view].join('\n').match(/<FolderButton /g)?.length, 5)
  // the button is drawn only where it is offered, and the zip's own button is what stays otherwise
  assert.match(all, /if \(!source\.folder \|\| !folderOffered\(OPEN_EDITION, location\.origin\)\) return <>\{children\}<\/>/)
  // the zip comes back beside a folder that could not be opened
  assert.match(all, /\{shown\?\.download && children\}/)
})

// Seen on a real install, in a window 1,000 wide: "Opened. The files are in the folder ..." beside "Open folder" of
// the stopped team's first row pushed the button to another row and everything below it down, and in a window 700
// wide the line stood on five lines over the size of a folder's row. So what Open folder says is drawn over the page,
// at the bottom of the window, as the line of a download that began: nothing in the page moves.
test('what Open folder says is drawn over the page, with its buttons, and takes no room in the row', () => {
  const all = read('./components/team/AllFiles.tsx')
  const own = all.slice(all.indexOf('function FolderPress('), all.indexOf('// A tree of files.'))
  assert.ok(own.length > 1500)
  // out of the row: in one holder that is a child of the page's body
  assert.match(own, /createPortal\(\s*<div className=\{`team-folder-said\$\{shown\?\.bad \? ' is-bad' : ''\}`\} role="status">[\s\S]*?<\/div>,\s*folderSaidHolder\(\),?\s*\)/)
  assert.match(all, /function folderSaidHolder\(\): HTMLElement \{[\s\S]*?document\.body\.appendChild\(el\)/)
  // no line and no small button in the row itself
  assert.doesNotMatch(own, /team-file-note/)
  assert.doesNotMatch(own, /team-folder-stop/)
  // in the row: the zip's own button when the folder could not be opened, and Open folder, which never goes away
  const row = own.slice(own.indexOf('folderSaidHolder(),'))
  assert.match(row, /<span className="team-folder-buttons">\s*\{shown\?\.download && children\}\s*<button type="button" className=\{text \? 'team-btn' : 'team-icon-btn'\}/)
  assert.doesNotMatch(row, /end\?\.kind/)
  // Stop while this PC works, Copy and Cancel for the question, Close for a line that does not go away by itself
  const bar = own.slice(own.indexOf('createPortal('), own.indexOf('folderSaidHolder(),'))
  for (const word of ['stop', 'copy', 'cancel', 'close']) assert.match(bar, new RegExp(`\\{t\\(FOLDER_SAY\\.${word}\\)\\}`))
  assert.match(bar, /\{end && end\.kind !== 'ask' && !clearsItself\(end\) && \(/)
  assert.match(own, /\(step \|\| \(shown && !closed\)\) &&/)
  // a press takes away the plain "Opened" lines of the other buttons: four presses do not leave four lines
  assert.match(own, /FOLDER_PRESSED\.dispatchEvent\(new Event\('press'\)\)/)
  assert.match(own, /const tidy = \(\) => setEnd\(\(e\) => \(e && clearsItself\(e\) \? null : e\)\)\s*FOLDER_PRESSED\.addEventListener\('press', tidy\)/)

  const css = read('./team.css')
  const holder = /\.team-folder-said-all \{([^}]*)\}/.exec(css)?.[1] ?? ''
  assert.match(holder, /position: fixed/) // over the page: it takes no room in it
  assert.match(holder, /max-width: calc\(100vw - 32px\)/) // a narrow window shows it whole, on more lines
  assert.match(holder, /pointer-events: none/) // between its lines it is never in the way of a press
  // above the line of a download that began (bottom: 24px), so one does not cover the other
  assert.ok(Number(/bottom: (\d+)px/.exec(holder)?.[1]) >= 80)
  const line = /\.team-folder-said \{([^}]*)\}/.exec(css)?.[1] ?? ''
  assert.match(line, /pointer-events: auto/) // its buttons are pressed
  assert.match(line, /flex-wrap: wrap/)
  assert.ok(Number(/font-size: (\d+)px/.exec(line)?.[1]) >= 14) // big enough to read: the row's own notes are 11px
  for (const rule of css.match(/\.team-folder-said[^{]*\{[^}]*\}/g) ?? []) assert.doesNotMatch(rule, /var\(--tp-/) // outside the team page
  assert.doesNotMatch(css, /team-folder-stop|team-file-note\.is-ok/)
  // the zip's button that comes back and Open folder are one group: side by side, on two lines in a narrow row
  const group = /\.team-folder-buttons \{([^}]*)\}/.exec(css)?.[1] ?? ''
  assert.match(group, /display: inline-flex/)
  assert.match(group, /flex-wrap: wrap/)
  assert.match(group, /justify-content: flex-end/)
})

test('only the real team has the call: the example team of the page has no Open folder', () => {
  const src = read('./components/team/source.ts')
  assert.equal(src.match(/folder: \(scope, opts\) => openFolder\(api, id, scope, opts\)/g)?.length, 1)
  assert.equal(src.match(/^\s*folder\??[:(]/gm)?.length, 2) // the type's line and the real source's line
})
