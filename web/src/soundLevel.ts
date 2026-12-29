// Whether the microphone hears a voice right now, measured in the page itself: the sound goes nowhere. Voice mode uses
// it so that a message waits for real quiet and not only for a gap in the words, which an internet stall also makes.
// No i18n or React import, so node --test can load this file.

export type Sound = 'loud' | 'quiet' | 'blind' // blind: the sound cannot be judged now

export interface SoundMeter {
  /** Calls `on` each time the state changes. `at`: when the voice began or ended (Date.now time), which the meter is
   * sure of only a moment later. */
  start(on: (s: Sound, at?: number) => void): void
  stop(): void
}

export const FRAME_MS = 50
const LATE_MS = 300 // a gap this long between two frames: the browser slows this tab down
const STEADY_FRAMES = 10 // and this many regular frames until the meter is believed again
const LOUD_FRAMES = 3 // a click or a key press is shorter than this
const HOLD_MS = 300 // the gaps between words
const WINDOW_FRAMES = 5000 / FRAME_MS
const MIN_LEVEL = 0.004 // below this nothing is a voice (RMS, 1 = full scale)
const OVER_NOISE = 2.5

/** Turns sound levels into states. The noise of the room is the 10th percentile of the last 5 s: a voice has dips
 * between its words, so it never becomes the noise, and a fan does. */
export class SoundGate {
  state: Sound = 'blind'
  private levels: number[] = []
  private last: number | null = null
  private steady = 0
  private above = 0
  loudAt = -Infinity // the last moment a voice was heard, in the time given to feed

  feed(level: number, now: number): Sound {
    if (this.last !== null && now - this.last > LATE_MS) {
      this.steady = 0
      this.above = 0
    }
    this.last = now
    this.steady += 1
    this.levels.push(level)
    if (this.levels.length > WINDOW_FRAMES) this.levels.shift()
    if (this.steady < STEADY_FRAMES) return (this.state = 'blind')
    const noise = [...this.levels].sort((a, b) => a - b)[Math.floor(this.levels.length / 10)]
    this.above = level > Math.max(MIN_LEVEL, noise * OVER_NOISE) ? this.above + 1 : 0
    if (this.above >= LOUD_FRAMES || (this.above > 0 && this.state === 'loud')) this.loudAt = now
    return (this.state = now - this.loudAt < HOLD_MS ? 'loud' : 'quiet')
  }
}

/** Phones and tablets are not measured: there a second use of the microphone can silence the speech recognition. */
export function meterAllowed(userAgent: string, touchPoints: number): boolean {
  if (/Android|iPhone|iPad|iPod/i.test(userAgent)) return false
  return !(/Macintosh/i.test(userAgent) && touchPoints > 1) // an iPad calls itself a Mac
}

/** The microphone's meter, or null where the page cannot or should not measure. Without permission it stays blind. */
export function browserMeter(): SoundMeter | null {
  if (!meterAllowed(navigator.userAgent, navigator.maxTouchPoints) || !navigator.mediaDevices?.getUserMedia || !window.AudioContext) return null
  let end: (() => void) | null = null
  return {
    start(on) {
      let ended = false
      let ctx: AudioContext | null = null
      let stream: MediaStream | null = null
      let timer: ReturnType<typeof setInterval> | null = null
      end = () => {
        ended = true
        if (timer) clearInterval(timer)
        stream?.getTracks().forEach((t) => t.stop())
        void ctx?.close()
      }
      const open = async () => {
        stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: false } })
        if (ended) return stream.getTracks().forEach((t) => t.stop())
        ctx = new AudioContext()
        const ear = ctx.createAnalyser()
        ear.fftSize = 2048
        ctx.createMediaStreamSource(stream).connect(ear)
        const wave = new Float32Array(ear.fftSize)
        const gate = new SoundGate()
        let was: Sound = 'blind'
        const track = stream.getAudioTracks()[0]
        timer = setInterval(() => {
          let now: Sound = 'blind'
          if (ctx?.state === 'running' && track.readyState === 'live' && !track.muted) {
            ear.getFloatTimeDomainData(wave)
            let sum = 0
            for (const v of wave) sum += v * v
            now = gate.feed(Math.sqrt(sum / wave.length), performance.now())
          }
          if (now === was) return
          was = now
          on(now, now === 'quiet' && gate.loudAt > 0 ? Date.now() - (performance.now() - gate.loudAt) : Date.now())
        }, FRAME_MS)
      }
      open().catch(() => {}) // no permission or no microphone: blind, and the longer pause holds
    },
    stop() {
      end?.()
      end = null
    },
  }
}
