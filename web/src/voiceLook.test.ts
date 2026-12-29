import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { LOOK_OFF, TINTS, YOU_TINT, lastWords, lookTint, nextLook, ringFor, tintFor, type VoiceLook, type VoiceLookEvent } from './voiceLook.ts'
import { hashLabel } from './speaker.ts'

const run = (events: VoiceLookEvent[], from: VoiceLook = LOOK_OFF) => events.reduce(nextLook, from)
const KINDS = ['off', 'preparing', 'listening', 'hearing', 'sending', 'waiting', 'speaking']

test('voice mode off shows nothing, whatever happens, until it is switched on', () => {
  assert.deepEqual(run([{ type: 'heard', words: 'hello' }, { type: 'sent', words: 'hello' }, { type: 'speak', member: 'W1', words: 'Hi' }]), LOOK_OFF)
  assert.deepEqual(run([{ type: 'start' }]), { kind: 'listening' })
})

test('one flow with no sent step: listening, the words as heard, a quiet wait, the reply, listening again', () => {
  let s = run([{ type: 'start' }])
  s = nextLook(s, { type: 'heard', words: 'render the ' })
  assert.deepEqual(s, { kind: 'hearing', words: 'render the' })
  s = nextLook(s, { type: 'heard', words: 'render the side view' })
  assert.deepEqual(s, { kind: 'hearing', words: 'render the side view' })
  s = nextLook(s, { type: 'cleared' }) // the send empties the box before it resolves
  s = nextLook(s, { type: 'sent', words: 'render the side view' })
  assert.deepEqual(s, { kind: 'waiting', words: 'render the side view' }) // the words stay, fading
  s = nextLook(s, { type: 'speak', member: 'W3', words: 'On it.' })
  assert.deepEqual(s, { kind: 'speaking', member: 'W3', words: 'On it.' })
  s = nextLook(s, { type: 'spoke' })
  assert.deepEqual(s, { kind: 'listening' })
})

test('no look is called sent: the state machine has exactly these looks', () => {
  const src = readFileSync(new URL('./voiceLook.ts', import.meta.url), 'utf8')
  const kinds = [...src.matchAll(/kind: '(\w+)'/g)].map((m) => m[1])
  assert.deepEqual([...new Set(kinds)].sort(), [...KINDS].sort())
})

test('while the listener loads the page says so, and never takes the listening look back', () => {
  const s = nextLook(LOOK_OFF, { type: 'prepare' })
  assert.deepEqual(s, { kind: 'preparing' })
  const on = nextLook(s, { type: 'start' })
  assert.deepEqual(on, { kind: 'listening' })
  assert.deepEqual(nextLook(on, { type: 'prepare' }), on)
  assert.deepEqual(nextLook(s, { type: 'stop' }), LOOK_OFF)
})

test('the wait ends by itself when no reply comes, and new speech ends it at once', () => {
  const waiting = run([{ type: 'start' }, { type: 'heard', words: 'one' }, { type: 'sent', words: 'one' }])
  assert.deepEqual(nextLook(waiting, { type: 'rest' }), { kind: 'listening' })
  const s = nextLook(waiting, { type: 'heard', words: 'two' })
  assert.deepEqual(s, { kind: 'hearing', words: 'two' })
  assert.deepEqual(nextLook(s, { type: 'rest' }), s) // a late rest does not hide the words
})

test('empty or blank speech does not leave Start speaking', () => {
  assert.deepEqual(run([{ type: 'start' }, { type: 'heard', words: '  ' }]), { kind: 'listening' })
  assert.deepEqual(run([{ type: 'start' }, { type: 'heard', words: 'hi' }, { type: 'heard', words: '' }]), { kind: 'listening' })
})

test('a box emptied by hand goes back to Start speaking, a wait is not cut short by the send emptying the box', () => {
  assert.deepEqual(run([{ type: 'start' }, { type: 'heard', words: 'oops' }, { type: 'cleared' }]), { kind: 'listening' })
  assert.deepEqual(run([{ type: 'start' }, { type: 'heard', words: 'x' }, { type: 'sent', words: 'x' }, { type: 'cleared' }]), { kind: 'waiting', words: 'x' })
})

test('while a reply is read, heard words, sends and rests change nothing, and queued replies follow each other', () => {
  let s: VoiceLook = { kind: 'speaking', member: 'W3', words: 'On it.' }
  assert.deepEqual(nextLook(s, { type: 'heard', words: 'echo' }), s) // the mic is off while a voice reads (R1)
  assert.deepEqual(nextLook(s, { type: 'sent', words: 'x' }), s)
  assert.deepEqual(nextLook(s, { type: 'rest' }), s)
  s = nextLook(s, { type: 'speak', member: 'Lead', words: 'Next one.' })
  assert.deepEqual(s, { kind: 'speaking', member: 'Lead', words: 'Next one.' })
})

