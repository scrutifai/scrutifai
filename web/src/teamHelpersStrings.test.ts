import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { STRINGS } from './teamHelpers.ts'

// Every string that subagents added to the pages. A missing translation shows English.
const LOCALES = ['ar-PS', 'ar-SD', 'so', 'tr', 'ur']

test('subagents have their strings', () => {
  assert.deepEqual(STRINGS, [
    'Subagents',
    "Each Claude Code agent may start up to 2 subagents. They work on their agent's computer and use your AI subscription too.",
    'Subagent {n}: {text}',
    'Subagent {n}',
    'Could not save. Try again.',
  ])
})

for (const lang of LOCALES) {
  test(`${lang} translates every subagent string`, () => {
    const dict = JSON.parse(readFileSync(new URL(`./locales/${lang}.json`, import.meta.url), 'utf-8')) as Record<string, string>
    const missing = STRINGS.filter((k) => !dict[k]?.trim())
    assert.deepEqual(missing, [])
  })
  test(`${lang} keeps every placeholder of a subagent string`, () => {
    const dict = JSON.parse(readFileSync(new URL(`./locales/${lang}.json`, import.meta.url), 'utf-8')) as Record<string, string>
    for (const k of STRINGS) {
      for (const hole of k.match(/\{\w+\}/g) ?? []) assert.ok((dict[k] ?? '').includes(hole), `${lang}: ${k} lost ${hole}`)
    }
  })
}
