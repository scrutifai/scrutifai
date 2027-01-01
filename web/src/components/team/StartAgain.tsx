// The stopped team page's Start again panel (team saving, the open edition: api/routes/team_continue.py). It says
// what comes back, how much disk the stopped team holds, and why it cannot be started when it cannot. Start again
// brings the computers back, then asks this PC to start the agents. Delete team removes the team and its kept files.
import { useEffect, useState } from 'react'
import { api } from '../../api'
import { OPEN_EDITION } from '../../addon/open.ts'
import { openOnThisPc } from '../../connect.ts'
import { t } from '../../i18n'
import {
  DELETE_ROW_CONFIRM,
  DELETE_TEAM,
  DELETING,
  LOST_COME_BACK,
  PROGRAMS_NOT_KEPT,
  START_AGAIN,
  STARTING,
  STARTING_AGENTS,
  WHAT_COMES_BACK,
  deleteTeam,
  heldLine,
  leftLine,
  startAgain,
  whyLine,
  type KeptState,
  type Refusal,
} from '../../teamContinue.ts'

interface Props {
  id: string
  name: string // the team's name, for the Delete confirm
  onStarted: () => void // the computers are back: the page reads the team again and shows it live
  onNote: (text: string | null) => void // the line about the agents, shown in the top bar once the page is live
  lost?: boolean // a computer stopped suddenly and its own last files are not what is saved: Start again has them
}

export default function StartAgain({ id, name, onStarted, onNote, lost = false }: Props) {
  const [kept, setKept] = useState<KeptState | null>(null)
  const [busy, setBusy] = useState<'starting' | 'deleting' | null>(null)
  const [refused, setRefused] = useState<Refusal | null>(null)
  const [deleteError, setDeleteError] = useState<string | null>(null)

  useEffect(() => {
    if (!OPEN_EDITION) return
    let live = true
    api<KeptState>('GET', `/teams/${id}/kept`).then(
      (k) => live && setKept(k),
      () => undefined,
    )
    return () => {
      live = false
    }
  }, [id])

  if (!OPEN_EDITION || !kept) return null

  async function start() {
    setBusy('starting')
    setRefused(null)
    const out = await startAgain(api, id, {
      thisPc: openOnThisPc(OPEN_EDITION, location.origin),
      onStep: (step) => {
        if (step !== 'agents') return
        onNote(STARTING_AGENTS)
        onStarted()
      },
    })
    if (out.ok) {
      onNote(out.agents)
      onStarted()
      return
    }
    setBusy(null)
    setRefused(out.refusal)
    if (out.refusal.why === 'running') onStarted()
  }

  async function remove() {
    if (!window.confirm(t(DELETE_ROW_CONFIRM, { name }))) return
    setBusy('deleting')
    setDeleteError(null)
    const out = await deleteTeam(api, id, openOnThisPc(OPEN_EDITION, location.origin))
    if (out.ok) {
      location.href = '/'
      return
    }
    setBusy(null)
    setDeleteError(out.line)
  }

  const why = whyLine(refused ?? kept)
  const held = heldLine(kept)
  const left = leftLine(kept)
  return (
    <div className="team-again">
      <div className="team-again-text">
        {kept.can_start && lost && <p className="team-again-lost">{t(LOST_COME_BACK)}</p>}
        {kept.can_start && (
          <p>
            {t(WHAT_COMES_BACK)} {t(PROGRAMS_NOT_KEPT)}
          </p>
        )}
        {why && (
          <p className="team-again-why" role="alert">
            {t(why.key, why.vars)}
          </p>
        )}
        {held && <p className="team-empty">{t(held.key, held.vars)}</p>}
        {left && <p className="team-empty">{t(left.key, left.vars)}</p>}
        {deleteError && (
          <p className="team-again-why" role="alert">
            {t(deleteError)}
          </p>
        )}
      </div>
      <div className="team-again-actions">
        {kept.can_start || (refused !== null && kept.kept) ? (
          <button type="button" className="team-again-go" disabled={busy !== null} onClick={() => void start()}>
            {busy === 'starting' ? t(STARTING) : t(START_AGAIN)}
          </button>
        ) : null}
        <button type="button" className="team-stop" disabled={busy !== null} onClick={() => void remove()}>
          {busy === 'deleting' ? t(DELETING) : t(DELETE_TEAM)}
        </button>
      </div>
    </div>
  )
}
