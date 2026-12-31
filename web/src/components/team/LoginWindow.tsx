// "Log in to a website" on the big computer: a private browser window in place of the agent's screen, which the agent
// cannot see and nothing records (POST /runs/{id}/login, images/linux-desktop-v1/login.py). Done gives the agent the
// signed-in browser, never the password (POST /runs/{id}/login/done). The steps are in team.ts (loginStep).
import { useState } from 'react'
import { t } from '../../i18n'
import type { LoginPress, LoginStep } from '../../team'

// The owner's order (2026-12-31): the window says that it is a beta wherever it asks for something.
function Beta() {
  return <strong className="team-login-beta">{t('Beta: under development')}</strong>
}

export function LoginButton({ onAsk }: { onAsk: () => void }) {
  return (
    <button type="button" className="team-pw-btn" onClick={onAsk}>
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d="M14 4h5v16h-5 M4 12h10 M10 8l4 4-4 4" />
      </svg>
      {t('Log in to a website')}
    </button>
  )
}

interface Props {
  step: LoginStep
  site: string
  asking: boolean // the owner pressed the button and is typing the address
  shared: boolean // Done went through just now
  failed: LoginPress // the press the server refused
  onOpen: (url: string) => void
  onDone: () => void
  onCancel: () => void
  onClose: () => void // hides the address box or the line about the shared account
}

export default function LoginBar({ step, site, asking, shared, failed, onOpen, onDone, onCancel, onClose }: Props) {
  const [url, setUrl] = useState('')
  if (step === 'opening') {
    return (
      <div className="team-pw-bar" role="status">
        <p>{t('Opening a private window. Do not type your password yet.')}</p>
      </div>
    )
  }
  if (step === 'ready' || step === 'closing') {
    const bad = failed === 'done' || failed === 'cancel'
    return (
      <div className={`team-pw-bar is-ready${bad ? ' is-bad' : ''}`} role="status">
        <p>
          <strong className="team-login-site">{t('Private window: {site}', { site })}</strong>
          <Beta />{' '}
          {bad ? t('That did not work. Press Done or Cancel again.') : t('This window is designed to stay hidden from the agent and out of the recording. Sign in, then press Done.')}
        </p>
        <button type="button" className="team-btn is-quiet" disabled={step === 'closing'} onClick={onCancel}>
          {t('Cancel')}
        </button>
        <button type="button" className="team-btn" disabled={step === 'closing'} onClick={onDone}>
          {t('Done')}
        </button>
      </div>
    )
  }
  if (step !== 'offer') return null
  if (asking) {
    return (
      <form
        className={`team-pw-bar${failed === 'open' ? ' is-bad' : ''}`}
        onSubmit={(e) => {
          e.preventDefault()
          if (url.trim()) onOpen(url.trim())
        }}
      >
        <p>
          <Beta />{' '}
          <label htmlFor="team-login-url">
            {failed === 'open'
              ? t('Could not open a private window. Check the address and try again.')
              : t('Which website? It opens in a private window, designed to stay hidden from the agent.')}
          </label>
        </p>
        <input
          id="team-login-url"
          className="team-login-url"
          autoFocus
          dir="ltr"
          inputMode="url"
          autoCapitalize="none"
          autoComplete="off"
          spellCheck={false}
          maxLength={2000}
          placeholder="github.com"
          value={url}
          onChange={(e) => setUrl(e.target.value)}
        />
        <button type="button" className="team-btn is-quiet" onClick={onClose}>
          {t('Cancel')}
        </button>
        <button type="submit" className="team-btn" disabled={!url.trim()}>
          {t('Open')}
        </button>
      </form>
    )
  }
  if (!shared) return null
  return (
    <div className="team-pw-bar is-ready" role="status">
      <p>{t('The agent can now use your account on {site} until the computer stops. The recording shows it from now on.', { site })}</p>
      <button type="button" className="team-btn" onClick={onClose}>
        {t('OK')}
      </button>
    </div>
  )
}
