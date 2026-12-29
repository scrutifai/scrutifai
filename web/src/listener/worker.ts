// The listener's worker: sound in, words out. It loads the program and the English file from this app's own server;
// the sound stays in this worker.
import { Engine, type EngineEvent } from './engine.ts'
import { detectorFile, getFile, unpack } from './files.ts'
import { manyThreads, oneThread, type Program } from './threads.ts'

export type ToWorker = { type: 'load'; base: string; threads?: number } | { type: 'open'; id: number } | { type: 'sound'; pcm: Float32Array } | { type: 'close' }
export type FromWorker = { type: 'ready'; threads: number; ms: number } | { type: 'heard'; id: number; events: EngineEvent[]; upTo: number; behind: number } | { type: 'failed'; why: string }

let engine: Engine | null = null
let id = 0
let open = false
const post = (m: FromWorker) => self.postMessage(m)

async function load(base: string, wanted?: number): Promise<void> {
  const t = performance.now()
  // More threads than this did not help on the PC it was measured on (New Product/Voice Mode/LOG.md).
  const threads = self.crossOriginIsolated ? (wanted ?? Math.min(8, Math.max(1, Math.floor(navigator.hardwareConcurrency / 2)))) : 1
  const model = await unpack(await getFile(`${base}en-ru-uk.tzf.gz`))
  const detector = await detectorFile(base)
  const program = async (name: string) => WebAssembly.compile(await getFile(`${base}${name}.wasm`))
  // The faster build first; a browser without it (relaxed SIMD) refuses to compile it.
  const either = (name: string) => program(`${name}-relaxed`).catch(() => program(name))
  let p: Program | null = null
  if (threads > 1) {
    p = await either('tinyasr-mt')
      .then((m) => manyThreads(m, threads, () => new Worker(new URL('./helper.ts', import.meta.url), { type: 'module' })))
      .catch(() => null)
  }
  p ??= oneThread(await either('tinyasr'))
  engine = new Engine(p, model, detector)
  post({ type: 'ready', threads: p.threads, ms: Math.round(performance.now() - t) })
}

self.onmessage = (ev: MessageEvent<ToWorker>) => {
  const m = ev.data
  try {
    if (m.type === 'load') load(m.base, m.threads).catch((e: unknown) => post({ type: 'failed', why: String(e) }))
    else if (m.type === 'open') {
      id = m.id
      open = true
      engine?.open()
    } else if (m.type === 'close') {
      open = false
      engine?.close()
    } else if (open && engine) {
      const t = performance.now()
      const events = engine.push(m.pcm)
      post({ type: 'heard', id, events, upTo: engine.seconds, behind: performance.now() - t })
    }
  } catch (e) {
    post({ type: 'failed', why: String(e) })
  }
}
