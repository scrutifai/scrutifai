// Hands-free voice chat for the team chat (docs/superpowers/specs/2026-12-20-voice-chat-design.md). The logic is in
// handsFree.ts and speaker.ts; this hook ties it to ChatPanel's box, tab and feed.
import { useCallback, useEffect, useReducer, useRef, useState } from 'react'
import { lang } from './i18n'
import { voiceLang, type VoiceProblem } from './voice'
import { HandsFree, handsFreeOffered, newToRead, voicePartner, type RecognitionLike } from './handsFree'
import { browserSpeaker, silentSpeaker, speakable, type Speaker, type UtteranceLike, type SynthLike } from './speaker'
import { castVoices, naturalSpeaker } from './naturalVoice'
import { loadPhonon, loudspeaker } from './phonon'
import type { TeamFeed } from './team'
import { browserMeter } from './soundLevel'
import { LocalVoice } from './localVoice'
import { loadListener, SERVER_LISTENS } from './listener/pick'
import { readSendWhen, saveSendWhen, type SendWhen } from './voicePause'
import { QuietClock, browserPage, watchLeaving, type VoiceEnded } from './voiceEnd'
import { LOOK_OFF, WAIT_MS, nextLook } from './voiceLook'

function recognitionClass(): (new () => RecognitionLike) | null {
  const w = window as unknown as { SpeechRecognition?: new () => RecognitionLike; webkitSpeechRecognition?: new () => RecognitionLike }
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null
}

function makeBrowserSpeaker(team: () => string[]): Speaker {
  const synth = (window as unknown as { speechSynthesis?: SynthLike }).speechSynthesis
  const Utterance = (window as unknown as { SpeechSynthesisUtterance?: new (text: string) => UtteranceLike }).SpeechSynthesisUtterance
  if (!synth || !Utterance) return silentSpeaker
  synth.getVoices() // Chrome loads its voices on the first ask
  return browserSpeaker(synth, (text) => new Utterance(text), team)
}

/** `local`: this server has the voice files, so the reading voice is made on this device too. */
function makeSpeaker(local: boolean, team: () => string[], voiceOf: (member: string) => string): Speaker {
  const fallback = makeBrowserSpeaker(team)
  return local ? naturalSpeaker({ load: loadPhonon, out: loudspeaker(), voiceOf, fallback }) : fallback
}

/** `text` is the message box. `setText` shows what was heard; `send` is ChatPanel's own send to the current tab (false
 * when nothing was sent). */
