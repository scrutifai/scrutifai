import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readSendWhen, saveSendWhen, sendCommand } from './voicePause.ts'

const store = (v: string | null = null) => ({ v, getItem: () => v, setItem(_k: string, x: string) { this.v = x } })

test('the pause choice is kept, and anything unknown is the normal pause', () => {
  const s = store()
  saveSendWhen(s, 'long')
  assert.equal(s.v, 'long')
  assert.equal(readSendWhen(store('manual')), 'manual')
  assert.equal(readSendWhen(store('x')), 'normal')
  assert.equal(readSendWhen(store(null)), 'normal')
  assert.equal(readSendWhen(undefined), 'normal')
})

// What Chrome 159 delivered for recorded speech: "send" after a pause is a part of its own behind final parts, while a
// "send" inside a sentence is merged into it, and stands apart only while the words before it are not final.
const part = (text: string, final: boolean) => ({ text, final })

test('"send" said on its own after the message is the command', () => {
  assert.equal(sendCommand([part('make a poster', true), part(' send', true)]), true)
  assert.equal(sendCommand([part('make a poster', true), part(' Send.', false)]), true)
  assert.equal(sendCommand([part('make a poster', true), part(' send it', true)]), true)
  assert.equal(sendCommand([part('make a poster', true), part(' send message', true)]), true)
})

test('"send" inside a sentence is not the command', () => {
  assert.equal(sendCommand([part('tell me which file I should send', true)]), false)
  assert.equal(sendCommand([part('tell me which file I should', false), part(' send', false)]), false)
  assert.equal(sendCommand([part('make a poster', true), part(' send it to Tom', true)]), false)
  assert.equal(sendCommand([]), false)
})
