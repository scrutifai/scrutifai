import { test, mock, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { ASK_MS, BEHIND_MS, BLIND_MS, COUNTDOWN_MS, HandsFree, handsFreeOffered, newToRead, readAloud, voicePartner, type RecognitionLike } from './handsFree.ts'
import { voiceLang } from './voice.ts'
import { PAUSE_MS, type SendWhen } from './voicePause.ts'
import type { Sound } from './soundLevel.ts'
import type { Speaker } from './speaker.ts'
import type { TeamMember, TeamMessage } from './team.ts'

// A fake of the browser's SpeechRecognition: `hear` delivers results as Chrome does (everything since start).
class FakeRecognition implements RecognitionLike {
  lang = ''
  continuous = false
  interimResults = false
  onresult: RecognitionLike['onresult'] = null
  onerror: RecognitionLike['onerror'] = null
  onend: RecognitionLike['onend'] = null
  started = false
  aborted = false
  start() {
    this.started = true
  }
  stops = 0
  stuck = false // the connection stalls: a stop is never answered
  private last: string[] = []
  // Chrome answers a stop with the last words marked final, then ends.
  stop() {
    this.stops += 1
    if (this.stuck) return
    if (this.last.length) this.hear(...this.last)
    this.onend?.()
  }
  abort() {
    this.aborted = true
  }
  /** Final words. */
  hear(...parts: string[]) {
    this.last = parts
    this.onresult?.({ results: parts.map((t) => Object.assign([{ transcript: t }], { isFinal: true })) })
  }
  /** The last part is not final yet. */
  hearing(...parts: string[]) {
    this.last = parts
    this.onresult?.({ results: parts.map((t, i) => Object.assign([{ transcript: t }], { isFinal: i < parts.length - 1 })) })
  }
  get live() {
    return this.started && !this.aborted
  }
}

// A fake Speaker: it speaks until `end()` or `stop()`.
function fakeSpeaker() {
  let finish: (() => void) | null = null
  const s = {
    spoken: [] as [string, string][],
    stops: 0,
    get speaking() {
      return finish !== null
    },
    speak(text: string, member: string) {
      s.spoken.push([text, member])
      return new Promise<void>((resolve) => {
        finish = () => {
          finish = null
          resolve()
        }
      })
    },
    stop() {
      s.stops += 1
      finish?.()
    },
    end() {
      finish?.()
    },
  }
  return s satisfies Speaker & { end(): void }
}

// In small steps: a timer set by another timer's end must run too.
function tick(ms: number) {
  for (let left = ms; left > 0; left -= 10) mock.timers.tick(Math.min(10, left))
}

const flush = () => new Promise<void>((r) => setImmediate(r))

// With no meter a send comes this long after the last new word.
const BLIND_SEND = PAUSE_MS.normal + BLIND_MS + COUNTDOWN_MS

function setup(sendResult: boolean | (() => Promise<boolean>) = true, meter = false) {
  const recs: FakeRecognition[] = []
  const sent: string[] = []
  const heard: string[] = []
  const speaker = fakeSpeaker()
  const counts: (number | null)[] = []
  const choice = { when: 'normal' as SendWhen }
  let sound: ((s: Sound, at?: number) => void) | null = null
  const hf = new HandsFree({
    lang: 'en-GB',
    makeRecognition: () => {
      const r = new FakeRecognition()
      recs.push(r)
      return r
    },
    makeMeter: () => (meter ? { start: (on) => void (sound = on), stop: () => void (sound = null) } : null),
    sendWhen: () => choice.when,
    countdown: (ms) => counts.push(ms),
    speaker,
    heard: (t) => heard.push(t),
    send: async (t) => {
      sent.push(t)
      return typeof sendResult === 'function' ? sendResult() : sendResult
    },
  })
  const rec = () => recs[recs.length - 1]
  const listening = () => recs.filter((r) => r.live).length
  return { hf, recs, rec, sent, heard, speaker, listening, counts, choice, sound: (s: Sound, at?: number) => sound?.(s, at), metering: () => sound !== null }
}

beforeEach(() => mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 }))
afterEach(() => mock.timers.reset())

test('hands-free listens in English, continuously, with words as they come', () => {
  const { hf, rec } = setup()
  hf.start()
  assert.equal(rec().lang, 'en-GB')
  assert.equal(rec().continuous, true)
  assert.equal(rec().interimResults, true)
  assert.equal(rec().live, true)
})

