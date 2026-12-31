import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { memberState, ownerCanType, passwordStep, type TeamMember } from './team.ts'

// "Pause recording and enter password" on the big computer (components/team/PasswordPause.tsx).
const member = (status: string, password?: TeamMember['password']): TeamMember => ({
  label: 'Lead', role: 'lead', run_id: 'r-Lead', status, activity: 'quiet', password,
})

test('the steps follow the feed: offer, pausing, ready, offer again', () => {
  assert.equal(passwordStep(member('running'), null), 'offer')
  assert.equal(passwordStep(member('user_control', 'pausing'), null), 'pausing')
  assert.equal(passwordStep(member('user_control', 'ready'), null), 'ready')
  assert.equal(passwordStep(member('running', null), null), 'offer')
})

test('a press counts at once, before the feed says so', () => {
  assert.equal(passwordStep(member('running'), 'pause'), 'pausing')
  assert.equal(passwordStep(member('user_control', 'ready'), 'back'), 'resuming')
})

test('no button on a computer that is not running, or that the owner controls without a pause', () => {
  for (const s of ['queued', 'starting', 'credit_hold', 'saving', 'finishing', 'done', 'failed']) assert.equal(passwordStep(member(s), null), 'off')
  assert.equal(passwordStep(member('user_control', null), null), 'off')
  assert.equal(passwordStep(member('user_control'), null), 'off') // a server that does not send the field
})

test('the keyboard is locked from the press until the recording has stopped, and again once the password is in', () => {
  assert.equal(ownerCanType('offer'), true) // shared control, as always
  assert.equal(ownerCanType('pausing'), false)
  assert.equal(ownerCanType('ready'), true)
  assert.equal(ownerCanType('resuming'), false)
  assert.equal(ownerCanType('off'), false)
})

test('a stopped agent is not shown as working', () => {
  assert.equal(memberState({ ...member('user_control', 'ready'), activity: 'busy' }), 'Waiting')
  assert.equal(memberState({ ...member('running'), activity: 'busy' }), 'Working')
})

const src = readFileSync(new URL('./components/team/PasswordPause.tsx', import.meta.url), 'utf8')
const STRINGS = [...src.matchAll(/\bt\((?:'((?:[^'\\]|\\.)*)'|"([^"]*)")/g)].map(([, single, double]) => single ?? double)

test('the button says what the Acceptable Use Policy says', () => {
  for (const k of ['Pause recording and enter password', 'Password entered']) assert.ok(STRINGS.includes(k), k)
  // the pause does not stop a program that was already running, and the owner is told so
  assert.ok(STRINGS.some((k) => /^Recording paused\. .*could still read what you type/.test(k)))
})

for (const lang of ['ar-PS', 'ar-SD', 'so', 'tr', 'ur']) {
  test(`${lang} translates every password pause string`, () => {
    const dict = JSON.parse(readFileSync(new URL(`./locales/${lang}.json`, import.meta.url), 'utf-8')) as Record<string, string>
    assert.deepEqual(STRINGS.filter((k) => !dict[k]?.trim()), [])
  })
}
