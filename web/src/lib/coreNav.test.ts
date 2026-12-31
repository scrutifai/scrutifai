import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import open from '../addon/none.ts'
import { CORE_NAV, OPEN_NAV, PC_ONLY, isOpenPage, navItems, upgradeTo } from './coreNav.ts'

test('a shell whose add-on lists nothing shows only core pages', () => {
  assert.deepEqual(navItems({}).map((n) => n.to), ['/', '/connect', '/account', '/community'])
})
test('an add-on adds its entries after the core ones', () => {
  assert.deepEqual(navItems({ nav: [{ to: '/plan', label: 'Plan' }] }).map((n) => n.to), ['/', '/connect', '/account', '/community', '/plan'])
})
// The Community page lists programs other people made. Both editions show it, on this PC or not: it is a core page,
// never one of the open edition's own.
test('Community is a core page: in the bar of both editions, on the PC that runs ScrutifAI and away from it', () => {
  assert.deepEqual(CORE_NAV[CORE_NAV.length - 1], { to: '/community', label: 'Community' })
  const hosted = { nav: [{ to: '/plan', label: 'Plan' }] }
  for (const addon of [{}, hosted, { nav: [...OPEN_NAV] }]) {
    for (const onThisPc of [true, false]) assert.ok(navItems(addon, onThisPc).some((n) => n.to === '/community'))
  }
  assert.ok(!OPEN_NAV.some((n) => n.to === '/community'))
  assert.ok(!PC_ONLY.includes('/community'))
  assert.equal(isOpenPage({ nav: [...OPEN_NAV] }, '/community', true), false)
})

// The Programs page asks the PC that runs ScrutifAI to do the work, so it is a page only there.
const OPEN = { nav: [...OPEN_NAV] }
test('the open edition lists More computers and Programs', () => {
  assert.deepEqual(navItems(OPEN).map((n) => n.to), ['/', '/connect', '/account', '/community', '/more-computers', '/programs'])
  assert.deepEqual(OPEN_NAV.map((n) => n.label), ['More computers', 'Programs'])
  assert.deepEqual(PC_ONLY, ['/programs'])
})
test('away from the PC that runs ScrutifAI, Programs has no entry and is no page', () => {
  assert.deepEqual(navItems(OPEN, false).map((n) => n.to), ['/', '/connect', '/account', '/community', '/more-computers'])
  assert.equal(isOpenPage(OPEN, '/programs', true), true)
  assert.equal(isOpenPage(OPEN, '/programs', false), false)
  assert.equal(isOpenPage(OPEN, '/more-computers', false), true)
})
test('an add-on that does not list the open pages never shows them, on this PC or not', () => {
  const hosted = { nav: [{ to: '/plan', label: 'Plan' }] }
  assert.equal(isOpenPage(hosted, '/programs', true), false)
  assert.equal(isOpenPage({}, '/programs', true), false)
  assert.deepEqual(navItems(hosted, true).map((n) => n.to), ['/', '/connect', '/account', '/community', '/plan'])
})

// The Upgrade button of the app bar (components/o1/AppNav.tsx). The add-on names the page it leads to.
const HOSTED_UPGRADE = { nav: [{ to: '/plan', label: 'Plan' }], upgrade: { to: '/plan' } }
test('no Upgrade button unless the add-on names where it leads', () => {
  for (const path of ['/', '/connect', '/account', '/community', '/more-computers', '/plan', '/nothing']) {
    assert.equal(upgradeTo({}, path), null)
    assert.equal(upgradeTo({ nav: [...OPEN_NAV] }, path), null)
    assert.equal(upgradeTo({ nav: [{ to: '/plan', label: 'Plan' }] }, path), null)
  }
  assert.equal(upgradeTo({ upgrade: { to: '' } }, '/'), null)
})
test('the button leads where the add-on says, from every other page', () => {
  for (const path of ['/', '/connect', '/account', '/community', '/more-computers', '/authorize', '/nothing']) {
    assert.equal(upgradeTo(HOSTED_UPGRADE, path), '/plan')
  }
})
test("the open edition's button leads to More computers, a page of the open edition", () => {
  assert.deepEqual(open.upgrade, { to: '/more-computers' })
  assert.deepEqual(open.upgrade, { to: OPEN_NAV[0].to })
  for (const path of ['/', '/connect', '/account', '/community', '/programs']) assert.equal(upgradeTo(open, path), '/more-computers')
  // the page is there on the PC that runs ScrutifAI and away from it
  for (const onThisPc of [true, false]) assert.equal(isOpenPage(open, '/more-computers', onThisPc), true)
})
test('no Upgrade button on the page it leads to, and none while nobody is signed in', () => {
  assert.equal(upgradeTo(open, '/more-computers'), null)
  assert.equal(upgradeTo(HOSTED_UPGRADE, '/plan'), null)
  assert.equal(upgradeTo(open, '/', false), null)
  assert.equal(upgradeTo(HOSTED_UPGRADE, '/', false), null)
})
test('the app bar shows it as a filled link next to the account button, not inside a menu', () => {
  const bar = readFileSync(new URL('../components/o1/AppNav.tsx', import.meta.url), 'utf-8')
  assert.match(bar, /const upgrade = upgradeTo\(addon, path, email !== ''\)/)
  assert.match(bar, /\{upgrade && \(\s*<a href=\{upgrade\} className="o1-btn o1-btn-primary o1-btn-sm o1-nav-upgrade" data-track="Upgrade">\s*\{t\('Upgrade'\)\}\s*<\/a>\s*\)\}/)
  const end = bar.indexOf('className="o1-nav-end"')
  const button = bar.indexOf('o1-nav-upgrade')
  assert.ok(end > 0 && button > end && button < bar.indexOf('<AccountButton'))
  assert.ok(button < bar.indexOf('className="o1-account-menu"'))
})
// With the button, the open edition's six links no longer fit a narrow window. The links then scroll inside the bar,
// and the logo, the Upgrade button and the account button keep their place: the page itself never scrolls sideways.
test('at every width the bar keeps the Upgrade button on screen: links that do not fit scroll inside the bar', () => {
  const css = readFileSync(new URL('../o1.css', import.meta.url), 'utf-8').replace(/\r\n/g, '\n')
  const base = css.slice(css.indexOf('.o1-nav {'), css.indexOf('@media', css.indexOf('.o1-nav {')))
  assert.match(base, /\.o1-nav \.brand, \.o1-nav-end \{ flex: none; \}/)
  assert.match(base, /\.o1-nav-links \{[^}]*min-width: 0;[^}]*overflow-x: auto;[^}]*\}/)
  assert.match(base, /\.o1-nav-links a \{ flex: none;/)
  assert.doesNotMatch(css, /\.o1-nav-upgrade[^{]*\{[^}]*display: none/)
})
