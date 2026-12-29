import { test, mock, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { QUIET_MS, QuietClock, watchLeaving } from './voiceEnd.ts'

beforeEach(() => mock.timers.enable({ apis: ['setTimeout'] }))
afterEach(() => mock.timers.reset())

function clock() {
  const log: string[] = []
  return { log, c: new QuietClock(() => log.push('end')) }
}

test('nobody speaks for 90 seconds: it ends', () => {
  const { c, log } = clock()
  assert.equal(QUIET_MS, 90_000)
  c.restart()
  mock.timers.tick(QUIET_MS - 1)
  assert.deepEqual(log, [])
  mock.timers.tick(1)
  assert.deepEqual(log, ['end'])
})

test('a word starts the time again', () => {
  const { c, log } = clock()
  c.restart()
  mock.timers.tick(QUIET_MS - 1)
  c.restart()
  mock.timers.tick(QUIET_MS - 1)
  assert.deepEqual(log, [])
})

test('stopped (a reply is read, or voice mode is off): it does not end', () => {
  const { c, log } = clock()
  c.restart()
  c.stop()
  mock.timers.tick(QUIET_MS * 2)
  assert.deepEqual(log, [])
})

function page() {
  const p = { hidden: false, focused: true, fire: () => {}, watching: true, left: 0 }
  const off = watchLeaving(
    {
      hidden: () => p.hidden,
      focused: () => p.focused,
      onChange: (fn) => {
        p.fire = fn
        return () => void (p.watching = false)
      },
    },
    () => void (p.left += 1),
  )
  return { p, off }
}

test('another browser tab or window: the person left', () => {
  const a = page()
  a.p.hidden = true
  a.p.fire()
  assert.equal(a.p.left, 1, 'at once')
  const b = page()
  b.p.focused = false
  b.p.fire()
  mock.timers.tick(1)
  assert.equal(b.p.left, 1)
})

test('a click into a part of this page is not leaving', () => {
  const { p } = page()
  p.focused = false // for a moment, while the focus moves
  p.fire()
  p.focused = true
  mock.timers.tick(1)
  assert.equal(p.left, 0)
})

test('no longer watched: nothing happens, also not from a check already begun', () => {
  const { p, off } = page()
  p.focused = false
  p.fire()
  off()
  mock.timers.tick(1)
  assert.equal(p.left, 0)
  assert.equal(p.watching, false)
})
