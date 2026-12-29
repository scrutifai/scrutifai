// Hands-free voice chat on the team page (docs/superpowers/specs/2026-12-20-voice-chat-design.md): the browser listens,
// quiet sends what was said, and the replies are read aloud by a Speaker. No i18n or React import, so node --test can
// load this file.
//
// When a message goes: the microphone has been quiet for the chosen pause (the page measures the sound itself, see
// soundLevel.ts), every word is final, and a countdown has passed in which talking again takes it back. A gap in the
// words alone sends nothing, because an internet stall makes one too.
import { OWNER, isSystem, type TeamMember, type TeamMessage } from './team.ts'
import { groupOf, inChannel } from './teamTree.ts'
import { joinSpoken, voiceProblem, type VoiceProblem } from './voice.ts'
import type { Speaker } from './speaker.ts'
import type { Sound, SoundMeter } from './soundLevel.ts'
import { PAUSE_MS, sendCommand, type SendWhen } from './voicePause.ts'

/** The "Sending" countdown. */
export const COUNTDOWN_MS = 1000
/** Added to the pause when the sound cannot be measured: then only the gap in the words is known. */
export const BLIND_MS = 1000
/** How long to wait for the recognizer's last words before it is started again. */
export const ASK_MS = 8000
/** Added to the pause when the recognizer has fallen behind the voice (an internet stall): it may still catch up, and
 * asking it to finish would lose what is said next. */
export const BEHIND_MS = 3000
const WORDS_LAG_MS = 500 // words arrive up to this long after they are spoken
const HEARD_MS = 2000 // words belong to a voice measured at most this long before them
const NOISE_MS = 300 // a voice this long with no word for it: words may be missing

export interface RecognitionLike {
  lang: string
  continuous: boolean
  interimResults: boolean
  onresult: ((e: { results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal?: boolean }> }) => void) | null
  onerror: ((e: { error: string }) => void) | null
  onend: (() => void) | null
  start(): void
  stop(): void
  abort(): void
}

/** Hands-free is English only: offered when the recognition language (voiceLang) is a kind of English. */
export function handsFreeOffered(recognitionLang: string | null, hasRecognition: boolean): boolean {
  return hasRecognition && !!recognitionLang && /^en(-|$)/i.test(recognitionLang)
}

// ---- R2: which replies are read aloud ----

// The member that leads a channel: the Lead in #team, L1 in #L1.
function channelLeader(channel: string): string {
  return channel === '#team' ? 'Lead' : channel.slice(1)
}

/** Whether `m` is read aloud to someone talking in `tab`. A computer's tab: its messages to the owner. A channel: its
 * leader's posts that @mention no teammate, and messages to the owner from any computer in the channel (agents answer
 * the owner's channel post with send_message, which lands in their own tab). Never the owner's own, system lines, or
 * messages between teammates. */
export function readAloud(m: TeamMessage, tab: string, members: TeamMember[]): boolean {
  if (m.from === OWNER || isSystem(m) || !m.text.trim()) return false
  if (!tab.startsWith('#')) return m.from === tab && m.to === OWNER
  if (m.to === tab) return m.from === channelLeader(tab) && (m.mentions ?? []).length === 0
  if (m.to !== OWNER) return false
  const from = members.find((x) => x.label === m.from)
  // A flat team has #team only; a member missing from the list is matched by its label.
  return from ? inChannel(from, tab) : tab === '#team' ? groupOf(m.from) === null : groupOf(m.from) === tab.slice(1)
}

/** Who voice mode talks with: whoever it was switched on with (`locked`), never the tab that happens to be shown (a
 * click on another computer changes the tab, not the conversation). Off (null): the shown tab. */
export function voicePartner(locked: string | null, tab: string): string {
  return locked ?? tab
}

/** The messages to read now: the ones not in `seen` that pass readAloud. Every message is then marked seen, so the
 * backlog (seen when hands-free was switched on) and other tabs' messages are never read later. */
export function newToRead(messages: TeamMessage[], seen: Set<string>, tab: string, members: TeamMember[]): TeamMessage[] {
  const out: TeamMessage[] = []
  for (const m of messages) {
    if (seen.has(m.id)) continue
    seen.add(m.id)
    if (readAloud(m, tab, members)) out.push(m)
  }
  return out
}

// ---- the listening and speaking loop ----

export interface HandsFreeOptions {
  lang: string
  makeRecognition: () => RecognitionLike
  speaker: Speaker
  /** Everything heard since the last send, each time more is heard ('' after a send). */
  heard: (text: string) => void
  /** Sends the words. Resolves false when nothing could be sent: the words are kept. */
  send: (text: string) => Promise<boolean>
  /** Hands-free switched itself off after a recognition error. */
  failed?: (problem: VoiceProblem) => void
  /** Something changed that the page shows (on, speaking). */
  changed?: () => void
  /** The microphone's sound meter, or null where the page cannot measure. */
  makeMeter?: () => SoundMeter | null
  /** When to send. Read each time, so a change counts at once (call choiceChanged). */
  sendWhen?: () => SendWhen
  /** The countdown before a send started and lasts `ms`, or was taken back (null). */
  countdown?: (ms: number | null) => void
}

