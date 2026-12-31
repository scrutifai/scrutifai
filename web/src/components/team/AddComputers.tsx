// Add computers (docs/superpowers/specs/2026-12-31-add-computers-design.md): a button in the team bar while the team
// works. The owner says how many more, and what for if they like. The Lead gives each one a task and they start with no
// second press, whatever shape the team began with.
import { useEffect, useState } from 'react'
import addon from '../../addon'
import { t } from '../../i18n'
import { ADD_NOTE_MAX, addButton, addCounts, addLimit, addPlans, type TeamAdd } from '../../teamAdd'
import '../../teamSetup.css'

export default function AddComputers({ add, onAdd }: { add: TeamAdd; onAdd: (count: number, note: string) => Promise<void> }) {
  const [open, setOpen] = useState(false)
  const [count, setCount] = useState(1)
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState<string | null>(null)
  const counts = addCounts(add)
  const limit = addLimit(add)
  const plans = addPlans(add, addon.upgrade?.to)
  const button = addButton(add)
  const picked = Math.min(count, counts.length) // fewer can join than when the panel opened

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open])

  function toggle() {
    setOpen((o) => !o)
    setFailed(null)
  }

  async function press() {
    setBusy(true)
    setFailed(null)
    try {
      await onAdd(picked, note)
      setOpen(false)
      setCount(1)
      setNote('')
    } catch (e) {
      setFailed(e instanceof Error && e.message && !e.message.startsWith('HTTP') ? e.message : '')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="team-setup">
      <button
        type="button"
        className="team-ghost team-setup-open"
        aria-expanded={open}
        title={add.asked > 0 ? t('The Lead is choosing the work for them. They start by themselves.') : undefined}
        onClick={toggle}
      >
        {t(button.key, button.vars)}
      </button>
      {open && (
        <section className="team-setup-panel" aria-label={t('Add computers')}>
          <h2>{t('Add computers')}</h2>
          {counts.length > 0 && (
            <>
              <p className="team-setup-help">{t('The Lead picks work for each one, and they start by themselves.')}</p>
              <label className="team-setup-count">
                <span>{t('How many more?')}</span>
                <select value={picked} onChange={(e) => setCount(Number(e.target.value))}>
                  {counts.map((n) => (
                    <option key={n} value={n}>
                      {n}
                    </option>
                  ))}
                </select>
              </label>
              <label className="team-setup-count">
                <span>{t('What for? (optional)')}</span>
                <textarea
                  rows={3}
                  maxLength={ADD_NOTE_MAX}
                  value={note}
                  placeholder={t('For example: one to check the prices, one for the poster')}
                  onChange={(e) => setNote(e.target.value)}
                />
              </label>
            </>
          )}
          <p className="team-setup-help">{t(limit.key, limit.vars)}</p>
          {plans && (
            <p className="team-setup-help">
              <a href={plans}>{t('See plans')}</a>
            </p>
          )}
          {failed !== null && (
            <p className="team-error" role="alert">
              {t('Could not add computers. Try again.')}
              {failed && ` ${failed}`}
            </p>
          )}
          <div className="team-setup-actions">
            <button type="button" className="team-ghost" onClick={() => setOpen(false)}>
              {t('Cancel')}
            </button>
            {counts.length > 0 && (
              <button type="button" className="primary" disabled={busy} onClick={() => void press()}>
                {t('Add')}
              </button>
            )}
          </div>
        </section>
      )}
    </div>
  )
}
