import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Ear } from './ear.ts'

const hear = (ear: Ear, chances: number[]) => chances.map((c) => ear.feed(c))

test('a voice begins when the detector is sure, and stays through a doubt', () => {
  assert.deepEqual(hear(new Ear(), [0.1, 0.4, 0.6, 0.4, 0.4, 0.4, 0.4, 0.4]), [false, false, true, true, true, true, true, true])
})

test('a gap of a few hundredths of a second inside a word is still the voice, a longer one ends it', () => {
  const ear = new Ear()
  assert.deepEqual(hear(ear, [0.9, 0, 0, 0.9]), [true, true, true, true])
  assert.deepEqual(hear(ear, [0, 0, 0, 0, 0]).at(-1), false)
})
