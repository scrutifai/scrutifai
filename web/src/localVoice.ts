// Voice mode with a listener of our own: on this device (listener/) or on our servers (serverListener/). The same page
// parts drive it as handsFree.ts, which stays for browsers and servers without one. No i18n or React import, so node --test can load this file.
//
// When a message goes: the voice has stopped, the listener has worked through everything said, and it judges whether
// the person has finished. Finished: soon. Not finished: it waits. Talking again takes it back. A stalled
// internet connection cannot send anything: the voice is told from silence on this device, and without the listener's
// word that it has worked through everything, nothing goes.
//
// It listens all the time, also while a message is sent and while a reply is read, so the person can talk over a reply.
import type { Speaker } from './speaker.ts'
import type { SendWhen } from './voicePause.ts'
import type { VoiceProblem } from './voice.ts'

/** From the end of the voice to the send, for a finished sentence and for one that seems to go on. */
export type Waits = Record<Exclude<SendWhen, 'manual'>, { done: number; open: number }>
export const SEND_MS: Waits = {
  short: { done: 800, open: 2000 },
  normal: { done: 1200, open: 3500 },
  long: { done: 2500, open: 6000 },
}
/** Three words or fewer: this much more than a finished sentence, whatever the listener thinks. */
export const SHORT_EXTRA_MS = 1000
/** The part of that shown as the "Sending" countdown. */
const COUNT_MS = { done: 600, open: 1000 }
const CAUGHT_MS = 330 // the listener writes a sentence's last words this long after the voice
const FINISHED = 0.5
const TAIL_MS = 4000 // how long before a reply's end the person can have begun
const NEAR_MS = 400 // words closer than this were said by one person
// A voice over a reply: the reply pauses after HOLD_MS of it, and stops when the voice goes on for SURE_MS in the
// silence. A pause that nothing confirms ends after GIVE_UP_MS.
const HOLD_MS = 240
const SURE_MS = 600
const GIVE_UP_MS = 3000
const DIP_MS = 250 // speech is quiet for this long between sounds
const LOUDER = 1.5 // than the reply's own sound in the microphone
const FORGET = 0.7 // how much of that loudness counts for the next reply
const SETTLE_MS = 50 // the page empties its box after a send

export interface HeardWord {
  text: string
  start: number // Date.now time
  end: number
  join?: boolean // no space before it
}

export interface ListenerEvents {
  ready(): void
  /** A voice began or ended, at this moment. */
  sound(voice: boolean, at: number): void
  /** How loud the newest piece of sound was. */
  level(rms: number): void
  /** Every word since the last cut. They can still change. */
  words(words: HeardWord[]): void
  /** At a pause: how likely it is that the person has finished. Only from a listener without `finished`. */
  turn(p: number, at: number): void
  /** All sound up to this moment has been worked through. */
  caughtUp(at: number): void
  failed(problem: VoiceProblem): void
}

export interface Listener {
  start(on: ListenerEvents): void
  /** Forget the words so far; listening goes on. */
  cut(): void
  /** For a listener that judges the words when asked: how likely it is, 0 to 1, that who said this has finished. */
  finished?(text: string): Promise<number>
  /** Its own waits instead of SEND_MS. */
  waits?: Waits
  stop(): void
}

export interface LocalVoiceOptions {
  listener: Listener
  speaker: Speaker
  /** Everything heard since the last send ('' when it is forgotten). */
  heard: (text: string) => void
  /** Sends the words. Resolves false when nothing could be sent: the words are kept. */
  send: (text: string) => Promise<boolean>
  sendWhen?: () => SendWhen
  countdown?: (ms: number | null) => void
  failed?: (problem: VoiceProblem) => void
  changed?: () => void
}

const plain = (w: string) => w.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')
const FILLERS = new Set(['mm', 'hm', 'hmm', 'mmhm', 'mhm', 'uh', 'um', 'ah', 'oh', 'yeah', 'yes', 'yep', 'ok', 'okay', 'right', 'sure'])
const NUMBERS = 'zero one two three four five six seven eight nine ten'.split(' ')
// "W2" is read aloud, and heard, as "W two".
const aloud = (w: string): string[] => [w, ...(w.match(/\p{L}+|\p{N}+/gu) ?? []).flatMap((x) => [x, NUMBERS[Number(x)] ?? x])]
const STOPS = new Set(['stop', 'wait', 'pause', 'enough'])

