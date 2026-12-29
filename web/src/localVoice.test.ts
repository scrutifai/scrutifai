import { test, mock, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { LocalVoice, SEND_MS, SHORT_EXTRA_MS, interruption, type HeardWord, type Listener, type ListenerEvents } from './localVoice.ts'
import type { SendWhen } from './voicePause.ts'

const flush = () => new Promise<void>((r) => setImmediate(r))
function tick(ms: number) {
  for (let left = ms; left > 0; left -= 10) mock.timers.tick(Math.min(10, left))
}

function setup(sendResult: () => Promise<boolean> = async () => true) {
  let ev: ListenerEvents | null = null
  const l = { cuts: 0, stopped: false }
  const listener: Listener = {
    start: (e) => void (ev = e),
    cut: () => void (l.cuts += 1),
    stop: () => void (l.stopped = true),
  }
  let finish: (() => void) | null = null
  const speaker = {
    spoken: [] as string[],
    stops: 0,
    get speaking() {
      return finish !== null
    },
    speak(text: string) {
      speaker.spoken.push(text)
      return new Promise<void>((r) => (finish = () => ((finish = null), r())))
    },
    stop() {
      speaker.stops += 1
      finish?.()
    },
    end: () => finish?.(),
    log: [] as string[],
    canPause: true,
    pause: () => speaker.canPause && (speaker.log.push('pause'), true),
    resume: () => void speaker.log.push('resume'),
  }
  const sent: string[] = []
  const boxes: string[] = []
  const counts: (number | null)[] = []
  const choice = { when: 'normal' as SendWhen }
  const v = new LocalVoice({
    listener,
    speaker,
    heard: (t) => boxes.push(t),
    send: (t) => (sent.push(t), sendResult()),
    sendWhen: () => choice.when,
    countdown: (ms) => counts.push(ms),
  })
  v.start()
  ev!.ready()
  // Words said now, one every 200 ms; the voice then ends. `p`: how finished the listener thinks it is.
  let all: HeardWord[] = []
  const say = (text: string, p: number | null = 0.9) => {
    ev!.sound(true, Date.now())
    const more = text.split(' ').map((w, i) => ({ text: w, start: Date.now() + i * 200, end: Date.now() + i * 200 + 180 }))
    tick(more.length * 200)
    all = [...all, ...more]
    ev!.words(all)
    ev!.sound(false, Date.now())
    const quietAt = Date.now()
    tick(400)
    ev!.caughtUp(Date.now())
    if (p !== null) ev!.turn(p, Date.now())
    return quietAt
  }
  return { v, l, listener, speaker, sent, boxes, counts, choice, say, forget: () => (all = []), ev: () => ev! }
}

beforeEach(() => mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 }))
afterEach(() => mock.timers.reset())

test('a finished sentence goes soon after the last word, an unfinished one waits', () => {
  const a = setup()
  a.say('Make a poster.', 0.9)
  tick(SEND_MS.normal.done - 400 - 20)
  assert.deepEqual(a.sent, [])
  tick(30)
  assert.deepEqual(a.sent, ['Make a poster.'])
  const b = setup()
  b.say('Make a poster for...', 0.2)
  tick(SEND_MS.normal.open - 400 - 20)
  assert.deepEqual(b.sent, [])
  tick(30)
  assert.deepEqual(b.sent, ['Make a poster for'])
})

test('a short answer does not wait long: the listener cannot judge a few words well', () => {
  const s = setup()
  s.say('Yes, do that.', 0.1)
  tick(SEND_MS.normal.done + SHORT_EXTRA_MS - 400 - 20)
  assert.deepEqual(s.sent, [])
  tick(30)
  assert.deepEqual(s.sent, ['Yes, do that.'])
})

test('a second look that says finished shortens the wait', () => {
  const s = setup()
  s.say('Make a poster.', 0.3)
  s.ev().turn(0.7, Date.now())
  tick(SEND_MS.normal.done - 400 + 10)
  assert.deepEqual(s.sent, ['Make a poster.'])
})

