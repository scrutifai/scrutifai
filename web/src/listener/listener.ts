// The microphone and the listener's worker, as localVoice.ts uses them. The sound goes from the microphone to the worker
// and nowhere else.
import type { HeardWord, Listener, ListenerEvents } from '../localVoice.ts'
import { Ear, FRAME, RATE } from './ear.ts'
import type { Word } from './engine.ts'
import { detectorFile, VOICE_FILES } from './files.ts'
import { loudness } from './loud.ts'
import { Silero } from './silero.ts'
import type { FromWorker, ToWorker } from './worker.ts'

export async function hasListener(): Promise<boolean> {
  if (!window.AudioWorkletNode || !window.WebAssembly || !navigator.mediaDevices?.getUserMedia) return false
  try {
    const r = await fetch(`${VOICE_FILES}en-ru-uk.tzf.gz`, { method: 'HEAD' })
    return r.ok && !/text\/html/.test(r.headers.get('content-type') ?? '')
  } catch {
    return false
  }
}

// Runs beside the page: hands on the microphone's sound in pieces of 80 ms.
const TAP = `registerProcessor('tap', class extends AudioWorkletProcessor {
  constructor() { super(); this.b = new Float32Array(${FRAME * 4}); this.n = 0 }
  process(inputs) {
    const x = inputs[0][0]
    if (x) for (const v of x) {
      this.b[this.n++] = v
      if (this.n === this.b.length) { this.port.postMessage(this.b); this.n = 0 }
    }
    return true
  }
})`

let shared: { worker: Worker; ready: Promise<void> } | null = null

// One worker for the page's life: loading takes a moment.
function engineWorker(): { worker: Worker; ready: Promise<void> } {
  if (shared) return shared
  const worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' })
  const ready = new Promise<void>((resolve, reject) => {
    const on = (e: MessageEvent<FromWorker>) => {
      if (e.data.type === 'heard') return
      worker.removeEventListener('message', on)
      if (e.data.type === 'ready') return resolve()
      shared = null
      worker.terminate()
      reject(new Error(e.data.why))
    }
    worker.addEventListener('message', on)
  })
  worker.postMessage({ type: 'load', base: VOICE_FILES } satisfies ToWorker)
  shared = { worker, ready }
  return shared
}

export function microphoneListener(): Listener {
  let ended = false
  let id = 0
  let opened = 0 // Date.now when the present recording began
  let end = () => {}
  let cut = () => {}
  let final: Word[] = []

  async function run(on: ListenerEvents) {
    // "all": also take out what other programs and the browser's own reading voice play, where the browser can.
    const audio = { echoCancellation: { ideal: 'all' }, noiseSuppression: true, autoGainControl: true, channelCount: 1 } as unknown as MediaTrackConstraints
    const stream = await navigator.mediaDevices.getUserMedia({ audio })
    const ctx = new AudioContext({ sampleRate: RATE })
    let onMessage: ((e: MessageEvent<FromWorker>) => void) | null = null
    let worker: Worker | null = null
    end = () => {
      stream.getTracks().forEach((t) => t.stop())
      void ctx.close()
      if (worker && onMessage) worker.removeEventListener('message', onMessage)
      worker?.postMessage({ type: 'close' } satisfies ToWorker)
    }
    if (ended) return end()
    const e = engineWorker()
    const [file] = await Promise.all([detectorFile(VOICE_FILES), e.ready])
    if (ended) return end()
    worker = e.worker
    const post = (m: ToWorker) => e.worker.postMessage(m)
    const time = (s: number) => opened + s * 1000
    const heard = (w: Word): HeardWord => ({ text: w.text, start: time(w.start), end: time(w.end), join: w.join })
    let done = 0 // samples of the present recording that were sent
    cut = () => {
      id = Date.now() + Math.random()
      opened = Date.now()
      final = []
      done = 0
      post({ type: 'open', id })
    }
    onMessage = (ev) => {
      const m = ev.data
      if (m.type === 'failed') return on.failed('failed')
      if (m.type !== 'heard' || m.id !== id) return
      for (const v of m.events) {
        if (v.type === 'commit') {
          final = [...final, ...v.words]
          on.words(final.map(heard))
        } else if (v.type === 'partial') on.words([...final, ...v.open, ...v.tail].map(heard))
        else if (v.type === 'eou') on.turn(v.p, time(v.at))
      }
      on.caughtUp(time(m.upTo))
    }
    worker.addEventListener('message', onMessage)
    const url = URL.createObjectURL(new Blob([TAP], { type: 'text/javascript' }))
    await ctx.audioWorklet.addModule(url)
    URL.revokeObjectURL(url)
    if (ended) return
    const tap = new AudioWorkletNode(ctx, 'tap', { numberOfOutputs: 0 })
    // The ear runs here too, so that the end of the countdown never waits for the worker.
    const ear = new Ear(file && new Silero(file))
    tap.port.onmessage = (ev: MessageEvent<Float32Array>) => {
      const pcm = ev.data
      for (let i = 0; i < pcm.length; i += FRAME) {
        const was = ear.voice
        const is = ear.feed(pcm.subarray(i, i + FRAME))
        if (is !== was) on.sound(is, Date.now())
      }
      on.level(loudness(pcm))
      done += pcm.length
      // The clock of the sound: the recording began this long ago.
      opened = Math.min(opened, Date.now() - (done / RATE) * 1000)
      post({ type: 'sound', pcm })
    }
    cut()
    ctx.createMediaStreamSource(stream).connect(tap)
    await ctx.resume()
    on.ready()
  }

  return {
    start(on) {
      ended = false
      run(on).catch((e: unknown) => {
        if (ended) return
        on.failed(e instanceof DOMException && e.name === 'NotAllowedError' ? 'blocked' : 'failed')
      })
    },
    cut: () => cut(),
    stop() {
      ended = true
      end()
    },
  }
}
