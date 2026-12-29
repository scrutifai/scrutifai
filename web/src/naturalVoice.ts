// Reads the replies in a natural voice that is made on this device (Phonon by Gradium: github.com/gradium-ai, MIT or
// Apache-2.0; the 31M model and its voices are Apache-2.0, the other sizes are not free for business). The words go
// nowhere. No i18n or React import, so node --test can load this file.
import type { Speaker } from './speaker.ts'

/** Male voices only (owner rule). The model's 14th, Micah, is left out: the owner did not want it. */
export const MALE_VOICES = ['Edwin', 'Miles', 'Hugh', 'Preston', 'Spencer', 'Trevor', 'Reuben', 'Easton', 'Toby', 'Sterling', 'Alfie', 'Russell', 'Teddy']
/** Samples in a second. */
export const VOICE_RATE = 24000
const LEAD_IN = 0.05 // seconds before a piece that would otherwise be late

export interface VoiceEngine {
  /** The sound of `text`, piece by piece. */
  stream(text: string, o: { voice: string; signal: AbortSignal }): AsyncIterable<Float32Array>
}

export interface SoundOut {
  /** Its clock, in seconds. */
  now(): number
  play(pcm: Float32Array, at: number, ended: () => void): void
  /** Silence at once: also what is still to come. */
  stop(): void
  /** Silence at once; the clock stands still until `resume`. */
  pause(): void
  resume(): void
}

/** Draws the voices for one conversation: each member gets a random one, keeps it, and shares it with nobody while
 * there are enough. */
export function castVoices(): (member: string) => string {
  const order = [...MALE_VOICES]
  for (let i = order.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[order[i], order[j]] = [order[j], order[i]]
  }
  const cast = new Map<string, string>()
  return (member) => {
    const voice = cast.get(member) ?? order[cast.size % order.length]
    cast.set(member, voice)
    return voice
  }
}

/** `fallback` reads when the voice cannot load. */
export function naturalSpeaker(o: { load: () => Promise<VoiceEngine>; out: SoundOut; voiceOf: (member: string) => string; fallback: Speaker }): Speaker {
  const engine = o.load().catch(() => null)
  let now: { stop: AbortController; over: () => void } | null = null
  let ours = false // this voice reads, not the fallback

  async function read(text: string, member: string, signal: AbortSignal): Promise<void> {
    const e = await engine
    if (signal.aborted) return
    ours = e !== null
    if (!e) return o.fallback.speak(text, member)
    let next = 0
    let left = 0
    let made = false
    let heard = () => {}
    const all = new Promise<void>((r) => (heard = r))
    for await (const pcm of e.stream(text, { voice: o.voiceOf(member), signal })) {
      if (signal.aborted) return
      const t = o.out.now()
      if (next < t) next = t + LEAD_IN
      left++
      o.out.play(pcm, next, () => {
        if (--left === 0 && made) heard()
      })
      next += pcm.length / VOICE_RATE
    }
    made = true
    if (left > 0) await all
  }

  function stop() {
    if (!now) return
    const n = now
    now = null
    n.stop.abort()
    o.out.stop()
    o.fallback.stop()
    n.over()
  }

  return {
    get speaking() {
      return now !== null
    },
    speak(text, member) {
      stop()
      return new Promise<void>((resolve) => {
        const mine = { stop: new AbortController(), over: resolve }
        now = mine
        const over = () => {
          if (now === mine) now = null
          resolve()
        }
        read(text, member, mine.stop.signal).then(over, over)
      })
    },
    stop,
    pause() {
      if (!now || !ours) return false
      o.out.pause()
      return true
    },
    resume: () => o.out.resume(),
  }
}
