import { useEffect, useRef, useState } from 'react'
import { api } from '../api'
import { t } from '../i18n'
import {
  CLOUD_ENTRY,
  ENTERPRISE_MAIL,
  HOW_TO_AGENT,
  LINK_LEAD,
  PLANS_URL,
  STARTUP_MAIL,
  cloudLink,
  cloudText,
  connectToCloud,
  pendingRequest,
  rememberConnected,
  rememberRequest,
  wasConnected,
  type CloudState,
} from '../cloudConnect.ts'

// `/more-computers`, in the open edition only (lib/coreNav.ts OPEN_NAV): what connecting to ScrutifAI's servers
// changes, and the button that starts the sign-in on this PC (cloudConnect.ts). The page sends nothing until the
// button is pressed, and it works while the servers are offline: it then says what happened. Someone who pressed the
// button, left the page and came back sees the same sign-in go on (the request id is kept for this tab).
// The Plans card at the end has the button to the servers' plan page, then Startup and Enterprise, each its own block
// with a link that writes to us. Startup is not on sale yet: Coming soon stands right beside its price, as easy to see
// as the price, and a line under it says the price and details can change. That price is the only one the page names.
// The app bar's Upgrade button leads to this page (addon/none.ts).

export default function MoreComputers() {
  const [state, setState] = useState<CloudState>(() => (wasConnected() ? { step: 'connected', message: '' } : { step: 'idle' }))
  const shown = useRef(true)
  const turn = useRef(0) // only the newest follow() reads and shows: an older one stops at its next read
  const busy = state.step === 'sending' || state.step === 'waiting'
  const text = cloudText(state)
  // The sign-in page's address, for when the browser did not open it. Only a checked one (cloudConnect.ts signInParts).
  const link = cloudLink(state)

  // Send the request (the button), or go on reading one this tab sent before (resumeId), to its end.
  async function follow(resumeId?: string) {
    const mine = ++turn.current
    const current = () => shown.current && turn.current === mine
    const end = await connectToCloud({
      api,
      resumeId,
      onId: rememberRequest,
      sleep: (ms) => new Promise((done) => window.setTimeout(done, ms)),
      onState: (s) => {
        if (current()) setState(s)
      },
      stopped: () => !current(),
    })
    if (end.step === 'connected') rememberConnected()
  }
  const connect = () => void follow()

  useEffect(() => {
    shown.current = true
    const id = pendingRequest()
    if (id) void follow(id)
    return () => {
      shown.current = false
    }
  }, [])

  return (
    <>
      <h1>{t('More computers')}</h1>
      <p className="pr-lead">{t("Need more computers than this PC can run? Connect to ScrutifAI's servers.")}</p>
      <section className="pr-card">
        <h2>{t('What changes')}</h2>
        <ul className="pr-steps">
          <li>{t('The extra computers run on our servers, not on this PC.')}</li>
          <li>{t('Computers on our servers need a paid plan. Computers on this PC stay free.')}</li>
          <li>{t('Your files go to our servers only for the computers that run there. Everything else stays on this PC.')}</li>
          <li>{t('Your AI tools on this PC get a new entry, {entry}, and the sign-in is saved in their settings.', { entry: CLOUD_ENTRY })}</li>
        </ul>
        {state.step !== 'connected' && (
          <button type="button" className="primary" style={{ alignSelf: 'flex-start' }} disabled={busy} data-track="Connect to servers" onClick={connect}>
            {state.step === 'failed' ? t('Try again') : t('Connect to ScrutifAI servers')}
          </button>
        )}
        {(busy || state.step === 'failed') && (
          <div role="status" aria-live="polite">
            <strong>{t(text.title)}</strong>
            <p className={state.step === 'failed' ? 'error' : 'pr-muted'}>{t(text.detail)}</p>
            {link && (
              <p className="pr-muted" style={{ overflowWrap: 'anywhere' }}>
                {t(LINK_LEAD)}{' '}
                <a href={link} target="_blank" rel="noopener noreferrer">
                  {link}
                </a>
              </p>
            )}
          </div>
        )}
      </section>
      {state.step === 'connected' && (
        <section className="pr-card" role="status" aria-live="polite">
          <h2>
            <span className="pr-dot" aria-hidden="true" />
            {t(text.title)}
          </h2>
          <p>{t(text.detail)}</p>
          <h3>{t('How to use them')}</h3>
          <ul className="pr-steps">
            <li>{t(HOW_TO_AGENT, { entry: CLOUD_ENTRY })}</li>
            <li>{t("When you start a team, choose ScrutifAI's servers.")}</li>
          </ul>
          <button type="button" style={{ alignSelf: 'flex-start' }} data-track="Connect to servers again" onClick={connect}>
            {t('Connect again')}
          </button>
        </section>
      )}
      <section className="pr-card">
        <h2>{t('Plans')}</h2>
        <div className="mc-plans">
          <div className="mc-plan">
            <h3>{t('Plans for our servers')}</h3>
            <p>{t('Pick a plan on our plan page. Nothing is paid for in this app.')}</p>
            <a href={PLANS_URL} target="_blank" rel="noopener noreferrer" className="o1-btn o1-btn-primary" data-track="See plans">
              {t('See plans')}
            </a>
          </div>
          <div className="mc-plan">
            <h3>{t('Startup')}</h3>
            <p>{t('For small companies whose people share one plan.')}</p>
            <p className="mc-price">
              {t('£180 a month')} <span className="o1-chip-beta">{t('Coming soon')}</span>
            </p>
            <p className="mc-note">{t('Price and details can change before it is on sale.')}</p>
            <a href={STARTUP_MAIL} className="o1-btn o1-btn-secondary" data-track="Startup talk to us">
              {t('Talk to us')}
            </a>
          </div>
          <div className="mc-plan">
            <h3>{t('Enterprise')}</h3>
            <p>{t('For companies. We set ScrutifAI up for your systems, with the programs your staff use.')}</p>
            <a href={ENTERPRISE_MAIL} className="o1-btn o1-btn-secondary" data-track="Enterprise talk to us">
              {t('Talk to us')}
            </a>
          </div>
        </div>
      </section>
    </>
  )
}
