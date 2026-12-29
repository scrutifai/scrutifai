// TinyASR (github.com/dkaraush/tinyasr, GPL-3.0) as WebAssembly: sound in, words out, on this device. It also says at a
// pause how likely it is that the person has finished ("eou"). The file format and calls are in its include/tinyasr.h.
// Runs in a worker (worker.ts) and in node, for the measurements. No i18n or React import.
//
// TinyASR asks a speech detector file (Silero) which moments are a voice. Here ear.ts decides, for the page and for
// TinyASR alike, and works without that file too: a voice is
// marked in the sound with a faint tone at 8000 Hz, which the recognizer does not hear (it stops at 7600 Hz), and
// markReader() is a detector in Silero's file format that only looks for that tone.
import { Ear, FRAME } from './ear.ts'
import { Silero } from './silero.ts'
import type { Program } from './threads.ts'

export interface Word {
  text: string
  start: number // seconds since the session began
  end: number
  join?: boolean // no space before it
}

export type EngineEvent =
  | { type: 'commit'; words: Word[] } // final
  | { type: 'partial'; open: Word[]; tail: Word[] } // not final: replaces the last partial
  | { type: 'eou'; at: number; p: number } // at a pause: over 0.5 the person has finished
  | { type: 'voice'; on: boolean; at: number } // ear.ts: a voice began or ended

const MARK = 0.001

interface Exports {
  tinyasr_alloc(n: number): number
  tinyasr_dealloc(p: number, n: number): void
  tinyasr_clock(): number
  tinyasr_load(asr: number, asrLen: number, vad: number, vadLen: number, err: number, errLen: number): number
  tinyasr_set_parallel_for(m: number, fn: number, user: number, threads: number): void
  tinyasr_web_parallel_for(): number
  tinyasr_session_new(m: number, lang: number, clock: number, beam: number, lowCpu: number, err: number, errLen: number): number
  tinyasr_session_push(s: number, pcm: number, n: number): number
  tinyasr_session_finish(s: number): number
  tinyasr_session_free(s: number): void
}

export class Engine {
  private x: Exports
  private memory: WebAssembly.Memory
  private models = 0
  private session = 0
  private ear: Ear
  private rest = new Float32Array(0)
  private samples = 0
  private voice = false

  /** `detector`: Silero's file, for ear.ts. */
  constructor(program: Program, model: Uint8Array, detector: Uint8Array | null = null) {
    this.ear = new Ear(detector && new Silero(detector))
    this.x = program.exports as unknown as Exports
    this.memory = program.memory
    const asr = this.put(model)
    const vad = this.put(markReader())
    this.models = this.guarded((err, n) => this.x.tinyasr_load(...asr, ...vad, err, n))
    this.x.tinyasr_dealloc(...asr)
    this.x.tinyasr_dealloc(...vad)
    if (program.threads > 1) this.x.tinyasr_set_parallel_for(this.models, this.x.tinyasr_web_parallel_for(), 0, program.threads)
  }

  /** Starts a new recording in English. The words so far are forgotten. The ear keeps knowing the room. */
  open(): void {
    this.close()
    const lang = this.put(new TextEncoder().encode('en\0'))
    this.session = this.guarded((err, n) => this.x.tinyasr_session_new(this.models, lang[0], this.x.tinyasr_clock(), 1, 0, err, n))
    this.x.tinyasr_dealloc(...lang)
    this.samples = 0
    this.voice = false
  }

  /** How much sound of this recording was worked through. */
  get seconds(): number {
    return this.samples / 16000
  }

  close(): void {
    if (this.session) this.x.tinyasr_session_free(this.session)
    this.session = 0
  }

  /** Sound at 16 kHz, any length. What it changed, in order. */
  push(pcm: Float32Array): EngineEvent[] {
    const all = new Float32Array(this.rest.length + pcm.length)
    all.set(this.rest)
    all.set(pcm, this.rest.length)
    const n = all.length - (all.length % FRAME)
    this.rest = all.slice(n)
    const out: EngineEvent[] = []
    for (let i = 0; i < n; i += FRAME) {
      const frame = all.slice(i, i + FRAME)
      const on = this.ear.feed(frame)
      if (on) for (let j = 0; j < FRAME; j++) frame[j] += j % 2 ? -MARK : MARK
      if (on !== this.voice) {
        this.voice = on
        out.push({ type: 'voice', on, at: this.samples / 16000 })
      }
      this.samples += FRAME
      out.push(...this.feed(frame))
    }
    return out
  }

