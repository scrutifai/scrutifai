// When voice mode sends: after a pause the person chose, or only when they say "send" or press a key.
// No i18n or React import, so node --test can load this file.

export type SendWhen = 'short' | 'normal' | 'long' | 'manual'

/** How long the microphone must be quiet, before the countdown. */
export const PAUSE_MS: Record<Exclude<SendWhen, 'manual'>, number> = { short: 800, normal: 1500, long: 3000 }

const KEY = 'scrutifai_voice_send'
type Store = Pick<Storage, 'getItem' | 'setItem'>

export function readSendWhen(store: Pick<Store, 'getItem'> | undefined): SendWhen {
  try {
    const v = store?.getItem(KEY)
    return v === 'short' || v === 'long' || v === 'manual' ? v : 'normal'
  } catch {
    return 'normal' // storage unavailable
  }
}

export function saveSendWhen(store: Pick<Store, 'setItem'> | undefined, when: SendWhen): void {
  try {
    store?.setItem(KEY, when)
  } catch {
    /* storage unavailable */
  }
}

/** Whether the last part heard is the command "send". It must stand alone after final words: Chrome makes it a part of
 * its own after a pause, and merges the "send" of "which file should I send" into its sentence. */
export function sendCommand(parts: { text: string; final: boolean }[]): boolean {
  const last = parts.at(-1)
  if (!last || !/^\s*send( it| message| now)?[.!]?\s*$/i.test(last.text)) return false
  return parts.slice(0, -1).every((p) => p.final)
}