test('a listener that is asked: the words count as unfinished until its answer, and its own waits hold', async () => {
  const s = setup()
  const asked: string[] = []
  let answer = (_: number) => {}
  s.listener.waits = { ...SEND_MS, normal: { done: 1600, open: 3000 } }
  s.listener.finished = (text) => {
    asked.push(text)
    return new Promise((r) => (answer = r))
  }
  s.say('Make a poster for the fair.', null)
  const late = answer
  s.say('And for the', null)
  late(0.9) // about words that have changed since then: does not count
  await flush()
  tick(3000 - 400 - 20)
  assert.deepEqual(s.sent, [])
  tick(30)
  assert.equal(s.sent.length, 1)
  await flush()
  s.forget()
  tick(100)
  s.say('Make another one, a red one.', null)
  answer(0.9)
  await flush()
  tick(1600 - 400 - 20)
  assert.equal(s.sent.length, 1)
  tick(40)
  assert.deepEqual(s.sent, ['Make a poster for the fair. And for the', 'Make another one, a red one.'])
  assert.deepEqual(asked, ['Make a poster for the fair.', 'Make a poster for the fair. And for the', 'Make another one, a red one.'])
})

test('nothing goes while the voice goes on, or while the listener is behind the voice', () => {
  const s = setup()
  s.ev().sound(true, Date.now())
  s.ev().words([{ text: 'Make', start: Date.now(), end: Date.now() + 100 }])
  tick(20_000)
  assert.deepEqual(s.sent, [])
  s.ev().sound(false, Date.now())
  tick(20_000) // quiet, but the listener has not worked through it
  assert.deepEqual(s.sent, [])
  s.ev().caughtUp(Date.now())
  tick(1100)
  assert.deepEqual(s.sent, ['Make'])
})

test('talking again takes the countdown back and the words join', () => {
  const s = setup()
  s.say('Make a poster.')
  tick(300)
  assert.equal(typeof s.counts.at(-1), 'number')
  s.ev().sound(true, Date.now())
  assert.equal(s.counts.at(-1), null)
  s.say('For the school fair.')
  tick(2000)
  assert.deepEqual(s.sent, ['Make a poster. For the school fair.'])
})

test('words said while a message is being sent are kept for the next one', async () => {
  let done: (ok: boolean) => void = () => {}
  const s = setup(() => new Promise((r) => (done = r)))
  s.say('First message.')
  tick(2000)
  assert.equal(s.l.cuts, 1)
  s.forget()
  s.say('And one more thing.')
  assert.equal(s.boxes.at(-1), 'First message.')
  done(true)
  await flush()
  s.v.clear() // the page empties its box after a send
  tick(60)
  assert.equal(s.boxes.at(-1), 'And one more thing.')
  tick(3000)
  assert.deepEqual(s.sent, ['First message.', 'And one more thing.'])
})

test('a message that could not be sent stays in the box', async () => {
  const s = setup(async () => false)
  s.say('First message.')
  tick(2000)
  await flush()
  tick(60)
  s.forget()
  s.say('More.')
  assert.equal(s.boxes.at(-1), 'First message. More.')
})

test('manual: only the word "send" after a pause sends, without that word', () => {
  const s = setup()
  s.choice.when = 'manual'
  s.say('Which file should I send.')
  tick(20_000)
  assert.deepEqual(s.sent, [])
  s.say('Send.', 0.1)
  tick(1000)
  assert.deepEqual(s.sent, ['Which file should I send.'])
})

test('a reply waits for the person, and is read once their message is gone', async () => {
  const s = setup()
  s.say('Make a poster.')
  s.v.say('A reply', 'Lead')
  assert.deepEqual(s.speaker.spoken, [])
  tick(2000)
  await flush()
  tick(60)
  assert.deepEqual(s.speaker.spoken, ['A reply'])
})

test('talking over a reply stops it, and what was said becomes the message', async () => {
  const s = setup()
  s.v.say('I will start with the poster and then the leaflet', 'Lead')
  s.forget()
  s.say('no make the leaflet first')
  assert.equal(s.speaker.stops, 1)
  await flush()
  assert.equal(s.v.speaking, false)
  tick(3000)
  assert.deepEqual(s.sent, ['no make the leaflet first'])
})