  private feed(pcm: Float32Array): EngineEvent[] {
    if (!this.session) return []
    const bytes = pcm.length * 4
    const p = this.x.tinyasr_alloc(bytes)
    new Float32Array(this.memory.buffer, p, pcm.length).set(pcm)
    const s = this.str(this.x.tinyasr_session_push(this.session, p, pcm.length))
    this.x.tinyasr_dealloc(p, bytes)
    return s === '[]' || !s ? [] : (JSON.parse(s) as EngineEvent[])
  }

  private put(b: Uint8Array): [number, number] {
    const p = this.x.tinyasr_alloc(b.length)
    new Uint8Array(this.memory.buffer).set(b, p)
    return [p, b.length]
  }

  private str(p: number): string {
    if (!p) return ''
    const m = new Uint8Array(this.memory.buffer)
    return new TextDecoder().decode(m.slice(p, m.indexOf(0, p)))
  }

  // A call that answers 0 when it fails and writes why.
  private guarded(call: (err: number, len: number) => number): number {
    const err = this.x.tinyasr_alloc(512)
    new Uint8Array(this.memory.buffer)[err] = 0
    const r = call(err, 512)
    const why = this.str(err)
    this.x.tinyasr_dealloc(err, 512)
    if (!r) throw new Error(why || 'the listener could not start')
    return r
  }
}

/** A detector in Silero's file format (ONNX weights, version 6 names) that answers "voice" where the mark is. */
export function markReader(): Uint8Array {
  const H = 128
  const basis = new Float32Array(258 * 256)
  for (let i = 0; i < 256; i++) basis[i] = (i % 2 ? -1 : 1) / 256 / MARK // 1 where the mark is
  // Four layers that only pass that number on: channel 0, the middle of three moments.
  const layer = (from: number, to: number, bias = 0): [Float32Array, Float32Array] => {
    const w = new Float32Array(to * from * 3)
    w[1] = 1
    const b = new Float32Array(to)
    b[0] = bias
    return [w, b]
  }
  const convs = [layer(129, 128), layer(128, 64), layer(64, 64), layer(64, 128)]
  // One memory cell that forgets at once: input, forget, cell and output gate.
  const ih = new Float32Array(4 * H * H)
  ih[2 * H * H] = 12
  const bias = new Float32Array(4 * H)
  bias.fill(20, 0, H)
  bias.fill(-20, H, 2 * H)
  bias[2 * H] = -6
  bias.fill(20, 3 * H, 4 * H)
  const out = new Float32Array(H)
  out[0] = 20
  const tensors: [string, Float32Array][] = [
    ['stft.forward_basis_buffer', basis],
    ...convs.flatMap(([w, b], i): [string, Float32Array][] => [
      [`encoder.${i}.reparam_conv.weight`, w],
      [`encoder.${i}.reparam_conv.bias`, b],
    ]),
    ['decoder.rnn.weight_ih', ih],
    ['decoder.rnn.weight_hh', new Float32Array(4 * H * H)],
    ['decoder.rnn.bias_ih', bias],
    ['decoder.rnn.bias_hh', new Float32Array(4 * H)],
    ['decoder.decoder.2.weight', out],
    ['decoder.decoder.2.bias', new Float32Array([-8])],
  ]
  return field(7, join(tensors.map(([name, v]) => field(5, tensor(`16k/${name}`, v)))))
}

// Protobuf, as much of it as a list of weights needs.
function varint(n: number): number[] {
  const b: number[] = []
  for (; n > 127; n = Math.floor(n / 128)) b.push((n % 128) | 128)
  return [...b, n]
}
function join(parts: Uint8Array[]): Uint8Array {
  const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const p of parts) {
    all.set(p, at)
    at += p.length
  }
  return all
}
const field = (n: number, b: Uint8Array) => join([new Uint8Array([(n << 3) | 2, ...varint(b.length)]), b])
const tensor = (name: string, v: Float32Array) =>
  join([new Uint8Array([8, ...varint(v.length), 16, 1]), field(8, new TextEncoder().encode(name)), field(9, new Uint8Array(v.buffer))])
