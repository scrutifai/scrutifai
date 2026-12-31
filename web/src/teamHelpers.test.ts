import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { helperTitle, shownHelpers } from './teamHelpers.ts'

const plain = (key: string, vars?: Record<string, string | number>) => key.replace(/\{(\w+)\}/g, (_, k: string) => String(vars?.[k] ?? ''))

test('shownHelpers: the feed\'s subagents by number, and nothing that is not one', () => {
  assert.deepEqual(shownHelpers([{ n: 2, text: 'convert the PDFs' }, { n: 1, text: 'check the price table' }]), [
    { n: 1, text: 'check the price table' },
    { n: 2, text: 'convert the PDFs' },
  ])
  assert.deepEqual(shownHelpers([{ n: 0, text: 'x' }, { n: 9, text: 'x' }, { n: 1.5, text: 'x' }, { n: '1', text: 'x' }, { n: 3 }, { n: 4, text: 7 }, null, 'x']), [])
  for (const none of [undefined, null, 'three', 3, {}]) assert.deepEqual(shownHelpers(none), [])
})

test('shownHelpers: a number that comes twice is shown once', () => {
  assert.deepEqual(shownHelpers([{ n: 1, text: 'first' }, { n: 1, text: 'second' }]), [{ n: 1, text: 'first' }])
})

test('helperTitle: the number and what it does, or the number alone when nothing was said', () => {
  assert.equal(helperTitle({ n: 1, text: 'check the price table' }, plain), 'Subagent 1: check the price table')
  assert.equal(helperTitle({ n: 3, text: '' }, plain), 'Subagent 3')
  assert.equal(helperTitle({ n: 2, text: '   ' }, plain), 'Subagent 2')
})

test('helperTitle: the text stays as it was written, markup and all', () => {
  assert.equal(helperTitle({ n: 1, text: '<b>bold</b> & "quotes"' }, plain), 'Subagent 1: <b>bold</b> & "quotes"')
})

test('a square says its text on hover and on keyboard focus alike, as plain text', () => {
  // A `title` shows only under a mouse, after a wait. The page draws the text itself from the square's label.
  const square = readFileSync(new URL('./components/team/HelperSquares.tsx', import.meta.url), 'utf8')
  assert.match(square, /aria-label=\{title\}/)
  assert.match(square, /tabIndex=\{0\}/)
  assert.doesNotMatch(square, /\btitle=/)
  assert.doesNotMatch(square, /dangerouslySetInnerHTML/)
  const css = readFileSync(new URL('./team.css', import.meta.url), 'utf8')
  const rule = css.match(/\.team-helper:hover::after,\s*\.team-helper:focus-visible::after\s*\{([^}]*)\}/)
  assert.ok(rule, 'one rule shows the text for hover and for keyboard focus')
  assert.match(rule[1], /content:\s*attr\(aria-label\)/)
})