export class HandsFree {
  on = false
  private o: HandsFreeOptions
  private rec: RecognitionLike | null = null
  private before = '' // words heard before the browser restarted recognition
  private text = '' // every word heard since the last send
  private timer: ReturnType<typeof setTimeout> | null = null // the pause or the countdown
  private counting = false
  private wordsAt = 0 // the last new word
  private measured = false // the meter heard a voice for the last new words: it is believed
  private final = true // every word heard is final
  private command = false // the person said "send"
  private asked: ReturnType<typeof setTimeout> | null = null // the recognizer was asked to finish
  private meter: SoundMeter | null = null
  private sound: Sound = 'blind'
  private quietAt = -Infinity // when the voice last stopped
  private loudFrom = 0
  private resultAt = 0 // the recognizer's last sign of life
  private missed = false // the person talked while no recognizer listened
  private unheard = 0 // ms of voice since the recognizer last gave words
  private sending = false
  private talking = false // a reply is being read (R1: no listening meanwhile)
  private queue: { text: string; member: string }[] = []
  private now: { text: string; member: string } | null = null // the reply being read

  constructor(o: HandsFreeOptions) {
    this.o = o
  }

  get speaking(): boolean {
    return this.talking
  }

  /** The reply being read aloud and whose voice reads it, for the page to show (null when no voice plays). */
  get reading(): { text: string; member: string } | null {
    return this.talking ? this.now : null
  }

  /** Switches hands-free on and starts listening. */
  start(): void {
    if (this.on) return
    this.on = true
    this.before = ''
    this.text = ''
    this.sound = 'blind'
    this.quietAt = -Infinity
    this.meter = this.o.makeMeter?.() ?? null
    this.meter?.start((s, at) => this.heardSound(s, at))
    this.listen()
    this.o.changed?.()
  }

  /** Switches hands-free off: no listening, no voice, nothing queued. The words in the box stay. */
  stop(): void {
    if (!this.on) return
    this.on = false
    this.clearTimer()
    this.meter?.stop()
    this.meter = null
    this.queue = []
    this.mute()
    if (this.talking) this.o.speaker.stop()
    this.talking = false
    this.o.changed?.()
  }

  /** R3: the person tapped the mic. The voice stops, the queued replies are dropped, listening resumes. (Speaking over
   * the voice cannot stop it: R1 keeps the microphone off while a voice plays.) */
  bargeIn(): void {
    this.queue = []
    if (this.talking) this.o.speaker.stop() // say()'s wait ends and starts listening again
    else if (this.on) this.listen()
  }

  /** Words in the box were sent or cleared by hand: forget them, and the words still on their way. */
  clear(): void {
    if (!this.text && !this.before) return
    this.clearTimer()
    this.before = ''
    this.text = ''
    if (this.rec) {
      this.mute()
      this.listen()
    }
  }

  /** A key: send what was said now. False when nothing was said. */
  sendNow(): boolean {
    if (!this.on || !this.text.trim()) return false
    this.clearTimer()
    void this.go()
    return true
  }

  /** The person changed when to send. */
  choiceChanged(): void {
    this.weigh()
  }

  /** A reply to read aloud. It waits while the person has unsent words or another reply is read. */
  say(text: string, member: string): void {
    if (!this.on || !text.trim()) return
    this.queue.push({ text, member })
    void this.pump()
  }

  private async pump(): Promise<void> {
    if (!this.on || this.talking || this.sending || this.text.trim() || this.queue.length === 0) return
    const next = this.queue.shift()!
    this.now = next
    this.talking = true
    this.mute() // R1: the microphone must not hear the voice
    this.o.changed?.()
    try {
      await this.o.speaker.speak(next.text, next.member)
    } catch {
      /* a voice that fails is skipped */
    }
    this.talking = false
    this.now = null
    this.o.changed?.()
    if (!this.on) return
    if (this.queue.length > 0) void this.pump()
    else this.listen()
  }

