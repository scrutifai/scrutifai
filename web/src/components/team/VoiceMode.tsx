// Voice mode on the team page (O2b, C:/work/demo-team/mockup/voice/o2b.html; logic in useVoiceChat, looks in
// voiceLook.ts). A round voice button next to "Chat". While it is on, that button is a red square, and the focused screen
// gets a soft ring on its border and a slim bar along its bottom edge: the words on the left, a waveform and the same
// red square at the lower right. The square always ends voice mode at once. Neither takes a click except the square, so the computer stays fully usable. With no screen in focus the same bar
// sits at the foot of the chat.
import type { CSSProperties } from 'react'
import { t } from '../../i18n'
import type { useVoiceChat } from '../../useVoiceChat'
import type { SendWhen } from '../../voicePause'
import { lastWords, lookTint, ringFor, type VoiceLook } from '../../voiceLook'

type VoiceChat = ReturnType<typeof useVoiceChat>

/** What the page needs to draw the ring and the bar on the focused screen. */
export interface VoiceShown {
  look: VoiceLook
  tab: string
  onOff: () => void // voice mode off
}

const WAVE = Array.from({ length: 14 }, (_, i) => 30 + Math.round(Math.abs(Math.sin(i * 0.9) * Math.cos(i * 0.31)) * 70))

function StopIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <rect x="5" y="5" width="14" height="14" rx="2.5" />
    </svg>
  )
}

function WaveIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M4 10v4M8 7v10M12 4v16M16 7v10M20 10v4" />
    </svg>
  )
}

/** The colours a look gives the ring, the bar and the button, as CSS variables. */
function voiceStyle(look: VoiceLook): CSSProperties {
  const [c1, c2, c3] = ringFor(look)
  return { '--vm-c1': `rgb(${c1})`, '--vm-c2': `rgb(${c2})`, '--vm-c3': `rgb(${c3})`, '--vm-tint': lookTint(look) } as CSSProperties
}

/** The voice button next to "Chat": a wave to start, and a red square to stop while voice mode is on. */
export function VoiceButton({ chat, onStart }: { chat: VoiceChat; onStart: () => void }) {
  if (!chat.offered) return null
  const label = chat.on ? t('End voice chat') : t('Voice mode')
  return (
    <button
      type="button"
      className={`team-voice-btn${chat.on ? ' is-on' : ''}`}
      aria-pressed={chat.on}
      aria-label={label}
      title={chat.on ? label : chat.onServer ? t('Talk to the team. Your message goes when you finish, and replies are read aloud. Your voice goes to our servers to be turned into text, and we do not keep it.') : chat.local ? t('Talk to the team. Your message goes when you finish, and replies are read aloud. Your voice stays on this device.') : t('Talk to the team. A pause sends what you said, and replies are read aloud. Your browser sends your voice to its maker to turn it into text.')}
      onClick={() => {
        if (!chat.on) onStart()
        chat.toggle()
      }}
    >
      {chat.on ? <StopIcon /> : <WaveIcon />}
    </button>
  )
}

/** The voice errors under the chat (they switch voice mode off). */
export function VoiceProblem({ chat }: { chat: VoiceChat }) {
  if (chat.problem === 'blocked') return <p className="team-error">{t('The microphone is blocked. Allow it in your browser settings.')}</p>
  if (chat.problem === 'failed') return <p className="team-error">{t('Voice typing is not working right now. Please type instead.')}</p>
  if (chat.problem === 'busy') return <p className="team-error">{t('Voice chat is full right now. Please type, or try again later.')}</p>
  return null
}

/** Why voice mode ended by itself. */
export function VoiceEndedNote({ chat }: { chat: VoiceChat }) {
  const { ended } = chat
  if (!ended || chat.on) return null
  return (
    <p className="team-voice-ended" role="status">
      {ended.why === 'left' && t('Voice chat ended because you left this page.')}
      {ended.why === 'quiet' && t('Voice chat ended because nobody was talking.')}
      {ended.why === 'other' && t('Voice chat with {name} ended.', { name: ended.name })}
    </p>
  )
}