test('the first word said over a reply is kept when the listener places it a little earlier later on', async () => {
  const s = setup()
  s.v.say('I will start with the poster', 'Lead')
  const t = Date.now()
  const w = (text: string, start: number) => ({ text, start: t + start, end: t + start + 150 })
  s.ev().sound(true, t)
  s.ev().words([w('poster', 100), w('Tell', 900), w('me', 1100)])
  s.ev().words([w('poster', 100), w('Tell', 900), w('me', 1100)])
  assert.equal(s.speaker.stops, 1)
  await flush()
  s.ev().words([w('poster', 90), w('Tell', 700), w('me', 1000), w('more', 1200)])
  assert.equal(s.boxes.at(-1), 'Tell me more')
})

test('the first word said over a reply is kept when the reply has it too', async () => {
  const s = setup()
  s.v.say('I will plan the work and tell the others', 'Lead')
  s.forget()
  s.say('Tell me which file is right')
  await flush()
  assert.equal(s.boxes.at(-1), 'Tell me which file is right')
  const b = setup()
  b.v.say('I will plan the work', 'Lead')
  b.say('I will not print this')
  await flush()
  assert.equal(b.boxes.at(-1), 'not print this')
})

test('words begun just before a reply ends are kept whole, the end of the reply is not', async () => {
  const s = setup()
  s.v.say('I will start with the poster', 'Lead')
  const t = Date.now()
  const w = (text: string, start: number) => ({ text, start: t + start, end: t + start + 150 })
  s.ev().sound(true, t)
  s.ev().words([w('the', 0), w('poster', 200)])
  tick(1000)
  s.speaker.end()
  await flush()
  assert.equal(s.boxes.at(-1), '')
  s.ev().words([w('the', 0), w('poster', 200), w('Open', 800), w('the', 1000), w('spreadsheet', 1200)])
  assert.equal(s.boxes.at(-1), 'Open the spreadsheet')
})

test('a first wrong guess at the reply in the microphone does not stop it, the same words twice do', () => {
  const s = setup()
  s.v.say('I will start with the poster', 'Lead')
  const t = Date.now()
  const w = (text: string, i: number) => ({ text, start: t + i * 200, end: t + i * 200 + 150 })
  s.ev().sound(true, t)
  s.ev().words([w('not', 0), w('be', 1), w('there.', 2)])
  s.ev().words([w('will', 0), w('start', 1)])
  assert.equal(s.speaker.stops, 0)
  s.ev().words([w('will', 0), w('start', 1), w('make', 2), w('leaflets', 3)])
  assert.equal(s.speaker.stops, 0)
  s.ev().words([w('will', 0), w('start', 1), w('make', 2), w('leaflets', 3), w('first', 4)])
  assert.equal(s.speaker.stops, 1)
})

test('a message after a reply keeps its first words, also when the reply had them', async () => {
  const s = setup()
  s.v.say('I heard: please make a poster', 'Lead')
  s.speaker.end()
  await flush()
  tick(1000)
  s.say('Please make a leaflet for tomorrow.')
  assert.equal(s.boxes.at(-1), 'Please make a leaflet for tomorrow.')
})

test('the reply heard through the speakers and a short "mm-hm" do not stop it', () => {
  const s = setup()
  s.v.say('I will start with the poster and then the leaflet', 'Lead')
  s.say('I will start with the poster')
  s.say('mm-hm okay')
  assert.equal(s.speaker.stops, 0)
  tick(20_000)
  assert.deepEqual(s.sent, [])
})

test('"stop" stops a reply and is not sent as a message', async () => {
  const s = setup()
  s.v.say('I will start with the poster', 'Lead')
  s.forget()
  s.say('Stop.')
  assert.equal(s.speaker.stops, 1)
  await flush()
  tick(20_000)
  assert.deepEqual(s.sent, [])
})

test('"stop" with no reply being read is a message like any other', () => {
  const s = setup()
  s.say('Stop.')
  tick(3000)
  assert.deepEqual(s.sent, ['Stop.'])
})

