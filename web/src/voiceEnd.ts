// When voice mode ends by itself, so that it never listens or talks in the background: the person left the page, went
// to another chat, or nobody has spoken for a while. No i18n or React import, so node --test can load this file.

export type VoiceEnded = { why: 'left' } | { why: 'quiet' } | { why: 'other'; name: string }

/** Nobody has spoken and nothing was read for this long: voice mode ends. */
export const QUIET_MS = 90_000

export class QuietClock {
  private timer: ReturnType<typeof setTimeout> | null = null
  private end: () => void

  constructor(end: () => void) {
    this.end = end
  }

  /** Something was said, sent or read. */
  restart(): void {
    this.stop()
    this.timer = setTimeout(this.end, QUIET_MS)
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
  }
}

export interface PageEnv {
  /** Another browser tab is shown, or the window is minimised or covered. */
  hidden(): boolean
  /** The person works in this page, and not in another window. */
  focused(): boolean
  onChange(fn: () => void): () => void
}

/** Calls `left` when the person goes to another browser tab, window or program. Returns the end of watching. */
export function watchLeaving(env: PageEnv, left: () => void): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null
  const off = env.onChange(() => {
    if (env.hidden()) return left()
    if (timer) clearTimeout(timer)
    // The focus is nowhere for a moment when it moves into a part of this page.
    timer = setTimeout(() => {
      if (!env.focused()) left()
    }, 0)
  })
  return () => {
    if (timer) clearTimeout(timer)
    off()
  }
}

export function browserPage(): PageEnv {
  return {
    hidden: () => document.visibilityState === 'hidden',
    focused: () => document.hasFocus(),
    onChange(fn) {
      document.addEventListener('visibilitychange', fn)
      window.addEventListener('blur', fn)
      return () => {
        document.removeEventListener('visibilitychange', fn)
        window.removeEventListener('blur', fn)
      }
    },
  }
}
