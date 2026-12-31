import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { loginStep, type TeamMember } from './team.ts'

// "Log in to a website" on the big computer (components/team/LoginWindow.tsx).
const member = (status: string, state?: string): TeamMember => ({
  label: 'Lead', role: 'lead', run_id: 'r-Lead', status, activity: 'quiet', login: state ? { state, site: 'a.example' } : null,
})

test('the steps follow the feed: offer, ready, offer again once the agent has the browser', () => {
  assert.equal(loginStep(member('running'), null), 'offer')
  assert.equal(loginStep(member('running', 'ready'), null), 'ready')
  assert.equal(loginStep(member('running', 'shared'), null), 'offer') // signing in again is possible
})

test('a press counts at once, before the feed says so', () => {
  assert.equal(loginStep(member('running'), 'open'), 'opening')
  assert.equal(loginStep(member('running', 'shared'), 'open'), 'opening')
  assert.equal(loginStep(member('running', 'ready'), 'done'), 'closing')
  assert.equal(loginStep(member('running', 'ready'), 'cancel'), 'closing')
})

test('no button on a computer that is not running or is paused for a password, but an open window stays reachable', () => {
  for (const s of ['queued', 'starting', 'saving', 'finishing', 'done', 'failed']) assert.equal(loginStep(member(s, 'ready'), null), 'off')
  assert.equal(loginStep(member('user_control'), null), 'off')
  assert.equal(loginStep(member('user_control', 'ready'), null), 'ready')
  assert.equal(loginStep({ ...member('running'), login: undefined }, null), 'offer') // a server that does not send the field
})

const read = (f: string) => readFileSync(new URL(f, import.meta.url), 'utf8')

test('the keyboard is locked while the private window opens, and only then goes to the private screen', () => {
  const card = read('./components/team/ScreenCard.tsx')
  assert.match(card, /interactive: big && \(inLogin \? login === 'ready' : login !== 'opening' && ownerCanType\(step\)\)/)
  assert.match(card, /path: inLogin \? 'login\/live' : 'live'/)
  assert.match(card, /<LiveView key=\{props\.path\}/) // a new connection: never one screen's keys on the other
})

test('the button is there only when the server says so', () => {
  assert.match(read('./pages/TeamView.tsx'), /onLogin=\{feed\.login_window \? /)
  const card = read('./components/team/ScreenCard.tsx')
  assert.match(card, /const login = onLogin && big \? loginStep\(m, loginPressed\) : 'off'/)
})

test('the window says it is a beta where it asks for the address and where the owner signs in', () => {
  const src = read('./components/team/LoginWindow.tsx')
  assert.match(src, /'Beta: under development'/)
  assert.match(src, /Private window: \{site\}'[^\n]*\n\s*<Beta \/>/)
  assert.match(src, /<Beta \/>[^\n]*\n\s*<label htmlFor="team-login-url">/)
})

const STRINGS = [...read('./components/team/LoginWindow.tsx').matchAll(/\bt\('((?:[^'\\]|\\.)*)'/g)].map(([, k]) => k)

for (const lang of ['ar-PS', 'ar-SD', 'so', 'tr', 'ur']) {
  test(`${lang} translates every login window string`, () => {
    const dict = JSON.parse(read(`./locales/${lang}.json`)) as Record<string, string>
    assert.deepEqual(STRINGS.filter((k) => !dict[k]?.trim()), [])
    for (const k of STRINGS.filter((s) => s.includes('{site}'))) assert.ok(dict[k].includes('{site}'), k)
  })
}
