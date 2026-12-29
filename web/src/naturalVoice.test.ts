import assert from 'node:assert/strict'
import { test } from 'node:test'
import { MALE_VOICES, castVoices, naturalSpeaker, type SoundOut } from './naturalVoice.ts'
import type { Speaker } from './speaker.ts'

const settle = () => new Promise((r) => setTimeout(r, 0))

function setUp(p: { chunks?: number[]; load?: () => Promise<never>; hold?: boolean } = {}) {
  const played: { at: number; n: number; ended: () => void }[] = []
  const said: { text: string; voice: string }[] = []
  const log: string[] = []
  let clock = 10
  let loads = 0
  const out: SoundOut = {
    now: () => clock,
    play: (pcm, at, ended) => void played.push({ at, n: pcm.length, ended }),
    stop: () => void log.push('silence'),
    pause: () => void log.push('pause'),
    resume: () => void log.push('resume'),
  }
  const engine = {
    async *stream(text: string, o: { voice: string; signal: AbortSignal }) {
      said.push({ text, voice: o.voice })
      for (const n of p.chunks ?? [1920, 1920]) {
        if (o.signal.aborted) return
        yield new Float32Array(n)
      }
      if (p.hold) await new Promise<void>((r) => o.signal.addEventListener('abort', () => r()))
      if (o.signal.aborted) log.push('cancelled')
    },
  }
  const fallback: Speaker = {
    speaking: false,
    speak: async (text, member) => void log.push(`browser ${member}: ${text}`),
    stop: () => void log.push('browser stop'),
  }
  const speaker = naturalSpeaker({
    load: () => {
      loads++
      return p.load ? p.load() : Promise.resolve(engine)
    },
    out,
    voiceOf: (member) => `voice of ${member}`,
    fallback,
  })
  return { speaker, played, said, log, loads: () => loads, tick: (s: number) => (clock += s) }
}

test('every member has a voice of its own and keeps it', () => {
  const voiceOf = castVoices()
  const team = ['Lead', 'W1', 'W2', 'W3']
  const first = team.map(voiceOf)
  assert.equal(new Set(first).size, 4)
  assert.deepEqual(team.map(voiceOf), first)
})

test('the voices are drawn at random each time', () => {
  const leads = new Set(Array.from({ length: 500 }, () => castVoices()('Lead')))
  assert.deepEqual([...leads].sort(), [...MALE_VOICES].sort())
})

test('Micah is not used', () => {
  assert.equal(MALE_VOICES.length, 13)
  assert.ok(!MALE_VOICES.includes('Micah'))
})

test('more members than voices: every one still has a voice', () => {
  const voiceOf = castVoices()
  for (let i = 0; i < 20; i++) assert.ok(MALE_VOICES.includes(voiceOf(`W${i}`)))
})

test('the pieces of a reply play one after the other without a gap, in the voice of the member', async () => {
  const s = setUp()
  void s.speaker.speak('Hello.', 'W1')
  await settle()
  assert.deepEqual(s.said, [{ text: 'Hello.', voice: 'voice of W1' }])
  assert.equal(s.played.length, 2)
  assert.ok(s.played[0].at >= 10)
  assert.ok(Math.abs(s.played[1].at - s.played[0].at - 0.08) < 1e-9)
})

test('it is speaking until the last piece was heard', async () => {
  const s = setUp()
  let over = false
  void s.speaker.speak('Hello.', 'Lead').then(() => (over = true))
  assert.equal(s.speaker.speaking, true)
  await settle()
  s.played[0].ended()
  await settle()
  assert.equal(over, false)
  s.played[1].ended()
  await settle()
  assert.equal(over, true)
  assert.equal(s.speaker.speaking, false)
})

test('stop is silent at once, ends the work on the reply and resolves', async () => {
  const s = setUp({ hold: true })
  let over = false
  void s.speaker.speak('A long reply.', 'Lead').then(() => (over = true))
  await settle()
  s.speaker.stop()
  assert.equal(s.speaker.speaking, false)
  assert.ok(s.log.includes('silence'))
  await settle()
  assert.equal(over, true)
  assert.ok(s.log.includes('cancelled'))
  // The end of a stopped piece does not end the next reply.
  void s.speaker.speak('Next.', 'Lead')
  await settle()
  s.played[0].ended()
  s.played[1].ended()
  await settle()
  assert.equal(s.speaker.speaking, true)
})

test('stopped while the voice is still loading: nothing plays', async () => {
  const s = setUp()
  void s.speaker.speak('Hello.', 'Lead')
  s.speaker.stop()
  await settle()
  assert.equal(s.played.length, 0)
})

test('a voice that cannot load: the browser reads instead', async () => {
  const s = setUp({ load: () => Promise.reject(new Error('missing')) })
  await s.speaker.speak('Hello.', 'W1')
  assert.deepEqual(s.log, ['browser W1: Hello.'])
  assert.equal(s.speaker.speaking, false)
})

test('the voice loads once, before the first reply', async () => {
  const s = setUp()
  assert.equal(s.loads(), 1)
  void s.speaker.speak('One.', 'Lead')
  await settle()
  s.speaker.stop()
  void s.speaker.speak('Two.', 'Lead')
  await settle()
  assert.equal(s.loads(), 1)
})

test('nothing to say: it is over at once', async () => {
  const s = setUp({ chunks: [] })
  await s.speaker.speak('...', 'Lead')
  assert.equal(s.speaker.speaking, false)
})

test('it can pause while it reads, and the fallback cannot', async () => {
  const s = setUp({ hold: true })
  assert.equal(s.speaker.pause!(), false) // nothing is read
  void s.speaker.speak('Hello', 'Lead')
  await settle()
  assert.equal(s.speaker.pause!(), true)
  s.speaker.resume!()
  assert.deepEqual(s.log, ['pause', 'resume'])
  const f = setUp({ load: () => Promise.reject(new Error('no files')) })
  void f.speaker.speak('Hello', 'Lead')
  assert.equal(f.speaker.pause!(), false)
  await settle()
  assert.equal(f.speaker.pause!(), false)
})
