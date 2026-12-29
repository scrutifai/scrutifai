import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loudness } from './loud.ts'

test('silence is 0, full sound is 1, half as high is half as loud', () => {
  assert.equal(loudness(new Float32Array(8)), 0)
  assert.equal(loudness(new Float32Array([1, -1, 1, -1])), 1)
  assert.equal(loudness(new Float32Array([0.5, -0.5])), 0.5)
  assert.equal(loudness(new Float32Array()), 0)
})
