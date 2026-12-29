import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Ear, FRAME } from './ear.ts'
import { markReader } from './engine.ts'
import { PIECE, Silero } from './silero.ts'

// markReader() is a detector file in Silero's format that calls a faint 8000 Hz tone a voice: a stand-in for the real
// file, which is not in the repository.
const sound = (n: number, marked: boolean, loud = 0.1) => Float32Array.from({ length: n }, (_, i) => loud * Math.sin(i / 5) + (marked ? (i % 2 ? -0.001 : 0.001) : 0))
const frames = (ear: Ear, x: Float32Array) => {
  const out: boolean[] = []
  for (let i = 0; i + FRAME <= x.length; i += FRAME) out.push(ear.feed(x.subarray(i, i + FRAME)))
  return out
}

test('Silero: runs the network of the file', () => {
  const s = new Silero(markReader())
  for (let i = 0; i < 4; i++) assert.ok(s.feed(sound(PIECE, false)) < 0.1)
  s.feed(sound(PIECE, true))
  assert.ok(s.feed(sound(PIECE, true)) > 0.9)
  s.feed(sound(PIECE, false))
  assert.ok(s.feed(sound(PIECE, false)) < 0.1)
})

test('Silero: another file is refused', () => {
  assert.throws(() => new Silero(new Uint8Array([58, 0])), /not the expected one/)
})

test('an ear with the detector: loud sound that is not a voice is not one', () => {
  const ear = new Ear(new Silero(markReader()))
  frames(ear, sound(16000, false, 0.0001))
  assert.ok(!frames(ear, sound(16000, false)).includes(true))
})

test('an ear with the detector: a voice begins and ends', () => {
  const ear = new Ear(new Silero(markReader()))
  const on = frames(ear, sound(16000, true))
  assert.ok(on.indexOf(true) <= 5, 'within a tenth of a second')
  assert.equal(on.at(-1), true)
  const off = frames(ear, sound(16000, false))
  assert.equal(off.at(-1), false)
  assert.ok(off.lastIndexOf(true) < 12, 'over within a quarter of a second')
})

test('an ear with the detector: a gap of a few hundredths of a second inside a word is still the voice', () => {
  const ear = new Ear(new Silero(markReader()))
  frames(ear, sound(16000, true))
  assert.ok(!frames(ear, sound(FRAME * 3, false)).includes(false))
})

test('an ear without the detector goes by loudness', () => {
  const ear = new Ear()
  frames(ear, sound(16000, false, 0.0001))
  assert.ok(frames(ear, sound(16000, false)).includes(true))
})
