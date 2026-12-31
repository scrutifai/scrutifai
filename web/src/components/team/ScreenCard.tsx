// One team computer: a header (name, model, what the agent is doing) over its live screen. The big one sits in the
// middle and takes the owner's mouse and keys; the small ones sit in the left column and a click makes one big.
// A stopped computer that is big shows `recording` where its screen was (Recordings.tsx).
// A member's job title ("QA tester") follows its label. With `onJob` the owner can set or change it here: the pencil
// opens a one-line box, Enter saves and Escape cancels.
// With `onPassword` the big one has "Pause recording and enter password" (PasswordPause.tsx).
// With `onLogin` it has "Log in to a website", which shows a private browser in place of the screen (LoginWindow.tsx).
import { useEffect, useState, type ComponentType, type ReactNode } from 'react'
import LiveView from '../LiveView'
import { t } from '../../i18n'
import {
  JOB_MAX, agentProblem, cleanJob, firstLine, loginStep, memberName, memberState, ownerCanType, passwordStep, screenClass, type LoginPress, type PasswordPress,
  type TeamMember,
} from '../../team'
import { GpuBadge } from './GpuSwitch'
import HelperSquares from './HelperSquares'
import LoginBar, { LoginButton } from './LoginWindow'
import PasswordBar, { PasswordButton } from './PasswordPause'
import type { ScreenProps } from './source'

const LIVE = ['running', 'user_control']

export function Dots({ label }: { label: string }) {
  return (
    <span className="team-dots" role="status" aria-label={t('{name} is working', { name: label })}>
      <s />
      <s />
      <s />
    </span>
  )
}

type SaveJob = (job: string | null) => Promise<void>

// The job after the label, and the owner's way to change it.
function MemberJob({ m, onJob }: { m: TeamMember; onJob?: SaveJob }) {
  const [text, setText] = useState<string | null>(null) // null: not being changed
  const [saving, setSaving] = useState(false)
  const [failed, setFailed] = useState(false)
  const what = t('Change the job of {name}', { name: m.label })

  async function save() {
    const job = cleanJob(text ?? '')
    if (!onJob || job === (m.job || null)) return setText(null) // nothing changed
    setSaving(true)
    setFailed(false)
    try {
      await onJob(job)
      setText(null)
    } catch {
      setFailed(true) // the box stays open with what was typed
    } finally {
      setSaving(false)
    }
  }

  if (text !== null) {
    return (
      <>
        <input
          className={`team-job-input${failed ? ' is-bad' : ''}`}
          autoFocus
          value={text}
          maxLength={JOB_MAX}
          disabled={saving}
          aria-label={what}
          aria-invalid={failed}
          title={failed ? t('Could not save the job. Try again.') : undefined}
          placeholder={t('A job, such as QA tester')}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault()
              void save()
            } else if (e.key === 'Escape') {
              e.stopPropagation() // only this box closes: the page's own Escape (hide the chat) does not run
              setFailed(false)
              setText(null)
            }
          }}
          onBlur={() => {
            if (!saving && !failed) setText(null)
          }}
        />
        {failed && (
          <span className="team-job-fail" role="alert">
            {t('Could not save the job. Try again.')}
          </span>
        )}
      </>
    )
  }
  return (
    <>
      {m.job && (
        <span className="team-card-job" title={m.job}>
          · {m.job}
        </span>
      )}
      {onJob && (
        <button type="button" className="team-job-edit" title={what} aria-label={what} onClick={() => setText(m.job ?? '')}>
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="M4 20h4L19 9l-4-4L4 16z M13.5 6.5l4 4" />
          </svg>
        </button>
      )}
    </>
  )
}

export function MemberHead({ m, model, big, onJob, action }: { m: TeamMember; model: string | null; big: boolean; onJob?: SaveJob; action?: ReactNode }) {
  const state = memberState(m)
  const problem = agentProblem(m)
  const task = m.task ? firstLine(m.task).first : ''
  return (
    <div className="team-card-head">
      <span className={`team-state-dot is-${state.toLowerCase()}`} aria-hidden="true" />
      <strong className="team-card-name">{m.label}</strong>
      <MemberJob m={m} onJob={onJob} />
      {model && <span className="team-chip">{model}</span>}
      {m.gpu && <GpuBadge />}
      {problem !== null && (
        <span
          className="team-fail"
          role="img"
          tabIndex={0}
          aria-label={problem ? t('Agent could not start: {reason}', { reason: problem }) : t('Agent could not start')}
          title={problem ? t('Agent could not start: {reason}', { reason: problem }) : t('Agent could not start')}
        />
      )}
      {big && task && (
        <span className="team-card-task" title={m.task ?? ''}>
          {task}
        </span>
      )}
      <span className="team-card-state">
        {state === 'Working' || state === 'Thinking' ? <Dots label={m.label} /> : null}
        {state === 'Reconnecting' ? t('Reconnecting…') : t(state)}
      </span>
      {action}
    </div>
  )
}

