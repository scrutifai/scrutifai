// The speech detector's worker: is this sound a voice? Silero VAD (github.com/snakers4/silero-vad, MIT) in ONNX Runtime
// (Microsoft, MIT). It runs on this device, not on the server: a stalled connection must never look like a silence.
import { getFile } from '../listener/files.ts'
import { Ear, PIECE, RATE } from './ear.ts'

export type ToDetector = { type: 'load'; base: string } | { type: 'open' } | { type: 'sound'; pcm: Float32Array; at: number }
export type FromDetector = { type: 'ready' } | { type: 'voice'; on: boolean; at: number } | { type: 'failed'; why: string }

interface Tensor {
  data: Float32Array
}
interface Session {
  run(input: Record<string, Tensor>): Promise<Record<string, Tensor>>
}
interface Runtime {
  env: { wasm: { numThreads: number; wasmPaths: string } }
  Tensor: new (type: string, data: Float32Array | BigInt64Array, dims: number[]) => Tensor
  InferenceSession: { create(file: Uint8Array): Promise<Session> }
}

const BEFORE = 64 // samples of the piece before that Silero sees each piece with

let ort: Runtime
let silero: Session
let ear = new Ear()
let state: Float32Array = new Float32Array(2 * 128)
let input: Float32Array = new Float32Array(BEFORE + PIECE)
let filled = 0
const post = (m: FromDetector) => self.postMessage(m)

async function load(base: string): Promise<void> {
  const program = `${base}ort/ort.wasm.min.mjs`
  ort = (await import(/* @vite-ignore */ program)) as Runtime
  ort.env.wasm.numThreads = 1
  ort.env.wasm.wasmPaths = new URL(`${base}ort/`, self.location.origin).href
  silero = await ort.InferenceSession.create(new Uint8Array(await getFile(`${base}silero_vad.onnx`)))
  post({ type: 'ready' })
}

function open(): void {
  ear = new Ear()
  state = new Float32Array(2 * 128)
  input = new Float32Array(BEFORE + PIECE)
  filled = 0
}

async function sound(pcm: Float32Array, at: number): Promise<void> {
  for (const v of pcm) {
    input[BEFORE + filled++] = v
    if (filled < PIECE) continue
    filled = 0
    const r = await silero.run({
      input: new ort.Tensor('float32', input, [1, input.length]),
      state: new ort.Tensor('float32', state, [2, 1, 128]),
      sr: new ort.Tensor('int64', BigInt64Array.of(BigInt(RATE)), []),
    })
    state = r.stateN.data
    const next = new Float32Array(BEFORE + PIECE)
    next.set(input.subarray(PIECE))
    input = next
    const was = ear.voice
    const on = ear.feed(r.output.data[0])
    if (on !== was) post({ type: 'voice', on, at })
  }
}

// One thing after the other: the runtime takes one run at a time.
let queue = Promise.resolve()
self.onmessage = ({ data: m }: MessageEvent<ToDetector>) => {
  queue = queue
    .then(() => (m.type === 'load' ? load(m.base) : m.type === 'open' ? open() : sound(m.pcm, m.at)))
    .catch((e: unknown) => post({ type: 'failed', why: String(e) }))
}
