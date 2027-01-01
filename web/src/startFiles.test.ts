import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  REQUEST_MAX, START_FILES_MAX, START_FILES_STRINGS, addPicked, leftOutLine, newFolder, notAddedLine, pyJsonLength, removePicked,
  sendPicked, sentPaths, tooLong, whyNot, type Picked,
} from './startFiles.ts'

// Files added before a team starts (owner 2026-12-31): chosen or dropped in the Start a team box, listed with their
// size, removable, sent to the owner's Files when Start team is pressed, and named in the start request.
type F = { name: string; size: number; webkitRelativePath?: string }
const f = (name: string, size = 10, webkitRelativePath?: string): F => ({ name, size, webkitRelativePath })
const FOLDER = 'ab12cd34'
const list = (...names: string[]): Picked<F>[] => addPicked<F>([], names.map((n) => ({ file: f(n) })), FOLDER).list
const failure = (status: number, message = '') => Object.assign(new Error(message), { status })

test('a start folder is 8 plain characters, new each time', () => {
  const a = newFolder()
  assert.match(a, /^[0-9a-f]{8}$/)
  assert.notEqual(a, newFolder())
  assert.equal(newFolder((bytes) => bytes.fill(0xab)), 'abababab')
})

test('chosen files are listed with their size, under teams/<folder>/ where a chat drop goes', () => {
  const out = addPicked<F>([], [{ file: f('brief.pdf', 1200) }, { file: f('x.png', 5, 'Renders/day 1/x.png') }, { file: f('s.csv', 7), rel: 'Drop/sub/s.csv' }], FOLDER)
  assert.equal(out.left, 0)
  assert.deepEqual(
    out.list.map((p) => [p.path, p.name, p.size, p.state]),
    [
      ['teams/ab12cd34/brief.pdf', 'brief.pdf', 1200, 'new'],
      ['teams/ab12cd34/Renders/day 1/x.png', 'Renders/day 1/x.png', 5, 'new'],
      ['teams/ab12cd34/Drop/sub/s.csv', 'Drop/sub/s.csv', 7, 'new'],
    ],
  )
  assert.equal(addPicked<F>([], [{ file: f('x'), rel: '/../../etc/./x' }], FOLDER).list[0].path, 'teams/ab12cd34/etc/x') // never outside its folder
})

test('a file chosen again takes the place of the first one and is sent again', () => {
  const first = list('a.txt', 'b.txt').map((p) => ({ ...p, state: 'sent' as const }))
  const out = addPicked<F>(first, [{ file: f('a.txt', 99) }], FOLDER)
  assert.deepEqual(out.list.map((p) => [p.name, p.size, p.state]), [['a.txt', 99, 'new'], ['b.txt', 10, 'sent']])
})

test('a removed file is off the list', () => {
  assert.deepEqual(removePicked(list('a.txt', 'b.txt'), 'teams/ab12cd34/a.txt').map((p) => p.name), ['b.txt'])
  assert.deepEqual(removePicked(list('a.txt'), 'teams/ab12cd34/zzz').map((p) => p.name), ['a.txt'])
})

test('as many files as a computer starts with, and the rest are counted, not taken', () => {
  assert.equal(START_FILES_MAX, 50) // api/routes/runs.py MAX_RUN_FILES
  const many = Array.from({ length: 53 }, (_, i) => ({ file: f(`f${i}.txt`) }))
  const out = addPicked<F>(list('a.txt'), many, FOLDER)
  assert.equal(out.list.length, 50)
  assert.equal(out.left, 4)
  assert.equal(out.list.at(-1)!.name, 'f48.txt')
  assert.deepEqual(leftOutLine(4), { key: 'A team starts with at most {max} files, so {n} were left out. Add them in the chat after the team starts.', vars: { max: 50, n: 4 } })
  assert.equal(leftOutLine(0), null)
  // a file that is already listed is not counted as one more
  assert.equal(addPicked<F>(out.list, [{ file: f('a.txt', 3) }], FOLDER).left, 0)
})

test('pressing Start sends each new file to Files, one after the other, and marks it sent', async () => {
  const calls: string[] = []
  const said: string[] = []
  const out = await sendPicked(list('a.txt', 'b.txt'), async (path, file) => void calls.push(`${path}:${file.size}`), (name) => said.push(name))
  assert.deepEqual(calls, ['teams/ab12cd34/a.txt:10', 'teams/ab12cd34/b.txt:10'])
  assert.deepEqual(said, ['a.txt', 'b.txt'])
  assert.deepEqual(out.map((p) => p.state), ['sent', 'sent'])
  assert.deepEqual(sentPaths(out), ['teams/ab12cd34/a.txt', 'teams/ab12cd34/b.txt'])
  assert.equal(notAddedLine(out, out), null)
})

test('a file that fails says why in plain words, and the others still go', async () => {
  const before = list('a.txt', 'big.zip', 'c.txt')
  const out = await sendPicked(before, async (path) => {
    if (path.endsWith('big.zip')) throw failure(413, 'not enough storage')
  })
  assert.deepEqual(out.map((p) => [p.name, p.state, p.why ?? null]), [['a.txt', 'sent', null], ['big.zip', 'failed', 'there is not enough storage for it'], ['c.txt', 'sent', null]])
  assert.deepEqual(sentPaths(out), ['teams/ab12cd34/a.txt', 'teams/ab12cd34/c.txt'])
  assert.deepEqual(notAddedLine(before, out), {
    key: '{name} was not added: {why}. Press Start team to start without it.', vars: { name: 'big.zip' }, why: 'there is not enough storage for it',
  })
})