test('the countdown shows the words with Sending, and talking again takes it back', () => {
  const hearing: VoiceLook = { kind: 'hearing', words: 'make a poster' }
  const sending = nextLook(hearing, { type: 'countdown', ms: 1000 })
  assert.deepEqual(sending, { kind: 'sending', words: 'make a poster', ms: 1000 })
  assert.deepEqual(nextLook(sending, { type: 'countdown', ms: null }), hearing)
  assert.deepEqual(nextLook(sending, { type: 'heard', words: 'make a poster for' }), { kind: 'hearing', words: 'make a poster for' })
  assert.deepEqual(nextLook(sending, { type: 'heard', words: 'make a poster' }), sending) // the same words again change nothing
  assert.deepEqual(nextLook(sending, { type: 'sent', words: 'make a poster' }), { kind: 'waiting', words: 'make a poster' })
  assert.deepEqual(nextLook(sending, { type: 'cleared' }), { kind: 'listening' })
  const waiting: VoiceLook = { kind: 'waiting', words: 'x' }
  assert.equal(nextLook(waiting, { type: 'countdown', ms: null }), waiting)
})

test('switching off from any look shows nothing', () => {
  for (const s of [{ kind: 'listening' }, { kind: 'hearing', words: 'a' }, { kind: 'sending', words: 'a', ms: 1000 }, { kind: 'waiting', words: 'a' }, { kind: 'speaking', member: 'W1', words: 'b' }] as VoiceLook[]) {
    assert.deepEqual(nextLook(s, { type: 'stop' }), LOOK_OFF)
  }
})

test('a second start keeps the look as it is', () => {
  const s: VoiceLook = { kind: 'hearing', words: 'a' }
  assert.equal(nextLook(s, { type: 'start' }), s)
})

test('long speech shows its newest words', () => {
  assert.equal(lastWords('short one'), 'short one')
  const long = 'word '.repeat(60).trim()
  const shown = lastWords(long, 40)
  assert.ok(shown.startsWith('…'))
  assert.ok(shown.length <= 41)
  assert.ok(long.endsWith(shown.slice(1)))
})

test("a member's tint comes from the same hash as its voice, so the two stay paired", () => {
  for (const label of ['Lead', 'W1', 'W2', 'W3', 'L1', 'L1·W2']) {
    assert.equal(tintFor(label), TINTS[hashLabel(label) % TINTS.length])
    assert.equal(tintFor(label), tintFor(label))
  }
})

test("no member takes the owner's blue, and a small team gets more than one tint", () => {
  assert.ok(!(TINTS as readonly string[]).includes(YOU_TINT))
  for (const c of TINTS) assert.match(c, /^\d{1,3}, \d{1,3}, \d{1,3}$/)
  assert.ok(new Set(['Lead', 'W1', 'W2', 'W3'].map(tintFor)).size >= 3)
})

test("the ring is the owner's blues while listening and the member's tint while it speaks", () => {
  for (const s of [{ kind: 'listening' }, { kind: 'hearing', words: 'a' }, { kind: 'waiting', words: 'a' }] as VoiceLook[]) {
    assert.equal(lookTint(s), YOU_TINT)
    assert.equal(ringFor(s)[0], YOU_TINT)
  }
  const w3: VoiceLook = { kind: 'speaking', member: 'W3', words: 'b' }
  assert.equal(lookTint(w3), tintFor('W3'))
  assert.equal(ringFor(w3)[0], tintFor('W3'))
  assert.equal(new Set(ringFor(w3)).size, 3)
  for (const c of ringFor(w3)) assert.ok((TINTS as readonly string[]).includes(c))
})

// The owner must be able to see and use the computer while voice mode is on: the ring and the bar take no clicks,
// only the small mic at the lower right does.
test('the voice look never blocks the screen: pointer-events none on all of it except the stop target', () => {
  const css = readFileSync(new URL('./team.css', import.meta.url), 'utf8')
  const part = css.slice(css.indexOf('/* Voice mode'))
  assert.ok(part.length > 100, 'team.css has the voice mode part')
  for (const sel of ['.vm-ring', '.vm-bar']) {
    const rule = part.match(new RegExp(`\\${sel} \\{[^}]*\\}`))
    assert.ok(rule, sel)
    assert.match(rule[0], /pointer-events: none/, sel)
  }
  const autos = [...part.matchAll(/([^{}]+)\{[^}]*pointer-events: auto/g)].map((m) => m[1].trim())
  assert.deepEqual(autos, ['.vm-stop'])
  assert.doesNotMatch(part, /\.vm-[\w-]+[^{]*\{[^}]*(inset: 0;[^}]*background|backdrop-filter)/) // no scrim, no blur over the screen
})
