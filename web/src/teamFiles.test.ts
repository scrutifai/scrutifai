import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { TEAM_STRINGS, type TeamMember } from './team.ts'
import {
  ADD_BATCH, DOWNLOAD_STARTED, PLAIN_REASONS, STARTED_SHOWN_MS, addedLine, canSaveNow, checkLink, copiedFiles, copySummary, downloadNote, droppedFiles, shownPath, teamUploadPath,
  uploadTarget,
  type DropEntry,
} from './teamFiles.ts'

// Files in and out of a live team (docs/superpowers/plans/ws-j-report.md): Add files / Add folder / drops in the chat,
// and Save files now in the Files view.
const member = (label: string, status = 'running', extra: Partial<TeamMember> = {}): TeamMember => ({
  label, role: label === 'Lead' ? 'lead' : label.startsWith('L') && !label.includes('·') ? 'sublead' : 'worker', run_id: `r-${label}`,
  status, activity: 'quiet', ...extra,
})
const TEAM = '0123abcd-ffff-4444-8888-000000000000'

test('added files go under teams/<first 8 of the team id>/, keeping a folder and never leaving it', () => {
  assert.equal(teamUploadPath(TEAM, { name: 'a.zip' }), 'teams/0123abcd/a.zip')
  assert.equal(teamUploadPath(TEAM, { name: 'x.png', webkitRelativePath: 'Renders/day 1/x.png' }), 'teams/0123abcd/Renders/day 1/x.png')
  assert.equal(teamUploadPath(TEAM, { name: 'x.png' }, 'Drop/sub/x.png'), 'teams/0123abcd/Drop/sub/x.png') // a dropped folder
  assert.equal(teamUploadPath(TEAM, { name: 'x' }, '/../../etc/./x'), 'teams/0123abcd/etc/x')
  assert.equal(teamUploadPath(TEAM, { name: 'y' }, 'a\\b\\y'), 'teams/0123abcd/a/b/y')
  assert.equal(teamUploadPath(TEAM, { name: '..' }), 'teams/0123abcd/file')
  assert.equal(shownPath('teams/0123abcd/Renders/x.png'), 'Renders/x.png')
  assert.equal(shownPath('other/x.png'), 'other/x.png')
})

test('the files go to the open tab member when it runs, to the main Lead on a channel tab', () => {
  const team = [member('Lead'), member('W1'), member('W2', 'done'), member('L1'), member('L1·W1', 'user_control')]
  assert.equal(uploadTarget(team, '#team')?.label, 'Lead')
  assert.equal(uploadTarget(team, '#L1')?.label, 'Lead')
  assert.equal(uploadTarget(team, 'W1')?.label, 'W1')
  assert.equal(uploadTarget(team, 'L1·W1')?.label, 'L1·W1') // the owner controls its desktop: it still takes files
  assert.equal(uploadTarget(team, 'W2'), null) // stopped
  assert.equal(uploadTarget([member('Lead', 'starting')], '#team'), null)
  assert.equal(uploadTarget(team, 'W9'), null)
})

test('the status line names a few files and counts many', () => {
  assert.deepEqual(addedLine('Lead', ['teams/0123abcd/a.zip', 'teams/0123abcd/b/c.txt']), ['Added to {name}: {names}', { name: 'Lead', names: 'a.zip, b/c.txt' }])
  assert.deepEqual(addedLine('W1', ['a', 'b', 'c', 'd']), ['Added {n} files to {name}', { n: 4, name: 'W1' }])
  assert.equal(ADD_BATCH, 20)
})

// A fake FileSystemEntry tree: folders hand out their entries in batches, then an empty one.
function fileEntry(path: string): DropEntry {
  const name = path.split('/').pop()!
  return { isFile: true, isDirectory: false, name, fullPath: `/${path}`, file: (ok) => ok({ name } as File) }
}
function dirEntry(path: string, children: DropEntry[], batch = 2): DropEntry {
  return {
    isFile: false, isDirectory: true, name: path.split('/').pop()!, fullPath: `/${path}`,
    createReader: () => {
      let at = 0
      return {
        readEntries: (ok) => {
          const part = children.slice(at, at + batch)
          at += batch
          ok(part)
        },
      }
    },
  }
}

test('a dropped folder is walked to its files, each with its path inside the drop', async () => {
  const drop = [
    fileEntry('notes.txt'),
    dirEntry('Renders', [fileEntry('Renders/a.png'), fileEntry('Renders/b.png'), dirEntry('Renders/day2', [fileEntry('Renders/day2/c.png')])]),
  ]
  const got = await droppedFiles(drop)
  assert.deepEqual(got.map((g) => g.rel), ['notes.txt', 'Renders/a.png', 'Renders/b.png', 'Renders/day2/c.png'])
  assert.equal(got[3].file.name, 'c.png')
  assert.equal((await droppedFiles(drop, 2)).length, 2) // a huge drop stops at the limit
})

const copy = (state: string, ts: string | null, error: string | null = null) => ({ state, ts, error })

