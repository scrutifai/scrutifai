// "Pause recording and enter password" on the big computer. Pressing it stops the agent and the screen recording
// (POST /runs/{id}/password-pause). The owner may type only once the feed says "ready": the host has stopped the
// recording by then (host_agent/supervisor.py). "Password entered" gives the computer back (POST /runs/{id}/hand-back).
// The text does not say that the agent can never learn the password: a key logger it left running before the pause is
// frozen, but the X server queues the keys for it and it reads them after the hand back (seen on 2026-12-30).
// The steps are in team.ts (passwordStep), so ScreenCard can lock the keyboard in between.
import { t } from '../../i18n'
import type { PasswordStep } from '../../team'

interface Props {
  step: PasswordStep
  failed: 'pause' | 'back' | null // the press the server refused
  onPause: () => void
  onEntered: () => void
}

export function PasswordButton({ onPause }: Pick<Props, 'onPause'>) {
  return (
    <button type="button" className="team-pw-btn" onClick={onPause}>
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d="M7 11V8a5 5 0 0 1 10 0v3 M5 11h14v9H5z" />
      </svg>
      {t('Pause recording and enter password')}
    </button>
  )
}

export default function PasswordBar({ step, failed, onEntered }: Omit<Props, 'onPause'>) {
  if (step === 'offer' && failed === 'pause') {
    return (
      <div className="team-pw-bar is-bad" role="alert">
        <p>{t('Could not pause the recording. Do not type a password. Try again.')}</p>
      </div>
    )
  }
  if (step !== 'pausing' && step !== 'ready' && step !== 'resuming') return null
  if (step === 'pausing') {
    return (
      <div className="team-pw-bar" role="status">
        <p>{t('Pausing the recording. Do not type your password yet.')}</p>
      </div>
    )
  }
  return (
    <div className={`team-pw-bar is-ready${failed === 'back' ? ' is-bad' : ''}`} role="status">
      <p>
        {failed === 'back' ? (
          t('Could not start the agent again. The recording is still paused. Try again.')
        ) : (
          <>
            {t("Recording paused. The agent's commands are paused too, but a program that is already running could still read what you type. Enter your password, then press Password entered.")}{' '}
            {t('After that, the agent can use the account you signed in to.')}
          </>
        )}
      </p>
      <button type="button" className="team-btn" disabled={step === 'resuming'} onClick={onEntered}>
        {t('Password entered')}
      </button>
    </div>
  )
}
