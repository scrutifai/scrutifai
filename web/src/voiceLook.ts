// How voice mode looks on the team page (O2b, C:/work/demo-team/mockup/voice/o2b.html): a soft ring round the focused
// screen and a slim bar along its bottom edge. One flow with no "sent" step: Start speaking, your words as they are
// heard, a short countdown, a quiet wait once they are sent, the reply read aloud in the member's voice and tint, then listening
// again. The listening and speaking logic is in handsFree.ts; this file only turns its events into what is shown.
// No i18n or React import, so node --test can load this file.
import { hashLabel } from './speaker.ts'

/** How long the quiet wait after a send lasts when no reply is read: then the bar says Start speaking again. */
export const WAIT_MS = 10000

export type VoiceLook =
  | { kind: 'off' }
  | { kind: 'preparing' } // the listener on this device is loading
  | { kind: 'listening' } // on, nothing heard yet: "Start speaking"
  | { kind: 'hearing'; words: string } // the words as they are recognised
  | { kind: 'sending'; words: string; ms: number } // the countdown before a send: talking again takes it back
  | { kind: 'waiting'; words: string } // the pause sent them: the words fade, three soft dots wait for the reply
  | { kind: 'speaking'; member: string; words: string } // a member's reply read aloud in its voice and tint

export type VoiceLookEvent =
  | { type: 'prepare' }
  | { type: 'start' }
  | { type: 'stop' }
  | { type: 'heard'; words: string } // everything heard since the last send
  | { type: 'countdown'; ms: number | null } // the countdown started, or was taken back (null)
  | { type: 'sent'; words: string } // the pause sent these words (they are in the chat now)
  | { type: 'rest' } // WAIT_MS after a send with no reply
  | { type: 'speak'; member: string; words: string }
  | { type: 'spoke' } // the voice ended or was stopped
  | { type: 'cleared' } // the box was sent or emptied by hand

export const LOOK_OFF: VoiceLook = { kind: 'off' }

export function nextLook(s: VoiceLook, e: VoiceLookEvent): VoiceLook {
  if (e.type === 'stop') return LOOK_OFF
  if (e.type === 'prepare') return s.kind === 'off' ? { kind: 'preparing' } : s
  if (s.kind === 'off' || s.kind === 'preparing') return e.type === 'start' ? { kind: 'listening' } : s
  switch (e.type) {
    case 'start':
      return s
    case 'speak':
      return { kind: 'speaking', member: e.member, words: e.words }
    case 'spoke':
      return s.kind === 'speaking' ? { kind: 'listening' } : s
    case 'heard':
      // The microphone is off while a voice reads (R1), so nothing heard then changes the look. New words end the
      // wait at once.
      if (s.kind === 'speaking') return s
      if (s.kind === 'sending' && e.words.trim() === s.words) return s
      if (e.words.trim()) return { kind: 'hearing', words: e.words.trim() }
      return s.kind === 'hearing' ? { kind: 'listening' } : s
    case 'countdown':
      if (e.ms !== null) return s.kind === 'hearing' ? { kind: 'sending', words: s.words, ms: e.ms } : s
      return s.kind === 'sending' ? { kind: 'hearing', words: s.words } : s
    case 'sent':
      return s.kind === 'speaking' ? s : { kind: 'waiting', words: e.words.trim() }
    case 'rest':
      return s.kind === 'waiting' ? { kind: 'listening' } : s
    case 'cleared':
      return s.kind === 'hearing' || s.kind === 'sending' ? { kind: 'listening' } : s
  }
}

/** The look's last words, so a long sentence keeps one slim line: the newest stay. */
export function lastWords(text: string, max = 110): string {
  const s = text.trim()
  if (s.length <= max) return s
  const cut = s.slice(s.length - max)
  const sp = cut.indexOf(' ')
  return `…${sp >= 0 && sp < max / 2 ? cut.slice(sp + 1) : cut}`
}

/** The owner's own tint (the person talking): blue, with cyan and violet for the ring's gradient. */
export const YOU_TINT = '91, 155, 255'
const YOU_RING: Ring = ['91, 155, 255', '56, 214, 255', '167, 139, 250']

/** Member tints, as "r, g, b". None is the owner's blue. Each reads on the dark screen and on the light frame. */
export const TINTS = [
  '245, 185, 66', // amber
  '45, 212, 191', // teal
  '167, 139, 250', // violet
  '244, 114, 182', // pink
  '251, 146, 60', // orange
  '132, 204, 22', // lime
  '248, 113, 113', // coral
] as const

/** A member's tint: the same FNV-1a hash of the label that picks its voice (speaker.ts voiceFor), so a member's
 * colour and voice always come together. */
export function tintFor(label: string): string {
  return TINTS[hashLabel(label) % TINTS.length]
}

export type Ring = [string, string, string]

/** The ring's three gradient colours in a look: the owner's blues, or the speaking member's tint with its two
 * neighbours in TINTS. */
export function ringFor(s: VoiceLook): Ring {
  if (s.kind !== 'speaking') return YOU_RING
  const i = hashLabel(s.member) % TINTS.length
  return [TINTS[i], TINTS[(i + 1) % TINTS.length], TINTS[(i + TINTS.length - 1) % TINTS.length]]
}

/** The look's main tint: the speaking member's, else the owner's blue. */
export function lookTint(s: VoiceLook): string {
  return s.kind === 'speaking' ? tintFor(s.member) : YOU_TINT
}