test('Save files now in one line: saving, the newest saved time, or failed', () => {
  assert.deepEqual(copySummary([member('Lead')]), { state: 'none', ts: null, error: null })
  const saving = [member('Lead', 'running', { copy: copy('saved', '2026-12-20T10:00:00Z') }), member('W1', 'running', { copy: copy('saving', '2026-12-20T10:05:00Z') })]
  assert.equal(copySummary(saving).state, 'saving')
  const saved = [
    member('Lead', 'running', { copy: copy('saved', '2026-12-20T10:00:00Z') }),
    member('W1', 'running', { copy: copy('saved', '2026-12-20T10:02:00Z') }),
    member('W2', 'running', { copy: copy('failed', '2026-12-20T10:01:00Z', 'disk full') }),
  ]
  assert.deepEqual(copySummary(saved), { state: 'saved', ts: '2026-12-20T10:02:00Z', error: 'disk full' })
  assert.deepEqual(copySummary([member('Lead', 'running', { copy: copy('failed', null, 'boom') })]), { state: 'failed', ts: null, error: 'boom' })
})

test('Save files now needs a live team, a running computer and no copy going', () => {
  assert.equal(canSaveNow([member('Lead')], false), true)
  assert.equal(canSaveNow([member('Lead')], true), false)
  assert.equal(canSaveNow([member('Lead', 'starting')], false), false)
  assert.equal(canSaveNow([member('Lead', 'running', { copy: copy('saving', null) })], false), false)
  assert.equal(canSaveNow([member('Lead', 'running', { copy: copy('saved', '2026-12-20T10:00:00Z') })], false), true)
  assert.equal(copiedFiles([member('Lead', 'running', { files: { count: 3, bytes: 9 } }), member('W1')]), 3)
})