test('with no sound meter a longer pause after the last new word sends the words, then listening resumes', async () => {
  const { hf, rec, recs, sent, heard, listening } = setup()
  hf.start()
  rec().hear('hello ', 'team')
  assert.deepEqual(heard, ['hello team'])
  tick(BLIND_SEND - 1)
  assert.deepEqual(sent, [])
  tick(1)
  assert.deepEqual(sent, ['hello team'])
  assert.equal(recs[0].aborted, true) // nothing more goes into the message being sent
  await flush()
  assert.equal(recs.length, 2)
  assert.equal(listening(), 1)
  rec().hear('next one')
  assert.equal(heard.at(-1), 'next one') // the sent words are gone
})

test('more speech restarts the pause', () => {
  const { hf, rec, sent } = setup()
  hf.start()
  rec().hear('make a')
  tick(BLIND_SEND - 100)
  rec().hear('make a', ' poster')
  tick(BLIND_SEND - 100)
  assert.deepEqual(sent, [])
  tick(100)
  assert.deepEqual(sent, ['make a poster'])
})

test('empty speech sends nothing', () => {
  const { hf, rec, sent } = setup()
  hf.start()
  tick(5000)
  rec().hear('   ')
  tick(5000)
  assert.deepEqual(sent, [])
})

test('words sent or cleared by hand are not sent again', () => {
  const { hf, rec, recs, sent, heard } = setup()
  hf.start()
  rec().hear('typed send')
  hf.clear()
  tick(BLIND_SEND * 2)
  assert.deepEqual(sent, [])
  assert.equal(recs.length, 2) // the words still on their way are dropped
  rec().hear('fresh')
  assert.equal(heard.at(-1), 'fresh')
})

test('words heard before the browser restarts listening are kept', () => {
  const { hf, rec, recs, sent } = setup()
  hf.start()
  rec().hear('first part')
  rec().stop() // Chrome ended recognition by itself
  assert.equal(recs.length, 2)
  rec().hear('second part')
  tick(BLIND_SEND)
  assert.deepEqual(sent, ['first part second part'])
})

test('words that could not be sent are kept for the next pause', async () => {
  const { hf, rec, sent } = setup(false)
  hf.start()
  rec().hear('try this')
  tick(BLIND_SEND)
  await flush()
  rec().hear('again')
  tick(BLIND_SEND)
  assert.deepEqual(sent, ['try this', 'try this again'])
})

test('switching off stops listening and sends nothing more', () => {
  const { hf, rec, sent, listening } = setup()
  hf.start()
  rec().hear('half a sentence')
  hf.stop()
  tick(5000)
  assert.deepEqual(sent, [])
  assert.equal(listening(), 0)
})

test('a blocked microphone switches hands-free off', () => {
  const problems: unknown[] = []
  const recs: FakeRecognition[] = []
  const hf = new HandsFree({
    lang: 'en-GB',
    makeRecognition: () => {
      const r = new FakeRecognition()
      recs.push(r)
      return r
    },
    speaker: fakeSpeaker(),
    heard: () => {},
    send: async () => true,
    failed: (p) => problems.push(p),
  })
  hf.start()
  recs[0].onerror?.({ error: 'no-speech' })
  assert.equal(hf.on, true)
  recs[0].onerror?.({ error: 'not-allowed' })
  assert.equal(hf.on, false)
  assert.deepEqual(problems, ['blocked'])
})

// ---- when a message is sent ----

// The person speaks for `ms`, and the words arrive while they do.
function say(x: ReturnType<typeof setup>, words: string, ms = 1000) {
  x.sound('loud')
  tick(ms)
  x.rec().hearing(words)
  x.sound('quiet')
}

test('quiet for the pause, then a countdown, then the message goes', () => {
  const x = setup(true, true)
  x.hf.start()
  x.sound('quiet')
  say(x, 'make a poster')
  tick(1250)
  x.rec().hear('make a poster') // Chrome marks the words final about 1.25 s after the voice stops
  tick(PAUSE_MS.normal - 1250 - 1)
  assert.deepEqual(x.counts, [])
  tick(1)
  assert.deepEqual(x.counts, [COUNTDOWN_MS])
  tick(COUNTDOWN_MS - 1)
  assert.deepEqual(x.sent, [])
  tick(1)
  assert.deepEqual(x.sent, ['make a poster'])
  assert.equal(x.recs[0].stops, 0) // the recognizer did not have to be asked
})