test('the reasons are plain words for every refusal', () => {
  assert.equal(whyNot(failure(413)), 'there is not enough storage for it')
  assert.equal(whyNot(failure(422, 'invalid file path')), 'its name has a sign that cannot be used. Rename it, then add it again')
  assert.equal(whyNot(failure(409, 'a file and a folder cannot share a path')), 'a file and a folder have the same name')
  assert.equal(whyNot(failure(500, 'Internal Server Error')), 'it could not be sent')
  assert.equal(whyNot(new TypeError('Failed to fetch')), 'it could not be sent')
})

test('several failed files are counted in the line and each row keeps its reason', async () => {
  const before = list('a.txt', 'b.txt', 'c.txt')
  const out = await sendPicked(before, async (path) => {
    if (!path.endsWith('c.txt')) throw failure(422)
  })
  assert.deepEqual(notAddedLine(before, out), { key: '{n} files were not added. Press Start team to start without them.', vars: { n: 2 } })
  assert.equal(out.filter((p) => p.state === 'failed').every((p) => p.why === 'its name has a sign that cannot be used. Rename it, then add it again'), true)
})

test('a second press sends nothing again: sent files stay sent and failed ones are left out', async () => {
  const first = await sendPicked(list('a.txt', 'bad.txt'), async (path) => {
    if (path.endsWith('bad.txt')) throw failure(500)
  })
  const calls: string[] = []
  const second = await sendPicked(first, async (path) => void calls.push(path))
  assert.deepEqual(calls, [])
  assert.deepEqual(second, first)
  assert.equal(notAddedLine(first, second), null) // nothing new failed: the team starts without bad.txt
  assert.deepEqual(sentPaths(second), ['teams/ab12cd34/a.txt'])
})

test('the length of a request is counted as the server counts it', () => {
  // json.dumps: ", " and ": " between parts, every character outside ASCII as \uXXXX
  assert.equal(pyJsonLength({ task: 'T', files: ['a', 'b'], n: 3, on: true, none: null }), '{"task": "T", "files": ["a", "b"], "n": 3, "on": true, "none": null}'.length)
  assert.equal(pyJsonLength('تقرير.docx'), '"\\u062a\\u0642\\u0631\\u064a\\u0631.docx"'.length)
  assert.equal(pyJsonLength('a"b\\c\n'), '"a\\"b\\\\c\\n"'.length)
  assert.equal(pyJsonLength({ a: undefined, b: [] }), '{"b": []}'.length)
  assert.equal(pyJsonLength({}), 2)
})

test('a request the server would refuse for its length is caught before anything is sent', () => {
  assert.equal(REQUEST_MAX, 16_000) // api/routes/local.py PAYLOAD_MAX
  const names = (n: number, len: number) => Array.from({ length: n }, (_, i) => `teams/ab12cd34/${String(i).padStart(len, 'x')}`)
  assert.equal(tooLong({ task: 'T', files: names(50, 40) }), false)
  assert.equal(tooLong({ task: 'T', files: names(50, 400) }), true)
  assert.equal(tooLong({ task: 'T', files: names(50, 60).map((p) => p.replace(/x/g, 'ي')) }), true) // 50 long Arabic names
})

const LOCALES = ['ar-PS', 'ar-SD', 'so', 'tr', 'ur']

test('the strings of the files before a start', () => {
  assert.deepEqual(START_FILES_STRINGS, [
    'Files for the team',
    'or drop them here',
    "They are on the Lead's computer when it starts.",
    'Not added: {why}',
    '{name} was not added: {why}. Press Start team to start without it.',
    '{n} files were not added. Press Start team to start without them.',
    'A team starts with at most {max} files, so {n} were left out. Add them in the chat after the team starts.',
    'These file names are too long to send together. Remove some files, then add them in the chat after the team starts.',
    'there is not enough storage for it',
    'its name has a sign that cannot be used. Rename it, then add it again',
    'a file and a folder have the same name',
    'it could not be sent',
  ])
})

// Every sentence the control shows through t(): its own strings, and the ones it shares with the team chat.
const BOX = readFileSync(new URL('./components/o1/StartFiles.tsx', import.meta.url), 'utf-8')
const SHOWN = [...BOX.matchAll(/\bt\(\s*(?:'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)")/g)].map((m) => (m[1] ?? m[2]).replace(/\\(['"])/g, '$1'))

test('the control shows its own strings and the team chat\'s words for adding files', () => {
  assert.deepEqual(SHOWN.filter((k) => !START_FILES_STRINGS.includes(k)).sort(), ['Add files', 'Add folder', 'Drop files to give them to {name}', 'Remove', 'Remove {name}'])
  const logic = readFileSync(new URL('./startFiles.ts', import.meta.url), 'utf-8')
  for (const k of START_FILES_STRINGS) assert.ok(SHOWN.includes(k) || logic.includes(`'${k}'`), k) // none is left over
})

for (const lang of LOCALES) {
  test(`${lang} translates every string of the files before a start`, () => {
    const dict = JSON.parse(readFileSync(new URL(`./locales/${lang}.json`, import.meta.url), 'utf-8')) as Record<string, string>
    assert.deepEqual(START_FILES_STRINGS.filter((k) => !dict[k]?.trim()), [])
    assert.deepEqual(SHOWN.filter((k) => !dict[k]?.trim()), [])
    for (const k of START_FILES_STRINGS) {
      for (const hole of k.match(/\{\w+\}/g) ?? []) assert.ok((dict[k] ?? '').includes(hole), `${lang}: ${k} lost ${hole}`)
    }
  })
}
