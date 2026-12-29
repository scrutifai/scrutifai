// Which moments of the microphone's sound are a voice, for the listener that runs on this device (engine.ts). The speech
// detector decides (silero.ts). Without its file it goes by loudness over the noise of the room, and a cough or music
// then counts as a voice too. No browser imports, so node --test can load this file.
import { PIECE, type Silero } from './silero.ts'

export const RATE = 16000
export const FRAME = 320 // 20 ms
const WINDOW = 250 // 5 s
const MIN_LEVEL = 0.003 // below this nothing is a voice (RMS, 1 = full scale)
const ON = 3 // times the noise
const OFF = 2
const SURE = 0.5 // the detector's answer when a voice begins
const UNSURE = 0.35 // and when it ends
const HANG = 4 // frames a voice goes on after its last loud one: soft word ends

/** The noise is the 10th percentile of the last 5 s: a voice has dips between its words, so it never becomes the
 * noise, and a fan does. */
export class Ear {
  voice = false
  private levels: number[] = []
  private below = 0
  private detector: Silero | null
  private piece = new Float32Array(PIECE)
  private filled = 0
  private chance = 0

  constructor(detector: Silero | null = null) {
    this.detector = detector
  }

  /** One frame of 20 ms. */
  feed(frame: Float32Array): boolean {
    const heard = this.detector ? this.detected(this.detector, frame) : this.loud(frame)
    this.below = heard ? 0 : this.below + 1
    this.voice = heard || (this.voice && this.below <= HANG)
    return this.voice
  }

  private detected(detector: Silero, frame: Float32Array): boolean {
    for (const v of frame) {
      this.piece[this.filled++] = v
      if (this.filled < PIECE) continue
      this.filled = 0
      this.chance = detector.feed(this.piece)
    }
    return this.chance > (this.voice ? UNSURE : SURE)
  }

  private loud(frame: Float32Array): boolean {
    let sum = 0
    for (const v of frame) sum += v * v
    const level = Math.sqrt(sum / frame.length)
    this.levels.push(level)
    if (this.levels.length > WINDOW) this.levels.shift()
    const noise = [...this.levels].sort((a, b) => a - b)[Math.floor(this.levels.length / 10)]
    return level > Math.max(MIN_LEVEL, noise * (this.voice ? OFF : ON))
  }
}
