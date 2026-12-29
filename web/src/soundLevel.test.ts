import { test } from 'node:test'
import assert from 'node:assert/strict'
import { FRAME_MS, SoundGate, meterAllowed } from './soundLevel.ts'

// Feeds `ms` of frames at one level (or a level per frame) and returns the states met, without repeats.
function feed(g: SoundGate, clock: { t: number }, ms: number, level: number | ((i: number) => number)): string[] {
  const seen: string[] = []
  for (let i = 0; i < ms / FRAME_MS; i++) {
    clock.t += FRAME_MS
    const s = g.feed(typeof level === 'number' ? level : level(i), clock.t)
    if (seen.at(-1) !== s) seen.push(s)
  }
  return seen
}
// Speech dips between words: two quiet frames in every ten.
const speech = (i: number) => (i % 10 > 7 ? 0.002 : 0.06)

test('a voice is loud, and quiet again soon after it stops', () => {
  const g = new SoundGate()
  const c = { t: 0 }
  feed(g, c, 1000, 0.001)
  assert.equal(g.state, 'quiet')
  assert.deepEqual(feed(g, c, 2000, speech), ['quiet', 'loud']) // no flicker between words
  assert.deepEqual(feed(g, c, 1000, 0.001), ['loud', 'quiet'])
})

test('a click or a key press is not a voice', () => {
  const g = new SoundGate()
  const c = { t: 0 }
  feed(g, c, 1000, 0.001)
  assert.deepEqual(feed(g, c, 500, (i) => (i === 3 ? 0.3 : 0.001)), ['quiet'])
})

test('a steady noise (a fan) counts as quiet after a while, and a voice over it is still loud', () => {
  const g = new SoundGate()
  const c = { t: 0 }
  feed(g, c, 6000, 0.015)
  assert.equal(g.state, 'quiet')
  assert.deepEqual(feed(g, c, 1000, (i) => (i % 10 > 7 ? 0.015 : 0.09)), ['quiet', 'loud'])
})

test('a long speech stays loud: the voice itself never becomes the noise', () => {
  const g = new SoundGate()
  const c = { t: 0 }
  feed(g, c, 1000, 0.001)
  feed(g, c, 500, speech)
  assert.deepEqual(feed(g, c, 30000, speech), ['loud'])
})

test('frames that come late (a background tab) make the meter blind until they are regular again', () => {
  const g = new SoundGate()
  const c = { t: 0 }
  feed(g, c, 1000, 0.001)
  c.t += 1000
  assert.equal(g.feed(0.001, c.t), 'blind')
  assert.deepEqual(feed(g, c, 1000, 0.001), ['blind', 'quiet'])
})

test('phones are not measured: a second use of the microphone can silence the speech recognition', () => {
  assert.equal(meterAllowed('Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/159.0', 0), true)
  assert.equal(meterAllowed('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Safari/605', 0), true)
  assert.equal(meterAllowed('Mozilla/5.0 (Linux; Android 16) Chrome/159.0 Mobile', 5), false)
  assert.equal(meterAllowed('Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X)', 5), false)
  assert.equal(meterAllowed('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Safari/605', 5), false) // an iPad
})