/** Where the person begins to talk over `reply`, as a place in the words heard, or -1. The microphone can hear the
 * reply itself, so words of the reply do not count, nor one word misheard, nor "mm-hm". Two other words close
 * together count, and "stop", "wait" or "hold on" alone. */
export function interruption(heard: string[], reply: string): number {
  const said = reply.split(/\s+/).map(plain)
  const own = new Set(said.flatMap(aloud))
  const words = heard.map(plain)
  const other = words.map((w) => w !== '' && !own.has(w) && !FILLERS.has(w))
  // "stop" counts also when the reply has that word, unless it follows the same word as there.
  const follows = (i: number) => i > 0 && said.some((w, k) => k > 0 && w === words[i] && said[k - 1] === words[i - 1])
  for (let i = 0; i < words.length; i++) {
    if ((STOPS.has(words[i]) || (words[i] === 'hold' && words[i + 1] === 'on')) && !follows(i)) return i
    if (other[i] && other.slice(i + 1, i + 4).some(Boolean)) return i
  }
  return -1
}

function textOf(words: HeardWord[]): string {
  return words.reduce((s, w) => (s && !w.join ? `${s} ${w.text}` : s + w.text), '').replace(/\s*(\.\.\.|…)$/, '').trim()
}

// The moment from which words are the person's, who begins at word i. Words move a little while they are worked out, so
// it is the middle of the word before. Up to two words before i, when they are the first ones heard, are the person's
// too ("Tell me", over a reply with "tell" in it), unless the reply says them together.
function begin(words: HeardWord[], i: number, reply: string): number {
  const first = words.slice(0, i).map((w) => plain(w.text))
  const near = first.every((_, k) => words[k + 1].start - words[k].end < NEAR_MS)
  const read = first.length === 2 && ` ${reply.split(/\s+/).map(plain).join(' ')} `.includes(` ${first.join(' ')} `)
  if (first.length <= 2 && near && !read && !STOPS.has(plain(words[i].text))) i = 0
  return i > 0 ? (words[i - 1].start + words[i - 1].end) / 2 : words[i].start - 1000
}

const COMMAND = /^send( it| message| now)?[.!]*$/i
const ONLY_STOP = /^(stop|wait|pause|enough|hold on)( stop| wait)*[.!,]*$/i

export class LocalVoice {
  on = false
  /** False until the listener has loaded. */
  ready = false
  private o: LocalVoiceOptions
  private kept = '' // words of a message that could not be sent
  private words: HeardWord[] = []
  private from = -Infinity // words that began before this are not the person's
  private tail: { reply: string; end: number } | null = null // the reply that ended within these words
  private loud = false
  private quietAt = 0
  private caught = 0
  private verdict: { p: number; text?: string } | null = null // `text`: asked about these words, p is 0 until the answer
  private timer: ReturnType<typeof setTimeout> | null = null
  private counting = false
  private sending = false
  private talking = false
  private suspected = false // the last words looked like the person talking over the reply
  private interrupted = false // the words so far began over a reply
  private held = false // the reply is paused, because a voice was heard
  private holdTimer: ReturnType<typeof setTimeout> | null = null
  private echo = 0 // how loud the reply itself is in the microphone
  private levels: { at: number; rms: number }[] = []
  private peak = 0 // of the sound that paused the reply
  private strongFrom = 0 // a voice louder than that began here
  private strongAt = -Infinity
  private queue: { text: string; member: string }[] = []
  private now: { text: string; member: string } | null = null

  constructor(o: LocalVoiceOptions) {
    this.o = o
  }

  get speaking(): boolean {
    return this.talking
  }

  get reading(): { text: string; member: string } | null {
    return this.talking ? this.now : null
  }

