// The browser's side of naturalVoice.ts: Phonon's program from this app's own server, and the loudspeaker.
import { getFile, VOICE_FILES } from './listener/files.ts'
import { MALE_VOICES, VOICE_RATE, type SoundOut, type VoiceEngine } from './naturalVoice.ts'

const HOME = `${VOICE_FILES}phonon/`

interface Program {
  PhononTTS: { load(o: object): Promise<VoiceEngine> }
}

let shared: Promise<VoiceEngine> | null = null

/** One for the page's life: loading takes a moment. */
export function loadPhonon(): Promise<VoiceEngine> {
  shared ??= load()
  shared.catch(() => (shared = null))
  return shared
}

async function load(): Promise<VoiceEngine> {
  await getFile(`${HOME}model/config.json`) // no files on this server: say so before loading a program
  const program = `${HOME}pkg/package/index.js`
  const { PhononTTS } = (await import(/* @vite-ignore */ program)) as Program
  return PhononTTS.load({
    lang: 'en',
    device: 'cpu',
    model: {
      weights: { q8: `${HOME}model/model.q8.gguf` },
      tokenizer: `${HOME}model/tokenizer.json`,
      config: `${HOME}model/config.json`,
      voices: Object.fromEntries(MALE_VOICES.map((v) => [v, `${HOME}voices/${v}.safetensors`])),
      defaultVoice: MALE_VOICES[0],
    },
  })
}

export function loudspeaker(): SoundOut {
  let ctx: AudioContext | null = null
  let gain: GainNode | null = null
  let paused = false
  const open = (): [AudioContext, GainNode] => {
    ctx ??= new AudioContext({ sampleRate: VOICE_RATE })
    if (ctx.state === 'suspended' && !paused) void ctx.resume()
    if (!gain) {
      gain = ctx.createGain()
      gain.connect(ctx.destination)
    }
    return [ctx, gain]
  }
  return {
    now: () => open()[0].currentTime,
    play(pcm, at, ended) {
      const [c, g] = open()
      const buffer = c.createBuffer(1, pcm.length, VOICE_RATE)
      buffer.getChannelData(0).set(pcm)
      const source = c.createBufferSource()
      source.buffer = buffer
      source.onended = ended
      source.connect(g)
      source.start(at)
    },
    pause() {
      paused = true
      void ctx?.suspend()
    },
    resume() {
      paused = false
      void ctx?.resume()
    },
    stop() {
      paused = false
      if (!ctx || !gain) return
      // Down in a hundredth of a second: a hard cut clicks. What is still to come plays into nothing.
      const g = gain
      gain = null
      g.gain.setTargetAtTime(0, ctx.currentTime, 0.005)
      setTimeout(() => g.disconnect(), 60)
    },
  }
}