test('interruption: where the person begins', () => {
  const reply = 'I will make the poster for the fair first.'
  assert.equal(interruption(['I', 'will', 'make', 'the'], reply), -1)
  assert.equal(interruption(['I', 'will', 'bake', 'the', 'poster'], reply), -1) // one word misheard
  assert.equal(interruption(['I', 'will', 'change', 'the', 'colour'], reply), 2)
  assert.equal(interruption(['the', 'poster', 'Wait'], reply), 2)
  assert.equal(interruption(['hold', 'on'], reply), 0)
  assert.equal(interruption(['stop'], 'We stop at noon'), 0)
  assert.equal(interruption(['We', 'stop', 'at'], 'We stop at noon'), -1)
  assert.equal(interruption(['noon', 'stop'], 'We stop at noon'), 1)
  assert.equal(interruption(['W', 'two', 'checks', 'them'], 'W2 checks them'), -1) // read aloud as two words
  assert.equal(interruption(['three', 'files', 'ready'], 'The 3 files are ready'), -1)
})

// The microphone's sound for `ms`, `rms` loud, in pieces of 60 ms.
function sound(s: ReturnType<typeof setup>, ms: number, rms: number) {
  for (let left = ms; left > 0; left -= 60) {
    s.ev().level(rms)
    tick(60)
  }
}
async function reading(s: ReturnType<typeof setup>, reply = 'I will make the poster and share it with the team') {
  s.v.say(reply, 'Lead')
  await flush()
  assert.equal(s.v.speaking, true)
}

test('a voice over a reply pauses it at once, and a voice that goes on stops it before any word is known', async () => {
  const s = setup()
  await reading(s)
  sound(s, 300, 0)
  s.ev().sound(true, Date.now())
  sound(s, 360, 0.1)
  assert.deepEqual(s.speaker.log, ['pause'])
  assert.equal(s.speaker.stops, 0)
  sound(s, 600, 0.1)
  assert.equal(s.speaker.stops, 1)
  await flush()
  const said = Date.now() - 900
  s.ev().words(['will', 'Make', 'it', 'blue'].map((text, i) => ({ text, start: said + (i ? i - 1 : -3) * 200, end: said + (i || -2) * 200 })))
  s.ev().sound(false, Date.now())
  s.ev().caughtUp(Date.now() + 400)
  assert.equal(s.boxes.at(-1), 'Make it blue') // the reply's own word before it is not the person's
})

test('the reply heard through the speakers pauses it once: it goes on, and only a louder voice counts then', async () => {
  const s = setup()
  await reading(s)
  s.ev().sound(true, Date.now())
  sound(s, 360, 0.1)
  s.ev().sound(false, Date.now()) // silent, so it was the reply itself
  s.ev().words([{ text: 'I', start: Date.now() - 300, end: Date.now() - 200 }])
  sound(s, 1200, 0.001) // the listener is a second behind
  s.ev().caughtUp(Date.now())
  assert.deepEqual(s.speaker.log, ['pause', 'resume'])
  s.ev().sound(true, Date.now())
  sound(s, 3000, 0.1)
  assert.deepEqual(s.speaker.log, ['pause', 'resume'])
  assert.equal(s.speaker.stops, 0)
  sound(s, 960, 0.3)
  assert.equal(s.speaker.stops, 1)
})

test('a click is no voice, and a lost connection does not leave the reply paused', async () => {
  const s = setup()
  await reading(s)
  s.ev().sound(true, Date.now())
  sound(s, 120, 0.3)
  s.ev().sound(false, Date.now())
  sound(s, 600, 0.01)
  assert.deepEqual(s.speaker.log, [])
  s.ev().sound(true, Date.now())
  sound(s, 360, 0.3)
  s.ev().sound(false, Date.now())
  tick(3100)
  assert.deepEqual(s.speaker.log, ['pause', 'resume'])
})

test('a reading voice that cannot pause is stopped by words alone', async () => {
  const s = setup()
  s.speaker.canPause = false
  await reading(s)
  s.ev().sound(true, Date.now())
  sound(s, 3000, 0.3)
  assert.equal(s.speaker.stops, 0)
})

test('off: nothing is sent or read afterwards', () => {
  const s = setup()
  s.say('Make a poster.')
  s.v.stop()
  tick(20_000)
  assert.deepEqual(s.sent, [])
  assert.equal(s.l.stopped, true)
})

test('"goodbye" is a message like any other', () => {
  const s = setup()
  s.say('Goodbye.')
  tick(3000)
  assert.equal(s.v.on, true)
  assert.deepEqual(s.sent, ['Goodbye.'])
})