  private listen(): void {
    if (!this.on || this.rec || this.talking || this.sending) return
    let r: RecognitionLike
    try {
      r = this.o.makeRecognition()
    } catch {
      return this.fail('failed')
    }
    r.lang = this.o.lang
    r.continuous = true
    r.interimResults = true
    r.onresult = (e) => {
      if (this.rec !== r) return
      const parts = Array.from(e.results, (p) => ({ text: p[0].transcript, final: p.isFinal !== false }))
      this.command = this.o.sendWhen?.() === 'manual' && sendCommand(parts)
      this.final = parts.every((p) => p.final)
      const now = Date.now()
      const voice = this.sound === 'loud' || this.unheard > NOISE_MS || this.quietAt >= now - HEARD_MS || !!this.asked
      this.forgetVoice()
      this.resultAt = now
      const was = this.text
      this.text = joinSpoken(this.before, (this.command ? parts.slice(0, -1) : parts).map((p) => p.text).join(''))
      if (this.text !== was) {
        this.wordsAt = now
        this.measured = voice
        if (!this.asked) this.missed = false
      }
      this.o.heard(this.text)
      if (this.text !== was || !this.counting) this.weigh()
    }
    r.onerror = (e) => {
      if (this.rec !== r) return
      if (e.error === 'language-not-supported') return this.fail('failed')
      const p = voiceProblem(e.error)
      if (p) this.fail(p)
    }
    r.onend = () => {
      if (this.rec !== r) return
      this.rec = null
      this.before = this.text // Chrome ends listening by itself now and then: keep what was heard and go on
      this.answered()
      this.final = true // a recognizer that ended has given all it heard
      this.forgetVoice()
      this.listen()
      this.weigh()
    }
    this.forgetVoice()
    try {
      r.start()
      this.rec = r
    } catch {
      this.fail('failed')
    }
  }

  // Stops listening now and drops the words still on their way.
  private mute(): void {
    const r = this.rec
    if (!r) return
    this.rec = null
    this.answered()
    r.onresult = null
    r.onerror = null
    r.onend = null
    r.abort()
  }

  private fail(problem: VoiceProblem): void {
    this.stop()
    this.o.failed?.(problem)
  }

  private clearTimer(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    if (!this.counting) return
    this.counting = false
    this.o.countdown?.(null)
  }

  private heardSound(s: Sound, at = Date.now()): void {
    if (this.sound === 'loud') {
      this.unheard += Math.max(0, at - this.loudFrom)
      this.quietAt = at
    }
    if (s === 'loud') this.loudFrom = at
    this.sound = s
    if (this.asked && this.unheard > NOISE_MS) this.missed = true
    this.weigh()
  }

  // The voice so far needs no more words.
  private forgetVoice(): void {
    this.unheard = 0
    this.loudFrom = Date.now()
  }

  private answered(): void {
    if (this.asked) clearTimeout(this.asked)
    this.asked = null
  }

  // Something changed (words, sound, the choice): work out anew when the message may go.
  private weigh(): void {
    this.clearTimer()
    if (!this.on || this.talking || this.sending || this.asked || !this.text.trim()) return
    const when = this.o.sendWhen?.() ?? 'normal'
    if (when === 'manual' && !this.command) return
    if (this.sound === 'loud' || this.missed) return
    const pause = PAUSE_MS[when === 'manual' ? 'short' : when]
    const at = this.sound === 'quiet' && this.measured ? Math.max(this.quietAt + pause, this.wordsAt + WORDS_LAG_MS) : this.wordsAt + pause + BLIND_MS
    // Complete: every word is final and no voice is without its words. Behind: the voice went on after the last words.
    const complete = this.final && this.unheard <= NOISE_MS
    const behind = !complete && this.measured && this.quietAt - this.resultAt > NOISE_MS
    this.timer = setTimeout(() => this.pauseOver(), Math.max(0, at + (behind ? BEHIND_MS : 0) - Date.now()))
  }

  private pauseOver(): void {
    this.timer = null
    if (this.rec && (!this.final || this.unheard > NOISE_MS)) return this.ask()
    this.counting = true
    this.timer = setTimeout(() => {
      this.timer = null
      this.counting = false
      void this.go()
    }, COUNTDOWN_MS)
    this.o.countdown?.(COUNTDOWN_MS)
  }

  // Words are missing or not final: the recognizer is asked to finish. It gives its last words and ends (onend). One
  // that does not answer (an internet stall) is started again: the words are kept, and nothing is sent.
  private ask(): void {
    this.forgetVoice()
    this.asked = setTimeout(() => {
      this.asked = null
      this.before = this.text
      this.wordsAt = Date.now()
      this.mute()
      this.listen()
      this.weigh()
    }, ASK_MS)
    this.rec?.stop()
  }

  // Sends what was said.
  private async go(): Promise<void> {
    const words = this.text.trim()
    if (!this.on || this.sending || !words) return
    this.sending = true
    this.mute()
    let sent = false
    try {
      sent = await this.o.send(words)
    } catch {
      sent = false
    }
    this.sending = false
    if (!this.on) return
    this.command = false
    if (sent) this.clear()
    else this.before = this.text // kept in the box; the next words try again
    if (this.queue.length > 0 && sent) void this.pump()
    else this.listen()
  }
}
