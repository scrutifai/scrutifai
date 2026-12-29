// The talk with the listening service over one websocket: sound goes, words come back.
// No browser page or i18n import, so node --test can load this file.
import type { VoiceProblem } from '../voice.ts'
import { RATE } from './ear.ts'

export interface Word {
  text: string
  start: number // seconds since the recording began
  end: number
}

export interface TalkEvents {
  heard(words: Word[], upTo: number): void
  failed(problem: VoiceProblem): void
}

export interface Socket {
  readyState: number
  send(data: string | ArrayBuffer): void
  close(): void
  onmessage: ((e: { data: unknown }) => void) | null
  onclose: ((e: { code: number }) => void) | null
}

const OPEN = 1
const BUSY = 4429 // its close code when it is full

export function pcm16(pcm: Float32Array): ArrayBuffer {
  const out = new DataView(new ArrayBuffer(pcm.length * 2))
  pcm.forEach((v, i) => out.setInt16(i * 2, Math.round(Math.max(-1, Math.min(1, v)) * 32767), true))
  return out.buffer as ArrayBuffer
}

export class Talk {
  /** Resolves when the service listens. */
  readonly ready: Promise<void>
  /** Samples of the present recording that were sent. */
  sent = 0
  private ws: Socket
  private id = 0
  private asked = 0
  private answers = new Map<number, (p: number) => void>()
  private ended = false

  constructor(ws: Socket, on: TalkEvents) {
    this.ws = ws
    let up = () => {}
    this.ready = new Promise((r) => (up = r))
    ws.onmessage = ({ data }) => {
      const m = JSON.parse(String(data)) as { ready?: true; id?: number; words?: Word[]; upTo?: number; answer?: number; p?: number }
      if (m.ready) return up()
      if (m.answer !== undefined) {
        this.answers.get(m.answer)?.(m.p!)
        this.answers.delete(m.answer)
      } else if (m.id === this.id && !this.ended) on.heard(m.words!, m.upTo!)
    }
    // Words already heard stay in the box; without the service nothing more is heard, so nothing is sent.
    ws.onclose = ({ code }) => {
      if (!this.ended) on.failed(code === BUSY ? 'busy' : 'failed')
      this.ended = true
    }
  }

  /** A new recording: the words so far are forgotten. */
  open(): void {
    this.sent = 0
    this.id += 1
    this.post(JSON.stringify({ open: this.id }))
  }

  sound(pcm: Float32Array): void {
    this.sent += pcm.length
    this.post(pcm16(pcm))
  }

  /** Seconds of the present recording that were sent. */
  get seconds(): number {
    return this.sent / RATE
  }

  finished(text: string): Promise<number> {
    return new Promise((r) => {
      this.answers.set(++this.asked, r)
      this.post(JSON.stringify({ ask: this.asked, text }))
    })
  }

  end(): void {
    this.ended = true
    this.ws.close()
  }

  private post(data: string | ArrayBuffer): void {
    if (this.ws.readyState === OPEN) this.ws.send(data)
  }
}