  start(): void {
    if (this.on) return
    this.on = true
    this.ready = false
    this.loud = false
    this.kept = ''
    this.echo = 0
    this.forget()
    this.o.listener.start({
      ready: () => {
        this.ready = true
        this.o.changed?.()
      },
      sound: (voice, at) => {
        this.loud = voice
        if (!voice) this.quietAt = at
        else if (this.held) this.hold()
        this.verdict = null
        this.weigh()
        if (!voice) void this.pump()
      },
      level: (rms) => this.level(rms),
      words: (w) => this.heardWords(w),
      turn: (p, at) => {
        if (at < this.quietAt) return
        this.verdict = { p }
        this.weigh()
      },
      caughtUp: (at) => {
        const was = this.caught >= this.quietAt + CAUGHT_MS
        this.caught = at
        if (!was && at >= this.quietAt + CAUGHT_MS) this.weigh()
      },
      failed: (p) => {
        this.stop()
        this.o.failed?.(p)
      },
    })
    this.o.changed?.()
  }

  stop(): void {
    if (!this.on) return
    this.on = false
    this.clearTimer()
    this.o.listener.stop()
    this.letGo()
    this.queue = []
    if (this.talking) this.o.speaker.stop()
    this.talking = false
    this.o.changed?.()
  }

  /** A tap: the voice stops and the queued replies are dropped. */
  bargeIn(): void {
    this.queue = []
    if (this.talking) this.o.speaker.stop()
  }

  /** The box was sent or emptied by hand. */
  clear(): void {
    if (this.sending || !this.text()) return
    this.kept = ''
    this.forget()
    this.o.listener.cut()
    this.clearTimer()
  }

  sendNow(): boolean {
    if (!this.on || this.sending || !this.text()) return false
    this.clearTimer()
    void this.go()
    return true
  }

  choiceChanged(): void {
    this.weigh()
  }

  say(text: string, member: string): void {
    if (!this.on || !text.trim()) return
    this.queue.push({ text, member })
    void this.pump()
  }

  private forget(): void {
    this.words = []
    this.verdict = null
    this.tail = null
    this.suspected = false
  }

  // The person's words. After a reply was read to its end, its last words may be among them.
  private mine(): HeardWord[] {
    let from = this.from
    if (this.tail) {
      const { reply, end } = this.tail
      const i = interruption(this.words.map((w) => w.text), reply)
      from = i >= 0 && this.words[i].start > end - TAIL_MS ? Math.min(begin(this.words, i, reply), end - 100) : end - 100
    }
    return this.words.filter((w) => w.start >= from)
  }

  // Manual: the word "send" said alone after a pause.
  private command(): boolean {
    if (this.o.sendWhen?.() !== 'manual') return false
    const w = this.mine()
    for (let i = Math.max(0, w.length - 2); i < w.length; i++) {
      if (COMMAND.test(textOf(w.slice(i))) && (i === 0 || w[i].start - w[i - 1].end > 300)) return true
    }
    return false
  }

  private text(): string {
    let said = textOf(this.mine())
    if (this.command()) said = said.replace(/\s*\bsend( it| message| now)?[.!]*$/i, '')
    return [this.kept, said].filter(Boolean).join(' ')
  }

  private heardWords(w: HeardWord[]): void {
    this.words = w
    if (this.talking) {
      return this.overReply(this.suspected)
    }
    if (this.sending) return
    this.o.heard(this.text())
    this.weigh()
  }

  // Whether the person talks over the reply. The first guess at a sound is often wrong, so it must be seen twice, or
  // once when the voice has ended. "Stop" counts at once.
  private overReply(sure: boolean): void {
    if (this.interrupted) return // stopped already
    const words = this.words.map((w) => w.text)
    const at = this.now ? interruption(words, this.now.text) : -1
    this.suspected = at >= 0
    if (at < 0 || !(sure || STOPS.has(plain(words[at])))) return
    this.interrupt(begin(this.words, at, this.now!.text))
  }

  private level(rms: number): void {
    const now = Date.now()
    this.levels = [...this.levels.filter((l) => l.at > now - 1000), { at: now, rms }]
    if (!this.talking || this.interrupted || this.held || !this.loud || rms <= this.echo * LOUDER) return
    if (now - this.strongAt > DIP_MS) this.strongFrom = now
    this.strongAt = now
    if (now - this.strongFrom >= HOLD_MS && this.o.speaker.pause?.()) {
      this.peak = Math.max(...this.levels.map((l) => l.rms))
      this.hold()
    }
  }

