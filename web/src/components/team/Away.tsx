// Stepping away (docs/superpowers/specs/2026-12-29-stepping-away-design.md): the owner presses it before leaving the
// computer. The Lead asks all its questions at once and the team never waits for an answer, until I'm back. The state
// is the server's (feed.away_at), so it holds when the page is closed, and any open page of the team shows it.
import { useState } from 'react'
import { t } from '../../i18n'
import '../../teamTree.css'

export function AwayButton({ away, onAway }: { away: boolean; onAway: (away: boolean) => Promise<void> }) {
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)

  async function press() {
    setBusy(true)
    setFailed(false)
    try {
      await onAway(!away)
    } catch {
      setFailed(true)
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      {failed && (
        <span className="team-away-failed" role="alert">
          {t('Could not tell the team. Try again.')}
        </span>
      )}
      <button
        type="button"
        className={`team-ghost team-away${away ? ' is-on' : ''}`}
        disabled={busy}
        title={away ? t('The Lead tells you what it decided without you.') : t('Press before you leave the computer. The Lead asks its questions now, and the team carries on even when you do not answer.')}
        onClick={() => void press()}
      >
        {away ? t("I'm back") : t('Stepping away')}
      </button>
    </>
  )
}

// On top of the chat while the owner is away, where the Lead's questions come in.
export function AwayNote() {
  return (
    <p className="team-away-note" role="status">
      {t('The Lead is asking its questions now. Answer what you can before you go. The team carries on either way.')}
    </p>
  )
}
