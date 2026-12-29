// Reading the team's replies aloud (docs/superpowers/specs/2026-12-20-voice-chat-design.md). Hands-free talks to a
// Speaker only, so a paid cloud voice can replace the browser's speechSynthesis later. No i18n or React import, so
// node --test can load this file.

export interface Speaker {
  /** Reads `text` in `member`'s voice. Resolves when it ends or is stopped. */
  speak(text: string, member: string): Promise<void>
  /** Stops at once. */
  stop(): void
  /** Silence at once, to go on from there with `resume`. False when this voice cannot do it. */
  pause?(): boolean
  resume?(): void
  readonly speaking: boolean
}

export interface VoiceLike {
  name: string
  lang: string
  localService: boolean
}

export interface UtteranceLike {
  text: string
  lang: string
  voice: VoiceLike | null
  pitch: number
  rate: number
  onend: (() => void) | null
  onerror: (() => void) | null
}

export interface SynthLike {
  speak(u: UtteranceLike): void
  cancel(): void
  getVoices(): VoiceLike[]
}

// FNV-1a, 32 bit: the same label always gives the same number.
export function hashLabel(label: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < label.length; i++) {
    h ^= label.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h
}

export type VoiceGender = 'male' | 'female' | 'unknown'

const MALE = /\b(male|david|mark|george|ryan|guy|thomas|james|richard|daniel|oliver|christopher|eric|brian|andrew|davis|jason|tony|roger|steffan|liam|connor|sean|ethan|fred|alfie|arthur|rishi|ravi|prabhat|aaron|nathan|rocko|reed|eddy|grandpa|gordon|ralph|junior|albert|bruce|jacob|henry|william|noah|matthew|cody|brandon|kevin|aaron|rod|jorge|diego|luca|neil|evan|william)\b/i
const FEMALE = /\b(female|woman|zira|hazel|aria|sonia|jenny|libby|susan|linda|heera|samantha|karen|moira|tessa|victoria|emma|michelle|ana|natasha|clara|mia|maisie|catherine|amy|ava|ashley|elsie|fiona|joanna|kimberly|kendra|salli|ivy|nicole|olivia|sara|sally|serena|kathy|princess|shelley|flo|sandy|allison|nora|zoe|heather|veena|lisa|jessa|jane|emily|hannah|google us english)\b/i

/** Whether a voice is known to be a man's or a woman's, by its name (browsers give no gender). */
export function voiceGender(name: string): VoiceGender {
  if (/\bfemale\b|\bwoman\b/i.test(name)) return 'female'
  if (/\bmale\b/i.test(name)) return 'male'
  if (FEMALE.test(name)) return 'female'
  if (MALE.test(name)) return 'male'
  return 'unknown'
}

const natural = (v: VoiceLike) => /natural|online/i.test(v.name) || !v.localService

/** The English voices a member's voice is picked from. Male only (owner rule): the known male voices when there are
 * any, else the ones of unknown gender, never a known female one. Within that, the natural or online ones alone when
 * there are any. Empty: the browser default is used. */
export function voicePool(voices: VoiceLike[]): VoiceLike[] {
  const en = voices.filter((v) => /^en([-_]|$)/i.test(v.lang)).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  const male = en.filter((v) => voiceGender(v.name) === 'male')
  const allowed = male.length > 0 ? male : en.filter((v) => voiceGender(v.name) === 'unknown')
  const best = allowed.filter(natural)
  return best.length > 0 ? best : allowed
}

// Pitch and rate for members that share a voice. The first is the voice as it is.
const VARIANTS: { pitch: number; rate: number }[] = [
  { pitch: 1, rate: 1 },
  { pitch: 0.9, rate: 1.05 },
  { pitch: 0.8, rate: 0.95 },
  { pitch: 0.95, rate: 1.1 },
  { pitch: 0.7, rate: 1 },
  { pitch: 0.85, rate: 0.9 },
]

export interface MemberVoice {
  voice: VoiceLike | null
  pitch: number
  rate: number
}

/** The voice of `label`. `team` is every member's label: one that shares its voice with another also gets its own
 * pitch and rate. */
