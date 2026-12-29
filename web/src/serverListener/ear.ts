// When a voice begins and ends, from the speech detector's answers (Silero, detector.ts): one for every PIECE of sound.
// No browser imports, so node --test can load this file.

export const RATE = 16000
/** Samples in one piece: 32 ms. */
export const PIECE = 512
const SURE = 0.5 // the detector's answer when a voice begins
const UNSURE = 0.35 // and when it ends
const HANG = 3 // pieces a voice goes on after its last sure one: soft word ends

export class Ear {
  voice = false
  private below = 0

  /** The next answer, 0 (no voice) to 1. */
  feed(chance: number): boolean {
    const heard = chance > (this.voice ? UNSURE : SURE)
    this.below = heard ? 0 : this.below + 1
    this.voice = heard || (this.voice && this.below <= HANG)
    return this.voice
  }
}
