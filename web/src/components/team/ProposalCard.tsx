// The Lead's proposal (v2 D14/D15): how many workers, each one's model and task, and the owner's Start workers button.
// Shown in #team and in the Lead's tab. A replaced proposal stays greyed with no button.
import { useState } from 'react'
import { t } from '../../i18n'
import { memberName, proposalButton, proposalRows, type TeamMember, type TeamProposal } from '../../team'
import { gpuChoices, gpuOverrides, type GpuStatus } from '../../teamGpu'
import GpuSwitch from './GpuSwitch'
import ProposalTitle, { SubLeadChip, proposalFrom } from './ProposalTitle'

export default function ProposalCard({
  p,
  onAccept,
  stopped,
  gpu,
  members,
}: {
  p: TeamProposal
  onAccept: (id: string, gpu?: Record<string, boolean>) => Promise<void>
  stopped: boolean
  gpu?: GpuStatus
  members?: TeamMember[] // the team now: a started worker's row shows the job it has now
}) {
  const [pressing, setPressing] = useState(false)
  const [failed, setFailed] = useState<string | null>(null) // null: no error; '' : no reason given
  const [open, setOpen] = useState<Record<string, boolean>>({})
  const rows = proposalRows(p, members)
  const button = proposalButton(p.status, pressing)
  const replaced = p.status === 'replaced'
  const [picked, setPicked] = useState<Record<string, boolean>>({})
  const choices = p.status === 'pending' ? gpuChoices(p.workers, gpu, picked) : {}

  async function start() {
    setPressing(true)
    setFailed(null)
    try {
      await onAccept(p.id, gpuOverrides(choices))
    } catch (e) {
      setFailed(e instanceof Error && e.message && !e.message.startsWith('HTTP') ? e.message : '')
      setPressing(false)
      return
    }
    // The button stays on "Starting…" until the feed says the proposal is accepted.
  }

  return (
    <section className={`team-proposal${replaced ? ' is-replaced' : ''}`} aria-label={proposalFrom(p)}>
      <header>
        <ProposalTitle p={p} />
        {replaced && <span className="team-badge">{t('Replaced')}</span>}
        {p.auto && p.status === 'accepted' && <span className="team-badge is-auto">{p.added ? t('You added these') : t('Started by your set-up')}</span>}
      </header>
      {p.note && <p className="team-proposal-note">{p.note}</p>}
      <ol>
        {rows.map((r) => (
          <li key={r.label}>
            <div className="team-proposal-row">
              <span className="team-chip is-label" title={r.job}>{memberName(r.label, r.job)}</span>
              {r.model && <span className="team-chip">{r.model}</span>}
              <SubLeadChip p={p} label={r.label} />
              {choices[r.label] && <GpuSwitch label={r.label} choice={choices[r.label]} onChange={(on) => setPicked((x) => ({ ...x, [r.label]: on }))} />}
            </div>
            <p className="team-proposal-task">{open[r.label] ? r.full : r.first}</p>
            {r.more && (
              <button type="button" className="team-more" aria-expanded={!!open[r.label]} onClick={() => setOpen((o) => ({ ...o, [r.label]: !o[r.label] }))}>
                {open[r.label] ? t('Show less') : t('Show more')}
              </button>
            )}
          </li>
        ))}
      </ol>
      {p.status === 'pending' && p.fit && !p.fit.ok && (
        <p className="team-proposal-auto">
          {t('Auto start left this one for you: it does not fit your set-up. The proposer was told what fits. You can still start it.')}
          <br />
          <small>{p.fit.why}</small>
        </p>
      )}
      {button && (
        <button type="button" className="primary team-start" disabled={button.disabled || stopped} onClick={() => void start()}>
          {t(button.text)}
        </button>
      )}
      {failed !== null && (
        <p className="team-error" role="alert">
          {t('Could not start the workers. Try again.')}
          {failed && ` ${failed}`}
        </p>
      )}
    </section>
  )
}