  // The reply is silent now, so a voice that goes on is a person's.
  private hold(): void {
    this.letGo()
    this.held = true
    this.holdTimer = setTimeout(() => {
      if (this.loud) return this.interrupt(this.strongFrom - 300) // a word begins softly
      this.holdTimer = setTimeout(() => this.goOn(), GIVE_UP_MS - SURE_MS)
    }, SURE_MS)
  }

  private letGo(): void {
    if (this.holdTimer) clearTimeout(this.holdTimer)
    this.holdTimer = null
    this.held = false
  }

  // It was the reply itself, or a short "mm-hm".
  private goOn(): void {
    if (!this.held) return
    this.letGo()
    this.echo = Math.max(this.echo, this.peak)
    this.strongAt = -Infinity
    this.o.speaker.resume?.()
  }

  private interrupt(from: number): void {
    this.letGo()
    this.from = from
    this.interrupted = true
    this.queue = []
    this.o.speaker.stop() // pump()'s wait ends
  }

  private clearTimer(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    if (!this.counting) return
    this.counting = false
    this.o.countdown?.(null)
  }

  private weigh(): void {
    if (this.talking && !this.loud && this.caught >= this.quietAt + CAUGHT_MS) {
      this.overReply(true)
      if (!this.interrupted) this.goOn()
      return
    }
    const text = this.text()
    const wait = !this.on || this.talking || this.sending || this.loud || !text || this.caught < this.quietAt + CAUGHT_MS
    const when = this.o.sendWhen?.() ?? 'normal'
    if (wait || (when === 'manual' && !this.command())) return this.clearTimer()
    if (when !== 'manual' && this.o.listener.finished && this.verdict?.text !== text) this.judge(text)
    const kind = when === 'manual' || (this.verdict && this.verdict.p > FINISHED) ? 'done' : 'open'
    const ms = (this.o.listener.waits ?? SEND_MS)[when === 'manual' ? 'short' : when]
    const few = text.split(' ').length <= 3
    const goes = this.quietAt + (kind === 'open' && few ? Math.min(ms.open, ms.done + SHORT_EXTRA_MS) : ms[kind])
    if (this.counting) return // new spelling of the same words: the countdown goes on
    this.clearTimer()
    this.timer = setTimeout(() => {
      this.counting = true
      const left = Math.max(300, Math.min(COUNT_MS[kind], goes - Date.now()))
      this.timer = setTimeout(() => {
        this.timer = null
        this.counting = false
        void this.go()
      }, left)
      this.o.countdown?.(left)
    }, Math.max(0, goes - COUNT_MS[kind] - Date.now()))
  }

  private judge(text: string): void {
    const asked = { text, p: 0 }
    this.verdict = asked
    this.o.listener.finished!(text).then(
      (p) => {
        asked.p = p
        if (this.verdict === asked) this.weigh()
      },
      () => {}, // no answer: the longer wait
    )
  }

  private async go(): Promise<void> {
    const words = this.text()
    if (!this.on || this.sending || !words) return
    this.sending = true
    const over = this.interrupted
    this.interrupted = false
    this.forget()
    this.o.listener.cut() // what is said from now on is the next message
    let sent = false
    try {
      // "stop" after a reply was for the voice, not for the agent.
      sent = (over && ONLY_STOP.test(words)) || (await this.o.send(words))
    } catch {
      sent = false
    }
    this.kept = sent ? '' : words
    setTimeout(() => {
      this.sending = false
      if (!this.on) return
      this.o.heard(this.text())
      this.weigh()
      void this.pump()
    }, SETTLE_MS)
  }

  private async pump(): Promise<void> {
    if (!this.on || this.talking || this.sending || this.loud || this.text() || this.queue.length === 0) return
    const next = this.queue.shift()!
    this.now = next
    this.talking = true
    this.interrupted = false
    this.letGo()
    this.echo *= FORGET
    this.strongAt = -Infinity
    this.from = -Infinity
    this.forget()
    this.o.listener.cut()
    this.o.changed?.()
    try {
      await this.o.speaker.speak(next.text, next.member)
    } catch {
      /* a voice that fails is skipped */
    }
    this.talking = false
    this.now = null
    if (!this.on) return
    if (this.from === -Infinity) this.tail = { reply: next.text, end: Date.now() }
    this.o.changed?.()
    if (this.queue.length > 0) return this.pump()
    this.o.heard(this.text())
    this.weigh()
  }
}
