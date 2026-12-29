import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Talk, pcm16, type Socket, type Word } from './talk.ts'

function setup() {
  const out: (string | ArrayBuffer)[] = []
  const ws: Socket = { readyState: 1, send: (d) => void out.push(d), close: () => ws.onclose?.({ code: 1005 }), onmessage: null, onclose: null }
  const heard: [Word[], number][] = []
  const failed: unknown[] = []
  const talk = new Talk(ws, { heard: (w, upTo) => void heard.push([w, upTo]), failed: (p) => void failed.push(p) })
  return { talk, ws, out, heard, failed, say: (m: object) => ws.onmessage!({ data: JSON.stringify(m) }) }
}
const word = { text: 'Hi', start: 0, end: 1 }

test('the sound goes as 16 bit pieces, loud peaks cut', () => {
  assert.deepEqual([...new Int16Array(pcm16(new Float32Array([0, 1, -1, 3, 0.5])))], [0, 32767, -32767, 32767, 16384])
})

test('words of the present recording count, those of the one before do not', async () => {
  const s = setup()
  s.say({ ready: true })
  await s.talk.ready
  s.talk.open()
  s.talk.sound(new Float32Array(1600))
  assert.equal(s.talk.seconds, 0.1)
  s.say({ id: 1, words: [word], upTo: 0.56 })
  s.talk.open()
  assert.equal(s.talk.seconds, 0)
  s.say({ id: 1, words: [word, word], upTo: 1.12 })
  assert.deepEqual(s.heard, [[[word], 0.56]])
  assert.deepEqual([s.out[0], s.out[2]], ['{"open":1}', '{"open":2}'])
})

test('each question gets its own answer', async () => {
  const s = setup()
  const [a, b] = [s.talk.finished('one'), s.talk.finished('two')]
  s.say({ answer: 2, p: 0.2 })
  s.say({ answer: 1, p: 0.1 })
  assert.deepEqual(await Promise.all([a, b]), [0.1, 0.2])
})

test('a full service and a lost one are told apart; our own end is no problem', () => {
  const full = setup()
  full.ws.onclose!({ code: 4429 })
  assert.deepEqual(full.failed, ['busy'])
  const lost = setup()
  lost.ws.onclose!({ code: 1006 })
  assert.deepEqual(lost.failed, ['failed'])
  const own = setup()
  own.talk.end()
  assert.deepEqual(own.failed, [])
})
