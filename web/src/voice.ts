// Voice typing: the words the browser's own speech recognition hears go into the chat's message box.
// No i18n or React import, so node --test can load this file.
import type { Lang } from './i18n.ts'

// Only the languages the owner tried and found good (2026-11-24). The other app languages get no microphone until
// they are tried: Chrome answers an unknown language in another one instead of refusing it.
const VOICE_LANGS: Partial<Record<Lang, string>> = { en: 'en-GB', tr: 'tr-TR' }

/** The language the recognition listens in, or null when the app's language has no voice typing. */
export function voiceLang(app: Lang, browser: string | undefined): string | null {
  const code = VOICE_LANGS[app]
  if (!code) return null
  // English is heard in the browser's own kind of English (en-US, en-IN) where it names one.
  return app === 'en' && browser?.toLowerCase().startsWith('en-') ? browser : code
}

/** The box's text with the spoken words added after what was already in it. */
export function joinSpoken(before: string, spoken: string): string {
  const said = spoken.trim()
  if (!said) return before
  return before && !/\s$/.test(before) ? `${before} ${said}` : before + said
}

export type VoiceProblem = 'blocked' | 'failed' | 'busy' | null

/** What to tell the user about a recognition error. Silence and a stop of our own are not problems. */
export function voiceProblem(error: string): VoiceProblem {
  if (error === 'not-allowed' || error === 'service-not-allowed') return 'blocked'
  if (error === 'no-speech' || error === 'aborted') return null
  return 'failed'
}
