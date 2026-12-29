// "Are you still there?": shown on a live team's page once no computer of the team had a call for the warning time
// (feed.idle, counted on the server). "I'm still here" starts the team's idle clock again (POST /teams/{id}/still-here).
// With no answer the server stops the whole team when `left` runs out, and its files are saved as with any stop.
import { useState } from 'react'
import { t } from '../../i18n'
import { idleText, type TeamIdle } from '../../team'

interface Props {
  idle: TeamIdle
  onStay: () => Promise<void>
  onStop: () => Promise<void>
}

export default function StillThere({ idle, onStay, onStop }: Props) {
  const [busy, setBusy] = useState(false)
  const line = idleText(idle)

  async function run(action: () => Promise<void>) {
    setBusy(true)
    try {
      await action()
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="team-idle" role="alertdialog" aria-modal="true" aria-labelledby="team-idle-title" aria-describedby="team-idle-text">
      <div className="team-idle-box">
        <h2 id="team-idle-title">{t('Are you still there?')}</h2>
        <p id="team-idle-text">{t(line.key, line.vars)}</p>
        <div className="team-idle-actions">
          <button type="button" className="team-btn" autoFocus disabled={busy} onClick={() => void run(onStay)}>
            {t("I'm still here")}
          </button>
          <button type="button" className="team-stop" disabled={busy} onClick={() => void run(onStop)}>
            {t('Stop team')}
          </button>
        </div>
      </div>
    </div>
  )
}