test('the chat composer has Add files, Add folder and a drop, and the Files view has Save files now', () => {
  const chat = readFileSync(new URL('./components/team/ChatPanel.tsx', import.meta.url), 'utf-8')
  assert.match(chat, /t\('Add files'\)/)
  assert.match(chat, /t\('Add folder'\)/)
  assert.match(chat, /setAttribute\('webkitdirectory', ''\)/)
  assert.match(chat, /onDrop=/)
  assert.match(chat, /uploadFiles\(/) // the shared helper from FileDrop.tsx, not a copy
  const files = readFileSync(new URL('./components/team/FilesPanel.tsx', import.meta.url), 'utf-8')
  assert.match(files, /source\.saveNow\(\)/)
  assert.match(files, /title=\{t\('Saved copy'\)\}/)
})

test('the new strings are in TEAM_STRINGS, so the team locale test covers them', () => {
  for (const k of ['Add files', 'Add folder', 'Save files now', 'Saved copy', 'Failed: {why}']) assert.ok((TEAM_STRINGS as readonly string[]).includes(k), k)
})

// ws-p: a download link that answers an error must show the message, never be saved as a file (docs/superpowers/plans/ws-p-report.md).
test('a download link is opened up to its headers first: a file goes on, an error throws the server message', async () => {
  const signals: AbortSignal[] = []
  const answer = (res: Response) => (async (_u: unknown, init?: RequestInit) => {
    signals.push(init!.signal!)
    return res
  }) as typeof fetch
  await checkLink('/teams/t/get/Lead/x.mp4?sig=1', answer(new Response('bytes', { status: 200 })))
  assert.equal(signals[0].aborted, true) // stopped after the headers: the browser saves it from its own request
  const big = new Response(JSON.stringify({ detail: 'the file could not be copied: boom' }), { status: 502, headers: { 'content-type': 'application/json' } })
  await assert.rejects(checkLink('/x', answer(big)), { message: 'the file could not be copied: boom' })
  await assert.rejects(checkLink('/x', answer(new Response('<html>', { status: 504 }))), { message: '' })
})

// A window with no downloads bar (ScrutifAI's own window, opened by the start command) gives no sign that a download
// began. The page says it itself, and says where the file goes.
test('on the person\'s own PC a download that began says so and where to look; a failed one says why, in red', () => {
  assert.equal(downloadNote('idle', '', true), null)
  assert.equal(downloadNote('busy', '', true), null)
  assert.deepEqual(downloadNote('started', '', true), { text: DOWNLOAD_STARTED, translate: true, bad: false, place: 'over' })
  assert.match(DOWNLOAD_STARTED, /Downloads folder/)
  // the server's own words are shown as they are, not looked up
  assert.deepEqual(downloadNote('failed', 'the file could not be copied: boom', true), { text: 'the file could not be copied: boom', translate: false, bad: true, place: 'beside' })
  assert.deepEqual(downloadNote('failed', '', true), { text: 'Could not download. Try again.', translate: true, bad: true, place: 'beside' })
  // an old reason is not shown for a download that began
  assert.equal(downloadNote('started', 'old reason', true)?.text, DOWNLOAD_STARTED)
})

test('on our servers nothing changes: a download that began shows no line, and a failed one says why as before', () => {
  assert.equal(downloadNote('started', '', false), null)
  assert.equal(downloadNote('idle', '', false), null)
  assert.deepEqual(downloadNote('failed', 'boom', false), { text: 'boom', translate: false, bad: true, place: 'beside' })
  assert.deepEqual(downloadNote('failed', '', false), { text: 'Could not download. Try again.', translate: true, bad: true, place: 'beside' })
})

test('the download line is in TEAM_STRINGS and in every language file, and the button shows it', () => {
  assert.ok((TEAM_STRINGS as readonly string[]).includes(DOWNLOAD_STARTED))
  for (const lang of ['ar-PS', 'ar-SD', 'so', 'tr', 'ur']) {
    const dict = JSON.parse(readFileSync(new URL(`./locales/${lang}.json`, import.meta.url), 'utf-8')) as Record<string, string>
    assert.ok(dict[DOWNLOAD_STARTED]?.trim(), lang)
  }
  const button = readFileSync(new URL('./components/team/AllFiles.tsx', import.meta.url), 'utf-8')
  assert.match(button, /setState\('started'\)/)
  assert.match(button, /downloadNote\(state, why, openOnThisPc\(OPEN_EDITION, location\.origin\)\)/) // the sign More computers uses
  assert.match(button, /role="status"/) // read out by a screen reader when it appears
  // it goes away by itself
  assert.match(button, /setTimeout\(\(\) => setState\('idle'\), STARTED_SHOWN_MS\)/)
  assert.ok(STARTED_SHOWN_MS >= 5000 && STARTED_SHOWN_MS <= 15000)
})

// Seen on a Linux PC, in ScrutifAI's own window (Chromium started with --app=): the line beside the button pushed
// "Download everything" to another row and made a narrow row of the Files panel taller, so for eight seconds the
// buttons were somewhere else, and it was small and grey. So the line for a download that began is drawn over the
// page, at the bottom of the window: nothing in the page moves, and it is plain to see.
test('the line for a download that began is drawn over the page and moves nothing; a failure stays beside its button', () => {
  const button = readFileSync(new URL('./components/team/AllFiles.tsx', import.meta.url), 'utf-8')
  // out of the row: a child of the page's body, not of the row the button is in
  assert.match(button, /note\?\.place === 'over' &&/)
  assert.match(button, /createPortal\(\s*<div className="team-download-said" role="status">[\s\S]*?<\/div>,\s*document\.body,?\s*\)/)
  // the failure line is still in the row, in red
  assert.match(button, /<span className="team-file-note is-bad" role="status">/)
  // the Download button itself has no line of the old kind in its row (Open folder, further down the file, has its own)
  const own = button.slice(button.indexOf('export function DownloadButton('), button.indexOf('// Open folder, on the person'))
  assert.ok(own.length > 500)
  assert.doesNotMatch(own, /is-ok/)
  const css = readFileSync(new URL('./team.css', import.meta.url), 'utf-8')
  const rule = /\.team-download-said \{([^}]*)\}/.exec(css)?.[1] ?? ''
  assert.match(rule, /position: fixed/) // over the page: it takes no room in it
  assert.match(rule, /bottom: /)
  assert.match(rule, /pointer-events: none/) // never in the way of a press
  assert.match(rule, /max-width: calc\(100vw - 32px\)/) // a narrow window shows it whole, on more lines
  assert.doesNotMatch(rule, /var\(--tp-/) // it is outside the team page, where the page's own colours are not set
  // big enough to read: the row's own notes are 11px
  assert.ok(Number(/font-size: (\d+)px/.exec(rule)?.[1]) >= 14)
})

// Seen after an unclean stop: "Download everything" answered the server's raw line "no saved files here".
test('a reason of the server that a person can meet is said in plain words, in every language', () => {
  assert.deepEqual(downloadNote('failed', 'no saved files here', true), {
    text: 'There are no saved files to download here.', translate: true, bad: true, place: 'beside',
  })
  assert.deepEqual(downloadNote('failed', 'file not found', false), {
    text: 'This file is not saved.', translate: true, bad: true, place: 'beside',
  })
  assert.equal(downloadNote('started', 'no saved files here', true)?.text, DOWNLOAD_STARTED)
  // the server still says exactly these
  const server = readFileSync(new URL('../../api/team_results.py', import.meta.url), 'utf-8') + readFileSync(new URL('../../api/teams.py', import.meta.url), 'utf-8')
  for (const [raw, plain] of Object.entries(PLAIN_REASONS)) {
    assert.ok(server.includes(`"${raw}"`), raw)
    assert.ok((TEAM_STRINGS as readonly string[]).includes(plain), plain)
    for (const lang of ['ar-PS', 'ar-SD', 'so', 'tr', 'ur']) {
      const dict = JSON.parse(readFileSync(new URL(`./locales/${lang}.json`, import.meta.url), 'utf-8')) as Record<string, string>
      assert.ok(dict[plain]?.trim(), `${lang}: ${plain}`)
    }
  }
})