export function voiceFor(label: string, voices: VoiceLike[], team: string[] = []): MemberVoice {
  const pool = voicePool(voices)
  const h = hashLabel(label)
  if (pool.length === 0) return { voice: null, ...VARIANTS[h % VARIANTS.length] }
  const at = h % pool.length
  const shared = team.some((other) => other !== label && hashLabel(other) % pool.length === at)
  const variant = shared ? VARIANTS[Math.floor(h / pool.length) % VARIANTS.length] : VARIANTS[0]
  return { voice: pool[at], ...variant }
}

/** A message as something worth hearing: no code, URLs or long paths. The whole message is read: a reply is never cut
 * off. Agents are asked for short spoken answers instead (the `voice` flag on the owner's message). */
export function speakable(text: string): string {
  const s = text
    .replace(/```[\s\S]*?(```|$)/g, ' (code in the chat) ')
    .replace(/`([^`\n]*)`/g, (_, c: string) => (c.length > 30 ? ' (code in the chat) ' : c))
    .replace(/\bhttps?:\/\/\S+/gi, 'a link')
    .replace(/\bwww\.\S+/gi, 'a link')
    // A path (/home/agent/team/a.png, ./data/x.csv, C:\x\y.txt): its last part.
    // "and/or" stays: a path starts at a root, has two separators or ends in a file name.
    .replace(/(?:[A-Za-z]:\\|~?\.{0,2}\/)?(?:[\w.\-·]+[\\/])+[\w.\-·]+/g, (p) => {
      const parts = p.split(/[\\/]/).filter(Boolean)
      const last = parts[parts.length - 1] ?? p
      const rooted = /^([A-Za-z]:\\|~?\.{0,2}\/)/.test(p)
      return rooted || parts.length > 2 || /\.\w{1,5}$/.test(last) ? last : p
    })
    .replace(/\S{41,}/g, 'a long code')
    .replace(/(\*\*|__|~~)/g, '')
    .replace(/^\s{0,3}(#{1,6}|>)\s*/gm, '')
    .replace(/\s+/g, ' ')
    .trim()
  return s
}

// Chrome cuts some voices off after about 15 s: each sentence is its own utterance.
function sentences(text: string): string[] {
  return (text.match(/[^.!?…]+[.!?…]*\s*/g) ?? [text]).map((p) => p.trim()).filter(Boolean)
}

/** The browser's own voices. `team` gives every member's label for voiceFor. */
export function browserSpeaker(synth: SynthLike, makeUtterance: (text: string) => UtteranceLike, team: () => string[]): Speaker {
  let done: (() => void) | null = null
  let guard: ReturnType<typeof setTimeout> | null = null
  const finish = () => {
    if (guard) clearTimeout(guard)
    guard = null
    const d = done
    done = null
    d?.()
  }
  return {
    get speaking() {
      return done !== null
    },
    speak(text, member) {
      finish()
      synth.cancel()
      const parts = sentences(text)
      if (parts.length === 0) return Promise.resolve()
      const { voice, pitch, rate } = voiceFor(member, synth.getVoices(), team())
      return new Promise<void>((resolve) => {
        done = resolve
        // Chrome sometimes never says it ended: stop waiting well after the words should be over.
        guard = setTimeout(() => {
          synth.cancel()
          finish()
        }, 8000 + text.length * 120)
        const mine = done
        parts.forEach((part, i) => {
          const u = makeUtterance(part)
          u.voice = voice
          u.lang = voice?.lang ?? 'en-GB'
          u.pitch = pitch
          u.rate = rate
          if (i === parts.length - 1) {
            u.onend = () => {
              if (done === mine) finish()
            }
          }
          u.onerror = () => {
            if (done === mine) finish()
          }
          synth.speak(u)
        })
      })
    },
    stop() {
      synth.cancel()
      finish()
    },
  }
}

/** A Speaker that says nothing (a browser without speechSynthesis). */
export const silentSpeaker: Speaker = {
  speaking: false,
  speak: () => Promise.resolve(),
  stop: () => {},
}
