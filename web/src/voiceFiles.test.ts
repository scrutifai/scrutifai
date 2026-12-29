import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { MALE_VOICES } from './naturalVoice.ts'

const read = (f: string) => readFileSync(new URL(f, import.meta.url), 'utf8')
const files: { name: string; url: string; sha256: string; licence: string }[] = JSON.parse(read('../voice-files.json'))
const credits = read('../public/voice-licences.txt')

test('only parts that a business may use: of Gradium\'s models the 31M one alone', () => {
  for (const f of files) {
    assert.ok(['Apache-2.0', 'MIT', 'MIT OR Apache-2.0', 'GPL-3.0-or-later'].includes(f.licence), `${f.name}: ${f.licence}`)
    if (/huggingface\.co\/gradium\//.test(f.url)) assert.match(f.url, /\/gradium\/(phonon-31m-en|phonon-voices)\/resolve\//, f.name)
  }
})

test('every file is named at a fixed version with its checksum', () => {
  for (const f of files) {
    assert.match(f.url, /\/[0-9a-f]{40}\/|phonon-tts-\d+\.\d+\.\d+\.tgz$/, f.name)
    assert.match(f.sha256, /^[0-9a-f]{64}$/, f.name)
  }
})

test('the voices are the ones the app uses', () => {
  const voices = files.map((f) => /^phonon\/voices\/(\w+)\.safetensors$/.exec(f.name)?.[1]).filter(Boolean)
  assert.deepEqual(voices.sort(), [...MALE_VOICES].sort())
})

test('the licences file names every maker and carry every licence', () => {
  for (const s of ['TinyASR', 'YODAS', 'Silero Team', 'Gradium', 'Kyutai', 'Pocket TTS', 'Mimi', 'https://github.com/dkaraush/tinyasr', 'GNU GENERAL PUBLIC LICENSE', 'Apache License', 'MIT License', 'creativecommons.org/licenses/by/4.0']) {
    assert.ok(credits.includes(s), s)
  }
})

test('the build whose servers listen names its own parts, and holds nothing of TinyASR', () => {
  const own: typeof files = JSON.parse(read('../voice-files-server.json'))
  const text = read('../public/voice-licences-server.txt')
  for (const f of own) {
    assert.ok(['NVIDIA Open Model License', 'Apache-2.0', 'MIT', 'MIT OR Apache-2.0'].includes(f.licence), `${f.name}: ${f.licence}`)
    if (/huggingface\.co\/gradium\//.test(f.url)) assert.match(f.url, /\/gradium\/(phonon-31m-en|phonon-voices)\/resolve\//, f.name)
    assert.match(f.sha256, /^[0-9a-f]{64}$/, f.name)
  }
  for (const s of ['Licensed by NVIDIA Corporation under the NVIDIA Open Model License', 'Namo', 'DistilBERT', 'ONNX Runtime', 'Silero Team', 'Gradium', 'Kyutai', 'Apache License', 'MIT License']) assert.ok(text.includes(s), s)
  assert.doesNotMatch(JSON.stringify(own) + text, /tinyasr|moonshine|GNU/i)
  // The only way to the device's listener is behind the build's setting.
  for (const f of ['ear.ts', 'talk.ts', 'detector.ts', 'listener.ts']) assert.doesNotMatch(read(`./serverListener/${f}`), /listener\/(?!files|loud)\w+\.ts'/, f)
})

test('voice mode says that the voices are AI, with a link to the licences', () => {
  const src = read('./components/team/VoiceMode.tsx')
  assert.match(src, /t\('You are talking to AI, and the voices you hear are made by AI\.'\)/)
  assert.match(src, /'\/voice-licences\.txt'/)
  assert.match(read('./components/team/ChatPanel.tsx'), /<VoiceAiNote /)
})
