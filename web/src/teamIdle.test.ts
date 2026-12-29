import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { idleText } from './team.ts'

// "Are you still there?" on the team page (components/team/StillThere.tsx).
const MANY = 'Nothing has happened in this team for {minutes} minutes. It stops in {left} minutes. Its files are saved.'
const SOON = 'Nothing has happened in this team for {minutes} minutes. It stops within a minute. Its files are saved.'

test('the sentence names the idle minutes and the minutes left', () => {
  assert.deepEqual(idleText({ minutes: 31, left: 29 }), { key: MANY, vars: { minutes: 31, left: 29 } })
  assert.deepEqual(idleText({ minutes: 58, left: 2 }), { key: MANY, vars: { minutes: 58, left: 2 } })
})

test('the last minute has its own sentence, with no "1 minutes"', () => {
  assert.equal(idleText({ minutes: 59, left: 1 }).key, SOON)
  assert.equal(idleText({ minutes: 60, left: 0 }).key, SOON)
})

// A missing translation shows English.
const NEW_STRINGS = ['Are you still there?', MANY, SOON, "I'm still here", 'Stop team']
const LOCALES = ['ar-PS', 'ar-SD', 'so', 'tr', 'ur']

for (const lang of LOCALES) {
  test(`${lang} translates every still-there string and keeps its placeholders`, () => {
    const dict = JSON.parse(readFileSync(new URL(`./locales/${lang}.json`, import.meta.url), 'utf-8')) as Record<string, string>
    assert.deepEqual(NEW_STRINGS.filter((k) => !dict[k]?.trim()), [])
    for (const k of NEW_STRINGS) {
      for (const hole of k.match(/\{[a-z]+\}/g) ?? []) assert.ok(dict[k].includes(hole), `${lang}: ${hole} is missing in ${k}`)
    }
  })
}