export default function ScreenCard({
  m,
  big,
  model,
  onShow,
  Screen,
  stream = true,
  extra = '',
  overlay,
  recording,
  onJob,
  onPassword,
  onLogin,
}: {
  m: TeamMember
  big: boolean
  model: string | null
  onShow: () => void
  Screen?: ComponentType<ScreenProps>
  stream?: boolean // false: off screen, so no live view (a tree team's rail and overview, L15)
  extra?: string // more class names (teamTree.css)
  overlay?: ReactNode // over the screen, taking no clicks of its own (voice mode's bar, VoiceMode.tsx)
  recording?: ReactNode // a stopped computer's recording or its "no recording" line, in place of the screen
  onJob?: SaveJob // the owner sets or changes this member's job title (null: none)
  onPassword?: (press: 'pause' | 'back') => Promise<void> // pause the recording for a password, or give the computer back
  onLogin?: (press: 'open' | 'done' | 'cancel', url?: string) => Promise<void> // the private login window
}) {
  const live = LIVE.includes(m.status)
  const [pressed, setPressed] = useState<PasswordPress>(null)
  const [refused, setRefused] = useState<PasswordPress>(null)
  // The feed has caught up with the press (or the computer stopped): from here on it tells the step by itself.
  useEffect(() => {
    setPressed(null)
    setRefused(null)
  }, [m.status])
  const step = passwordStep(m, pressed)
  // The private login window. Its state is the feed's too, so a reloaded page shows the window again.
  const [loginPressed, setLoginPressed] = useState<LoginPress>(null)
  const [loginRefused, setLoginRefused] = useState<LoginPress>(null)
  const [asking, setAsking] = useState(false)
  const [shared, setShared] = useState(false)
  useEffect(() => {
    setLoginPressed(null)
    setLoginRefused(null)
    setAsking(false)
  }, [m.status, m.login?.state])
  const login = onLogin && big ? loginStep(m, loginPressed) : 'off'
  const inLogin = login === 'ready' || login === 'closing'
  const props: ScreenProps = {
    runId: m.run_id,
    active: live && stream,
    // Locked while the private window opens: a password typed then would go to the agent's screen.
    interactive: big && (inLogin ? login === 'ready' : login !== 'opening' && ownerCanType(step)),
    path: inLogin ? 'login/live' : 'live',
  }

  async function pressLogin(what: 'open' | 'done' | 'cancel', url?: string) {
    setLoginPressed(what)
    setLoginRefused(null)
    setShared(false)
    try {
      await onLogin?.(what, url)
      setShared(what === 'done')
    } catch {
      setLoginPressed(null)
      setLoginRefused(what)
    }
  }

  async function press(what: 'pause' | 'back') {
    setPressed(what) // at once: the keyboard is locked before the server has answered
    setRefused(null)
    try {
      await onPassword?.(what)
    } catch {
      setPressed(null)
      setRefused(what)
    }
  }

  return (
    <div className={`${screenClass(big, m.role)}${extra ? ` ${extra}` : ''}`} data-member={m.label}>
      <MemberHead
        m={m}
        model={model}
        big={big}
        onJob={onJob}
        action={
          <>
            {login === 'offer' && step === 'offer' && !asking && <LoginButton onAsk={() => setAsking(true)} />}
            {big && onPassword && step === 'offer' && (login === 'offer' || login === 'off') && <PasswordButton onPause={() => void press('pause')} />}
          </>
        }
      />
      {big && onPassword && <PasswordBar step={step} failed={refused} onEntered={() => void press('back')} />}
      {onLogin && (step === 'offer' || inLogin) && (
        <LoginBar
          step={login}
          site={m.login?.site ?? ''}
          asking={asking}
          shared={shared && m.login?.state === 'shared'}
          failed={loginRefused}
          onOpen={(url) => void pressLogin('open', url)}
          onDone={() => void pressLogin('done')}
          onCancel={() => void pressLogin('cancel')}
          onClose={() => {
            setAsking(false)
            setShared(false)
            setLoginRefused(null)
          }}
        />
      )}
      <div className="team-card-screen">
        {recording ?? (Screen ? <Screen {...props} /> : <LiveView key={props.path} {...props} />)}
        {live && <HelperSquares helpers={m.helpers} />}
        {overlay}
      </div>
      {!big && (
        <button
          type="button"
          className="team-swap"
          title={t('Show {name} big', { name: memberName(m.label, m.job) })}
          aria-label={t('Show {name} big', { name: memberName(m.label, m.job) })}
          onClick={onShow}
        />
      )}
    </div>
  )
}