test('the pause counts from the end of the voice, not from when the meter was sure of it', () => {
  const x = setup(true, true)
  x.hf.start()
  x.sound('loud')
  tick(1000)
  x.rec().hear('make a poster')
  const ended = Date.now()
  tick(300)
  x.sound('quiet', ended)
  tick(PAUSE_MS.normal - 300 + COUNTDOWN_MS)
  assert.deepEqual(x.sent, ['make a poster'])
})

test('an internet stall sends nothing while the person still talks', () => {
  const x = setup(true, true)
  x.hf.start()
  x.sound('loud')
  tick(1000)
  x.rec().hear('I need a report')
  tick(20000) // no words arrive, the microphone still hears the voice
  assert.deepEqual(x.sent, [])
  assert.deepEqual(x.counts, [])
})

test('an internet stall sends nothing after the person stopped, until the words are complete', () => {
  const x = setup(true, true)
  x.hf.start()
  x.sound('loud')
  tick(1000)
  x.rec().hear('I need a report')
  tick(3000) // more was said, and none of it has arrived
  x.recs[0].stuck = true
  x.sound('quiet')
  tick(PAUSE_MS.normal + BEHIND_MS - 10)
  assert.equal(x.recs[0].stops, 0) // it goes on listening: a stop would lose what is said next
  tick(10)
  assert.equal(x.recs[0].stops, 1) // it was asked for the rest
  tick(COUNTDOWN_MS + 1000)
  assert.deepEqual(x.sent, [])
  x.rec().hear('I need a report', ' about the weather')
  x.rec().onend?.()
  tick(PAUSE_MS.normal + COUNTDOWN_MS)
  assert.deepEqual(x.sent, ['I need a report about the weather'])
})

test('a stall that ends before the recognizer is asked costs nothing: the late words join and the message goes whole', () => {
  const x = setup(true, true)
  x.hf.start()
  say(x, 'I want you to')
  tick(1000)
  x.sound('loud')
  tick(1500)
  x.sound('quiet')
  tick(PAUSE_MS.normal + BEHIND_MS / 2)
  x.rec().hear('I want you to compare the printers')
  tick(PAUSE_MS.normal + COUNTDOWN_MS)
  assert.deepEqual(x.sent, ['I want you to compare the printers'])
  assert.equal(x.recs[0].stops, 0)
})

test('words said while the recognizer was finishing are missing, so the message is kept and not sent by itself', () => {
  const x = setup(true, true)
  x.hf.start()
  say(x, 'I want you to')
  x.recs[0].stuck = true
  tick(PAUSE_MS.normal)
  assert.equal(x.recs[0].stops, 1)
  x.sound('loud')
  tick(1000)
  x.sound('quiet')
  x.rec().hear('I want you to look') // its last words, from before
  x.rec().onend?.()
  tick(60000)
  assert.deepEqual(x.sent, [])
  say(x, 'compare the printers')
  x.rec().hear('compare the printers')
  tick(PAUSE_MS.normal + COUNTDOWN_MS)
  assert.deepEqual(x.sent, ['I want you to look compare the printers'])
})

test('a recognizer that never answers is started again, with the words kept and not sent', () => {
  const x = setup(true, true)
  x.hf.start()
  say(x, 'I need a')
  x.recs[0].stuck = true
  tick(PAUSE_MS.normal + ASK_MS)
  assert.equal(x.recs[0].aborted, true)
  assert.equal(x.recs.length, 2)
  assert.equal(x.listening(), 1)
  assert.deepEqual(x.sent, [])
  say(x, 'report')
  tick(PAUSE_MS.normal + COUNTDOWN_MS)
  assert.deepEqual(x.sent, ['I need a report'])
})

test('words not final when the pause is over are asked for, and go out final', () => {
  const x = setup(true, true)
  x.choice.when = 'short'
  x.hf.start()
  say(x, 'make a poster')
  tick(PAUSE_MS.short)
  assert.equal(x.recs[0].stops, 1)
  assert.equal(x.listening() >= 1, true) // listening again at once
  tick(COUNTDOWN_MS)
  assert.deepEqual(x.sent, ['make a poster'])
})