export function useVoiceChat(p: { feed: TeamFeed; tab: string; text: string; setText: (t: string) => void; send: (words: string, to: string) => Promise<boolean> }) {
  const code = voiceLang(lang, navigator.language)
  // Our own listener is there (on this device or on our servers): voice mode uses it, in every browser.
  const [ears, setEars] = useState<Awaited<ReturnType<typeof loadListener>> | null>(null)
  const local = ears !== null
  useEffect(() => {
    void loadListener().then(async (m) => {
      if (await m.hasListener()) setEars(() => m)
    }, () => {})
  }, [])
  // Where our own servers listen, no other company may: the browser's recognition is never the fallback there.
  const offered = handsFreeOffered(code, local || (!SERVER_LISTENS && !!recognitionClass())) && p.feed.stopped_at === null
  const [shown, setShown] = useState({ on: false, speaking: false })
  const [ended, setEnded] = useState<VoiceEnded | null>(null) // why voice mode ended by itself
  const quiet = useRef<QuietClock | null>(null)
  const [problem, setProblem] = useState<VoiceProblem>(null)
  const [sendWhen, setSendWhen] = useState<SendWhen>(() => readSendWhen(window.localStorage))
  const sendWhenNow = useRef(sendWhen)
  const latest = useRef(p)
  useEffect(() => {
    latest.current = p
  })
  const hf = useRef<HandsFree | LocalVoice | null>(null)
  const seen = useRef(new Set<string>())
  const cast = useRef(castVoices())
  // Who voice mode talks with: the tab it was switched on in, until it is switched off (a click on another screen only
  // changes the tab shown). Reading and sending both use it.
  const [locked, setLocked] = useState<string | null>(null)
  const partner = voicePartner(locked, p.tab)
  const partnerNow = useRef(partner)
  useEffect(() => {
    partnerNow.current = partner
  })
  // What the page shows (voiceLook.ts): the ring and the slim bar.
  const [look, dispatch] = useReducer(nextLook, LOOK_OFF)
  const wait = useRef<ReturnType<typeof setTimeout> | null>(null)
  const reading = useRef(false)
  const endWait = () => {
    if (wait.current) clearTimeout(wait.current)
    wait.current = null
  }

  // Ends at once: the microphone is off, the voice stops, and words not sent yet stay in the box.
  const endBecause = useCallback((e: VoiceEnded) => {
    if (!hf.current?.on) return
    hf.current.stop()
    setEnded(e)
  }, [])
  function quietClock(): QuietClock {
    quiet.current ??= new QuietClock(() => endBecause({ why: 'quiet' }))
    return quiet.current
  }

  function controller(): HandsFree | LocalVoice {
    if (hf.current && !hf.current.on && hf.current instanceof LocalVoice !== local) hf.current = null
    if (!hf.current) {
      const shared = {
        sendWhen: () => sendWhenNow.current,
        countdown: (ms: number | null) => dispatch({ type: 'countdown', ms }),
        speaker: makeSpeaker(
          local,
          () => latest.current.feed.members.map((m) => m.label),
          (member) => cast.current(member),
        ),
        heard: (t: string) => {
          latest.current.setText(t)
          if (t.trim()) quietClock().restart()
          endWait()
          dispatch({ type: 'heard', words: t })
        },
        // What is in the box is sent: a box sent or cleared by hand sends nothing.
        send: async () => {
          const words = latest.current.text.trim()
          if (!words) return true
          const sent = await latest.current.send(words, partnerNow.current)
          if (sent) {
            dispatch({ type: 'sent', words })
            quietClock().restart()
            endWait()
            wait.current = setTimeout(() => dispatch({ type: 'rest' }), WAIT_MS)
          }
          return sent
        },
        failed: setProblem,
        changed: () => {
          const c = hf.current!
          setShown({ on: c.on, speaking: c.speaking })
          if (!c.on) {
            setLocked(null)
            endWait()
            quietClock().stop()
            reading.current = false
            return dispatch({ type: 'stop' })
          }
          dispatch({ type: c instanceof LocalVoice && !c.ready ? 'prepare' : 'start' })
          const r = c.reading
          if (r || (c instanceof LocalVoice && !c.ready)) quietClock().stop()
          else quietClock().restart()
          if (r) {
            endWait()
            reading.current = true
            dispatch({ type: 'speak', member: r.member, words: r.text })
          } else if (reading.current) {
            reading.current = false
            dispatch({ type: 'spoke' })
          }
        },
      }
      hf.current = ears
        ? new LocalVoice({ ...shared, listener: ears.microphoneListener() })
        : new HandsFree({ ...shared, lang: code ?? 'en-GB', makeRecognition: () => new (recognitionClass()!)(), makeMeter: browserMeter })
    }
    return hf.current
  }

  function toggle() {
    const c = controller()
    if (c.on) return c.stop()
    setProblem(null)
    setEnded(null)
    cast.current = castVoices() // new voices each time voice mode is switched on
    seen.current = new Set(latest.current.feed.messages.map((m) => m.id)) // R2: never the backlog
    partnerNow.current = latest.current.tab
    setLocked(latest.current.tab)
    c.start()
  }

  // R2: the new replies in the tab the person talks in.
  useEffect(() => {
    const c = hf.current
    if (!c?.on) return
    for (const m of newToRead(p.feed.messages, seen.current, partner, p.feed.members)) c.say(speakable(m.text), m.from)
  }, [p.feed.messages, p.feed.members, partner])

  // Another browser tab, window or program: voice mode must not go on in the background. The question for the microphone
  // also takes the focus, so until it listens only a hidden page counts.
  useEffect(() => {
    if (!shown.on) return
    const page = browserPage()
    const ready = () => !(hf.current instanceof LocalVoice) || hf.current.ready
    return watchLeaving({ ...page, focused: () => page.focused() || !ready() }, () => endBecause({ why: 'left' }))
  }, [shown.on, endBecause])

  // Another member's chat: the talk with this one is over.
  useEffect(() => {
    if (locked !== null && p.tab !== locked) endBecause({ why: 'other', name: locked })
  }, [p.tab, locked, endBecause])

  // The box was sent or cleared by hand.
  useEffect(() => {
    if (p.text !== '') return
    hf.current?.clear()
    dispatch({ type: 'cleared' })
  }, [p.text])

  useEffect(() => {
    if (!offered) hf.current?.stop()
  }, [offered])
  useEffect(
    () => () => {
      hf.current?.stop()
      quiet.current?.stop()
      endWait()
    },
    [],
  )
  const bargeIn = useCallback(() => hf.current?.bargeIn(), [])
  const toggleNow = useRef(toggle)
  useEffect(() => {
    toggleNow.current = toggle
  })
  function chooseSendWhen(when: SendWhen) {
    sendWhenNow.current = when
    setSendWhen(when)
    saveSendWhen(window.localStorage, when)
    hf.current?.choiceChanged()
  }
  const sendNow = useCallback(() => hf.current?.sendNow() ?? false, [])
  // Enter sends what was said, also when the message box has no focus. A press inside a box, a button or a computer's
  // screen belongs to that.
  useEffect(() => {
    if (!shown.on) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.repeat && e.target === document.body && sendNow()) e.preventDefault()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [shown.on, sendNow])
  const stableToggle = useCallback(() => toggleNow.current(), [])

  return {
    offered,
    local,
    onServer: local && SERVER_LISTENS,
    on: shown.on,
    speaking: shown.speaking,
    problem,
    ended,
    look,
    partner,
    toggle: stableToggle,
    bargeIn,
    sendNow,
    sendWhen,
    chooseSendWhen,
  }
}
