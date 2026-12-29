// The microphone for a build whose own servers listen (VITE_LISTENER=server, listener/pick.ts). The sound goes to the
// listening service (talk.ts) and to the speech detector on this device (detector.ts).
import { wsUrl } from '../api'
import type { Listener, ListenerEvents } from '../localVoice.ts'
import { VOICE_FILES } from '../listener/files.ts'
import { loudness } from '../listener/loud.ts'
import type { FromDetector, ToDetector } from './detector.ts'
import { PIECE, RATE } from './ear.ts'
import { Talk, type Socket } from './talk.ts'

export async function hasListener(): Promise<boolean> {
  if (!window.AudioWorkletNode || !window.WebAssembly || !navigator.mediaDevices?.getUserMedia) return false
  try {
    const r = await fetch('/listen/health')
    return r.ok && (await r.text()).trim() === 'ok'
  } catch {
    return false
  }
}

// Runs beside the page: hands on the microphone's sound in pieces of 64 ms.
const TAP = `registerProcessor('tap', class extends AudioWorkletProcessor {
  constructor() { super(); this.b = new Float32Array(${PIECE * 2}); this.n = 0 }
  process(inputs) {
    const x = inputs[0][0]
    if (x) for (const v of x) {
      this.b[this.n++] = v
      if (this.n === this.b.length) { this.port.postMessage(this.b); this.n = 0 }
    }
    return true
  }
})`

// Waits for a finished sentence and for one that seems to go on. The words are up to a second behind the voice.
const WAITS = { short: { done: 800, open: 2000 }, normal: { done: 1600, open: 3000 }, long: { done: 2500, open: 6000 } }

let shared: { worker: Worker; ready: Promise<void> } | null = null

// One detector for the page's life: loading takes a moment.
function detector(): { worker: Worker; ready: Promise<void> } {
  if (shared) return shared
  const worker = new Worker(new URL('./detector.ts', import.meta.url), { type: 'module' })
  const ready = new Promise<void>((resolve, reject) => {
    const on = ({ data: m }: MessageEvent<FromDetector>) => {
      if (m.type === 'voice') return
      worker.removeEventListener('message', on)
      if (m.type === 'ready') return resolve()
      shared = null
      worker.terminate()
      reject(new Error(m.why))
    }
    worker.addEventListener('message', on)
  })
  worker.postMessage({ type: 'load', base: VOICE_FILES } satisfies ToDetector)
  shared = { worker, ready }
  return shared
}

export function microphoneListener(): Listener {
  let ended = false
  let talk: Talk | null = null
  let opened = 0 // Date.now when the present recording began
  let end = () => {}

  function cut() {
    opened = Date.now()
    talk?.open()
  }

  async function run(on: ListenerEvents) {
    // "all": also take out what other programs and the browser's own reading voice play, where the browser can.
    const audio = { echoCancellation: { ideal: 'all' }, noiseSuppression: true, autoGainControl: true, channelCount: 1 } as unknown as MediaTrackConstraints
    const stream = await navigator.mediaDevices.getUserMedia({ audio })
    const ctx = new AudioContext({ sampleRate: RATE })
    const release = () => {
      stream.getTracks().forEach((t) => t.stop())
      void ctx.close()
    }
    end = release
    if (ended) return end()
    const d = detector()
    const url = await wsUrl('/listen')
    if (ended) return end()
    const time = (s: number) => opened + s * 1000
    const t = new Talk(new WebSocket(url) as unknown as Socket, {
      heard: (words, upTo) => {
        on.words(words.map((w) => ({ text: w.text, start: time(w.start), end: time(w.end) })))
        on.caughtUp(time(upTo))
      },
      failed: (problem) => on.failed(problem),
    })
    talk = t
    const onVoice = ({ data: m }: MessageEvent<FromDetector>) => {
      if (m.type === 'failed') on.failed('failed')
      else if (m.type === 'voice') on.sound(m.on, m.at)
    }
    end = () => {
      release()
      t.end()
      d.worker.removeEventListener('message', onVoice)
    }
    await Promise.all([d.ready, t.ready])
    if (ended) return
    d.worker.addEventListener('message', onVoice)
    const tapUrl = URL.createObjectURL(new Blob([TAP], { type: 'text/javascript' }))
    await ctx.audioWorklet.addModule(tapUrl)
    URL.revokeObjectURL(tapUrl)
    if (ended) return
    const tap = new AudioWorkletNode(ctx, 'tap', { numberOfOutputs: 0 })
    tap.port.onmessage = ({ data: pcm }: MessageEvent<Float32Array>) => {
      if (ended) return
      d.worker.postMessage({ type: 'sound', pcm, at: Date.now() } satisfies ToDetector)
      on.level(loudness(pcm))
      t.sound(pcm)
      // The clock of the sound: the recording began this long ago.
      opened = Math.min(opened, Date.now() - t.seconds * 1000)
    }
    d.worker.postMessage({ type: 'open' } satisfies ToDetector)
    cut()
    ctx.createMediaStreamSource(stream).connect(tap)
    await ctx.resume()
    on.ready()
  }

  return {
    waits: WAITS,
    start(on) {
      ended = false
      run(on).catch((e: unknown) => {
        if (ended) return
        on.failed(e instanceof DOMException && e.name === 'NotAllowedError' ? 'blocked' : 'failed')
      })
    },
    cut,
    finished: (text) => talk?.finished(text) ?? Promise.resolve(0),
    stop() {
      ended = true
      end()
    },
  }
}