test('talking again during the countdown stops it, and the new words join the message', () => {
  const x = setup(true, true)
  x.hf.start()
  say(x, 'make a poster')
  x.rec().hear('make a poster')
  tick(PAUSE_MS.normal + COUNTDOWN_MS / 2)
  x.sound('loud')
  assert.deepEqual(x.counts, [COUNTDOWN_MS, null])
  tick(1500)
  x.rec().hear('make a poster', ' for the school')
  x.sound('quiet')
  assert.deepEqual(x.sent, [])
  tick(PAUSE_MS.normal + COUNTDOWN_MS)
  assert.deepEqual(x.sent, ['make a poster for the school'])
})

test('new words during the countdown stop it too', () => {
  const x = setup()
  x.hf.start()
  x.rec().hear('make a poster')
  tick(PAUSE_MS.normal + BLIND_MS + 100)
  x.rec().hearing('make a poster', ' for')
  assert.deepEqual(x.counts, [COUNTDOWN_MS, null])
  tick(COUNTDOWN_MS)
  assert.deepEqual(x.sent, [])
})

test('a meter that did not hear the voice of the words is not believed: the longer pause holds', () => {
  const x = setup(true, true)
  x.hf.start()
  x.sound('quiet') // the microphone gives the meter nothing
  tick(5000)
  x.rec().hear('make a poster')
  tick(BLIND_SEND - 1)
  assert.deepEqual(x.sent, [])
  tick(1)
  assert.deepEqual(x.sent, ['make a poster'])
})

test('the pause choice sets how long the quiet must be', () => {
  for (const when of ['short', 'normal', 'long'] as const) {
    const x = setup(true, true)
    x.choice.when = when
    x.hf.start()
    say(x, 'hello')
    x.rec().hear('hello')
    tick(PAUSE_MS[when] + COUNTDOWN_MS - 1)
    assert.deepEqual(x.sent, [], when)
    tick(1)
    assert.deepEqual(x.sent, ['hello'], when)
    x.hf.stop()
  }
  assert.ok(PAUSE_MS.short < PAUSE_MS.normal && PAUSE_MS.normal < PAUSE_MS.long)
})

test('manual: a pause never sends, a spoken "send" does, without the word itself', () => {
  const x = setup(true, true)
  x.choice.when = 'manual'
  x.hf.start()
  say(x, 'make a poster')
  x.rec().hear('make a poster')
  tick(60000)
  assert.deepEqual(x.sent, [])
  x.sound('loud')
  tick(400)
  x.rec().hearing('make a poster', ' send')
  assert.equal(x.heard.at(-1), 'make a poster')
  x.sound('quiet')
  tick(PAUSE_MS.short + COUNTDOWN_MS)
  assert.deepEqual(x.sent, ['make a poster'])
})

test('manual: words after "send" take the command back', () => {
  const x = setup(true, true)
  x.choice.when = 'manual'
  x.hf.start()
  say(x, 'make a poster')
  x.rec().hear('make a poster', ' send')
  tick(PAUSE_MS.short + 100)
  x.sound('loud')
  tick(400)
  x.rec().hear('make a poster', ' send', ' it to Tom')
  x.sound('quiet')
  tick(60000)
  assert.deepEqual(x.sent, [])
  assert.equal(x.heard.at(-1), 'make a poster send it to Tom')
})

test('a key sends at once, in every mode', () => {
  const x = setup(true, true)
  x.choice.when = 'manual'
  x.hf.start()
  x.hf.sendNow()
  assert.deepEqual(x.sent, []) // nothing said yet
  say(x, 'make a poster')
  x.hf.sendNow()
  assert.deepEqual(x.sent, ['make a poster'])
})

test('a change of the pause choice counts from the next moment on', () => {
  const x = setup(true, true)
  x.choice.when = 'manual'
  x.hf.start()
  say(x, 'hello')
  x.rec().hear('hello')
  tick(10000)
  x.choice.when = 'normal'
  x.hf.choiceChanged()
  tick(COUNTDOWN_MS + 10)
  assert.deepEqual(x.sent, ['hello'])
})

test('the meter runs only while voice mode is on', () => {
  const x = setup(true, true)
  assert.equal(x.metering(), false)
  x.hf.start()
  assert.equal(x.metering(), true)
  x.hf.stop()
  assert.equal(x.metering(), false)
})

test('a reply read aloud does not count as the person talking', async () => {
  const x = setup(true, true)
  x.hf.start()
  x.hf.say('On it.', 'Lead')
  x.sound('loud')
  tick(3000)
  x.speaker.end()
  x.sound('quiet')
  await flush()
  say(x, 'thanks')
  x.rec().hear('thanks')
  tick(PAUSE_MS.normal + COUNTDOWN_MS)
  assert.equal(x.rec().stops, 0)
  assert.deepEqual(x.sent, ['thanks'])
})

