import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { ADD_STRINGS, addBody, addButton, addCounts, addLimit, addPlans, type TeamAdd } from './teamAdd.ts'

const add = (over: Partial<TeamAdd> = {}): TeamAdd => ({ most: 3, why: { code: 'pc', max: 7 }, asked: 0, ...over })
const read = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8')

test('the panel offers 1 to what can join now, and nothing when nothing can', () => {
  assert.deepEqual(addCounts(add()), [1, 2, 3])
  assert.deepEqual(addCounts(add({ most: 0 })), [])
})

test('it names what limits the number', () => {
  assert.deepEqual(addLimit(add()), { key: 'This PC can run {max} computers at once.', vars: { max: 7 } })
  assert.match(addLimit(add({ why: { code: 'team', max: 13 } })).key, /^A team can have/)
  assert.match(addLimit(add({ why: { code: 'lead', max: 9 } })).key, /^The Lead can have/)
})

test("the server's own sentence comes first, and a plan's limit links to the plans", () => {
  const text = 'Solo has 3 computers at once, so a team can have at most 3. A stopped one still counts.'
  const plan = add({ most: 0, why: { code: 'plan', max: 3, text } })
  assert.deepEqual(addLimit(plan), { key: text })
  assert.equal(addPlans(plan, '/plan'), '/plan')
  assert.equal(addPlans(plan), null) // no upgrade page: no link
  assert.equal(addPlans(add(), '/more-computers'), null) // this PC's own limit: no link
  assert.equal(addPlans(add({ why: { code: 'account', max: 4, text: 'x' } }), '/plan'), null)
  assert.match(read('./components/team/AddComputers.tsx'), /\{plans && \(\s*<p className="team-setup-help">\s*<a href=\{plans\}>\{t\('See plans'\)\}<\/a>/)
})

test('the button says how many are on their way', () => {
  assert.deepEqual(addButton(add()), { key: 'Add computers' })
  assert.deepEqual(addButton(add({ asked: 2 })), { key: 'Adding {n}…', vars: { n: 2 } })
})

test('the note is sent only when there is one', () => {
  assert.deepEqual(addBody(2, '  '), { count: 2 })
  assert.deepEqual(addBody(1, ' the poster '), { count: 1, note: 'the poster' })
})

test('the panel shows listed strings only, and every language has them', () => {
  const listed: readonly string[] = ADD_STRINGS
  for (const [, k] of read('./components/team/AddComputers.tsx').matchAll(/\bt\('((?:[^'\\]|\\.)*)'/g)) assert.ok(listed.includes(k), k)
  for (const lang of ['ar-PS', 'ar-SD', 'so', 'tr', 'ur']) {
    const dict = JSON.parse(read(`./locales/${lang}.json`)) as Record<string, string>
    for (const k of ADD_STRINGS) assert.ok(dict[k]?.trim(), `${lang}: ${k}`)
  }
})

test('the team page has the button while the team works', () => {
  assert.match(read('./pages/TeamView.tsx'), /\{!stopped && feed\.add && <AddComputers add=\{feed\.add\} onAdd=\{addComputers\} \/>\}/)
})
