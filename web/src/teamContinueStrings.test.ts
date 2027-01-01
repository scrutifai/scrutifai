import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { LOST_COME_BACK, STRINGS } from './teamContinue.ts'

// Every string that starting a stopped team again added. A missing translation shows English.
const LOCALES = ['ar-PS', 'ar-SD', 'so', 'tr', 'ur']

test('team saving has its strings', () => {
  assert.ok(STRINGS.length >= 15)
  assert.ok(STRINGS.includes('Start again'))
  assert.ok(STRINGS.includes('Programs installed outside the home folder are not kept.'))
})

// A computer that stopped suddenly saved nothing here, but its host keeps its files: Start again is the way to them.
test('Start again says it brings the files back when a computer stopped suddenly, and only when it can start', () => {
  assert.ok(STRINGS.includes(LOST_COME_BACK))
  assert.match(LOST_COME_BACK, /^Start again /)
  const box = readFileSync(new URL('./components/team/StartAgain.tsx', import.meta.url), 'utf-8')
  assert.match(box, /\{kept\.can_start && lost && <p className="team-again-lost">\{t\(LOST_COME_BACK\)\}<\/p>\}/)
  assert.match(box, /lost = false/)
})

for (const lang of LOCALES) {
  test(`${lang} translates every team saving string`, () => {
    const dict = JSON.parse(readFileSync(new URL(`./locales/${lang}.json`, import.meta.url), 'utf-8')) as Record<string, string>
    const missing = STRINGS.filter((k) => !dict[k]?.trim())
    assert.deepEqual(missing, [])
  })
  test(`${lang} keeps every placeholder of a team saving string`, () => {
    const dict = JSON.parse(readFileSync(new URL(`./locales/${lang}.json`, import.meta.url), 'utf-8')) as Record<string, string>
    for (const k of STRINGS) {
      for (const hole of k.match(/\{\w+\}/g) ?? []) assert.ok((dict[k] ?? '').includes(hole), `${lang}: ${k} lost ${hole}`)
    }
  })
}