// ---- R1 echo ----

test('R1: listening pauses while a reply is read and resumes after it ends', async () => {
  const { hf, recs, speaker, listening } = setup()
  hf.start()
  assert.equal(listening(), 1)
  hf.say('The plan is ready.', 'Lead')
  assert.deepEqual(speaker.spoken, [['The plan is ready.', 'Lead']])
  assert.equal(hf.speaking, true)
  assert.equal(listening(), 0)
  assert.equal(recs[0].aborted, true)
  speaker.end()
  await flush()
  assert.equal(hf.speaking, false)
  assert.equal(listening(), 1)
  assert.equal(recs.length, 2)
})

test('the reply being read and its member are known while the voice plays, for the page to show', async () => {
  const { hf, speaker } = setup()
  hf.start()
  assert.equal(hf.reading, null)
  hf.say('On it.', 'W3')
  assert.deepEqual(hf.reading, { text: 'On it.', member: 'W3' })
  speaker.end()
  await flush()
  assert.equal(hf.reading, null)
})

test('R1: replies are read one after another, listening resumes after the last', async () => {
  const { hf, speaker, listening } = setup()
  hf.start()
  hf.say('One.', 'Lead')
  hf.say('Two.', 'W1')
  assert.equal(speaker.spoken.length, 1)
  speaker.end()
  await flush()
  assert.deepEqual(speaker.spoken.at(-1), ['Two.', 'W1'])
  assert.equal(listening(), 0)
  speaker.end()
  await flush()
  assert.equal(listening(), 1)
})

test('a reply waits while the person has unsent words, and is read after they are sent', async () => {
  const { hf, rec, sent, speaker } = setup()
  hf.start()
  rec().hear('I want the')
  hf.say('Done.', 'W1')
  assert.deepEqual(speaker.spoken, [])
  tick(BLIND_SEND)
  assert.deepEqual(sent, ['I want the'])
  await flush()
  assert.deepEqual(speaker.spoken, [['Done.', 'W1']])
})

// ---- R3 barge-in ----

test('R3: a tap stops the voice at once, drops the queued replies and resumes listening', async () => {
  const { hf, speaker, listening } = setup()
  hf.start()
  hf.say('A long answer.', 'Lead')
  hf.say('Another one.', 'W2')
  hf.bargeIn()
  assert.equal(speaker.stops, 1)
  await flush()
  assert.equal(hf.speaking, false)
  assert.equal(speaker.spoken.length, 1) // the queued one is not read
  assert.equal(listening(), 1)
})

test('R3: a tap while nothing is read keeps listening', () => {
  const { hf, speaker, listening } = setup()
  hf.start()
  hf.bargeIn()
  assert.equal(speaker.stops, 0)
  assert.equal(listening(), 1)
})

test('switching off stops the voice too', async () => {
  const { hf, speaker, listening } = setup()
  hf.start()
  hf.say('Reading.', 'Lead')
  hf.stop()
  assert.equal(speaker.stops, 1)
  await flush()
  assert.equal(listening(), 0)
  hf.say('Not read.', 'Lead')
  assert.equal(speaker.spoken.length, 1)
})

// ---- English only ----

test('hands-free is offered only when the recognition language is English', () => {
  assert.equal(handsFreeOffered('en-GB', true), true)
  assert.equal(handsFreeOffered('en-US', true), true)
  assert.equal(handsFreeOffered('tr-TR', true), false)
  assert.equal(handsFreeOffered(null, true), false)
  assert.equal(handsFreeOffered('en-GB', false), false) // no speech recognition (Firefox)
  assert.equal(handsFreeOffered(voiceLang('tr', 'en-GB'), true), false)
  assert.equal(handsFreeOffered(voiceLang('so', 'en-GB'), true), false)
  assert.equal(handsFreeOffered(voiceLang('en', 'en-IN'), true), true)
})

// ---- R2 noise ----

let n = 0
const msg = (from: string, to: string, extra: Partial<TeamMessage> = {}): TeamMessage => ({
  id: `m${++n}`,
  ts: '2026-12-20T12:00:00Z',
  from,
  to,
  text: 'Some words.',
  files: [],
  ...extra,
})
const member = (label: string, role = 'worker'): TeamMember => ({ label, role, run_id: label, status: 'running', activity: 'quiet' })
const flat = [member('Lead', 'lead'), member('W1'), member('W2')]
const tree = [member('Lead', 'lead'), member('W1'), member('L1', 'lead'), member('L1·W1'), member('L1·W2')]