/** When a message goes, under the chat while voice mode is on. */
export function VoiceSendWhen({ chat }: { chat: VoiceChat }) {
  if (!chat.on) return null
  return (
    <label className="team-voice-when">
      <span>{t('Send after')}</span>
      <select value={chat.sendWhen} onChange={(e) => chat.chooseSendWhen(e.target.value as SendWhen)}>
        <option value="short">{t('A short pause')}</option>
        <option value="normal">{t('A normal pause')}</option>
        <option value="long">{t('A long pause')}</option>
        <option value="manual">{t('I say "send"')}</option>
      </select>
      {chat.sendWhen === 'manual' && <span>{t('Say "send" or press Enter when you are done.')}</span>}
    </label>
  )
}

/** While voice mode is on: that this is AI (the EU's AI Act asks for it), and who made the parts. */
export function VoiceAiNote({ chat }: { chat: VoiceChat }) {
  if (!chat.on) return null
  return (
    <p className="team-voice-note">
      {t('You are talking to AI, and the voices you hear are made by AI.')}{' '}
      {chat.onServer && <>{t('Your voice goes to our servers to be turned into text. We do not keep it.')} </>}
      {chat.local && (
        <a href={chat.onServer ? '/voice-licences-server.txt' : '/voice-licences.txt'} target="_blank" rel="noreferrer">
          {t('Who made the voices')}
        </a>
      )}
    </p>
  )
}

/** The soft gradient ring round the focused screen: behind the card, so only its edge shows. */
export function VoiceRing({ look }: { look: VoiceLook }) {
  return (
    <>
      <div className={`vm-ring vm-halo is-${look.kind}`} style={voiceStyle(look)} aria-hidden="true" />
      <div className={`vm-ring is-${look.kind}`} style={voiceStyle(look)} aria-hidden="true" />
    </>
  )
}

/** The slim bar: words on the left, the red square and the waveform (or three soft dots while waiting for the reply) at the
 * lower right. `docked`: at the foot of the chat instead of over the screen. */
export function VoiceBar({ v, docked = false }: { v: VoiceShown; docked?: boolean }) {
  const { look } = v
  if (look.kind === 'off') return null
  const speaking = look.kind === 'speaking'
  const who = speaking ? look.member : t('You')
  return (
    <div className={`vm-bar is-${look.kind}${docked ? ' is-docked' : ''}`} style={voiceStyle(look)} role="status" aria-live="polite">
      <span className="vm-tag">{who}</span>
      <span className="vm-words" key={`${look.kind}:${speaking ? look.member : ''}`}>
        {look.kind === 'preparing' && <b>{t('Getting ready to listen')}</b>}
        {look.kind === 'listening' && (
          <>
            <b>{t('Start speaking')}</b> <span className="vm-hint">{t('To {name}', { name: v.tab })}</span>
          </>
        )}
        {look.kind === 'hearing' && (
          <>
            {lastWords(look.words)}
            <i className="vm-caret" aria-hidden="true" />
          </>
        )}
        {look.kind === 'sending' && (
          <>
            <b>{t('Sending')}</b> <span className="vm-hint">{t('Keep talking to add more')}</span> {lastWords(look.words, 60)}
          </>
        )}
        {look.kind === 'waiting' && <span className="vm-faded">{lastWords(look.words)}</span>}
        {speaking && <span className="vm-read">{look.words}</span>}
      </span>
      {look.kind === 'sending' && <i className="vm-count" style={{ animationDuration: `${look.ms}ms` }} aria-hidden="true" />}
      <span className="vm-side">
        <span className="vm-wave" aria-hidden="true">
          {WAVE.map((h, i) => (
            <i key={i} style={{ height: `${h}%`, animationDelay: `${-(i % 7) * 0.13}s` }} />
          ))}
        </span>
        <span className="vm-dots" aria-hidden="true">
          <s />
          <s />
          <s />
        </span>
        <button type="button" className="vm-stop" aria-label={t('End voice chat')} title={t('End voice chat')} onClick={v.onOff}>
          <StopIcon />
        </button>
      </span>
    </div>
  )
}