test("R2: a computer's tab reads only that computer's messages to the owner", () => {
  assert.equal(readAloud(msg('W1', 'owner'), 'W1', flat), true)
  assert.equal(readAloud(msg('W1', 'owner', { question: true }), 'W1', flat), true)
  assert.equal(readAloud(msg('W2', 'owner'), 'W1', flat), false) // another computer
  assert.equal(readAloud(msg('W1', 'Lead'), 'W1', flat), false) // worker to teammate
  assert.equal(readAloud(msg('Lead', 'W1'), 'W1', flat), false)
  assert.equal(readAloud(msg('owner', 'W1'), 'W1', flat), false) // the owner's own
  assert.equal(readAloud(msg('W1', '#team'), 'W1', flat), false) // a channel post
})

test("R2: #team reads the Lead's posts that name no teammate and replies to the owner", () => {
  assert.equal(readAloud(msg('Lead', '#team'), '#team', flat), true)
  assert.equal(readAloud(msg('Lead', '#team', { mentions: ['W2'] }), '#team', flat), false) // @W2: teammate traffic
  assert.equal(readAloud(msg('W1', '#team'), '#team', flat), false) // a worker's post
  assert.equal(readAloud(msg('W1', 'owner'), '#team', flat), true) // answered the owner with send_message
  assert.equal(readAloud(msg('W1', 'W2'), '#team', flat), false)
  assert.equal(readAloud(msg('owner', '#team'), '#team', flat), false)
})

test('R2: system lines and empty messages are never read', () => {
  assert.equal(readAloud(msg('system', '#team'), '#team', flat), false)
  assert.equal(readAloud(msg('Lead', '#team', { system: true }), '#team', flat), false)
  assert.equal(readAloud(msg('owner', 'Lead', { system: true }), 'Lead', flat), false)
  assert.equal(readAloud(msg('Lead', 'owner', { text: '  ' }), 'Lead', flat), false)
})

test("R2: a sub-Lead's channel reads its sub-Lead and its own group's replies only", () => {
  assert.equal(readAloud(msg('L1', '#L1'), '#L1', tree), true)
  assert.equal(readAloud(msg('L1·W1', '#L1'), '#L1', tree), false)
  assert.equal(readAloud(msg('Lead', '#team'), '#L1', tree), false) // another channel
  assert.equal(readAloud(msg('L1·W2', 'owner'), '#L1', tree), true)
  assert.equal(readAloud(msg('W1', 'owner'), '#L1', tree), false) // the main group
  assert.equal(readAloud(msg('L1', 'owner'), '#team', tree), true) // a sub-Lead is in #team
  assert.equal(readAloud(msg('L1·W1', 'owner'), '#team', tree), false) // its workers are not
  assert.equal(readAloud(msg('L1·W1', 'owner'), 'L1·W1', tree), true)
})

test('R2: only messages that arrive after hands-free was switched on are read, never another tab later', () => {
  const backlog = [msg('Lead', 'owner'), msg('Lead', 'owner')]
  const seen = new Set(backlog.map((m) => m.id))
  assert.deepEqual(newToRead(backlog, seen, 'Lead', flat), [])
  const fresh = msg('Lead', 'owner')
  const elsewhere = msg('W1', 'owner')
  const all = [...backlog, fresh, elsewhere]
  assert.deepEqual(newToRead(all, seen, 'Lead', flat), [fresh])
  // Switching to W1's tab does not read what arrived there before.
  assert.deepEqual(newToRead(all, seen, 'W1', flat), [])
  assert.deepEqual(newToRead(all, seen, 'Lead', flat), []) // nothing twice
})

test('voicePartner: the person voice mode started with, whatever tab is shown now', () => {
  assert.equal(voicePartner('Lead', 'W1'), 'Lead')
  assert.equal(voicePartner(null, 'W1'), 'W1')
  // Focusing W1 while talking with the Lead: the Lead's pending reply is read, W1's is not.
  const seen = new Set<string>()
  const msgs = [msg('W1', 'owner'), msg('Lead', 'owner')]
  assert.deepEqual(newToRead(msgs, seen, voicePartner('Lead', 'W1'), flat).map((m) => m.from), ['Lead'])
})
