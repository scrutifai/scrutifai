// The team's Set-up (docs/superpowers/specs/2026-12-21-team-autostart-design.md S4): a button in the team bar that opens
// a panel. The owner sets the shape (sub-Leads, workers per sub-Lead, the Lead's own workers), the GPU, the models and
// the auto start switch once. With auto start on, each proposal that fits starts by itself; off, the owner presses Start
// workers as before. The panel opens only from its button (Set up team). On your own PC (the feed has `limits`) it also
// has the experimental bigger team: group Leads under each sub-Lead, with workers of their own.
import { useEffect, useState } from 'react'
import { t } from '../../i18n'
import type { TeamFeed } from '../../team'
import { SUBAGENTS_HELP } from '../../teamHelpers'
import { GROUP_MAX, formError, formFrom, formText, isDeep, setupPill, type Msg, type SetupForm } from '../../teamSetup'
import '../../teamSetup.css'

const COUNTS = Array.from({ length: GROUP_MAX + 1 }, (_, i) => i)

function tm(m: Msg): string {
  return t(m.key, m.vars)
}

function Count({ label, value, onChange }: { label: string; value: number; onChange: (n: number) => void }) {
  return (
    <label className="team-setup-count">
      <span>{label}</span>
      <select value={value} onChange={(e) => onChange(Number(e.target.value))}>
        {COUNTS.map((n) => (
          <option key={n} value={n}>
            {n}
          </option>
        ))}
      </select>
    </label>
  )
}

function Switch({ on, label, onChange }: { on: boolean; label: string; onChange: (on: boolean) => void }) {
  return (
    <label className={`team-gpu-switch team-setup-switch${on ? ' is-on' : ''}`}>
      <input type="checkbox" role="switch" checked={on} aria-label={label} onChange={(e) => onChange(e.target.checked)} />
      <i aria-hidden="true" />
      {label}
    </label>
  )
}

// The Subagents switch (docs/superpowers/specs/2026-12-30-subagents-design.md): it is the team's own, not part of the
// shape, so it saves at once and not with the panel's Save. It shows the press at once and goes back when it fails.
function SubagentsSwitch({ on, onChange }: { on: boolean; onChange: (on: boolean) => Promise<void> }) {
  // What the owner pressed and what the feed said then. It counts until the feed says something new.
  const [pressed, setPressed] = useState<{ to: boolean; was: boolean } | null>(null)
  const [failed, setFailed] = useState(false)
  const shown = pressed && pressed.was === on ? pressed.to : on

  async function press(next: boolean) {
    setPressed({ to: next, was: on })
    setFailed(false)
    try {
      await onChange(next)
    } catch {
      setPressed(null)
      setFailed(true)
    }
  }

  return (
    <>
      <Switch on={shown} label={t('Subagents')} onChange={(next) => void press(next)} />
      <p className="team-setup-help">{t(SUBAGENTS_HELP)}</p>
      {failed && (
        <p className="team-error" role="alert">
          {t('Could not save. Try again.')}
        </p>
      )}
    </>
  )
}

export default function SetupPanel({
  feed,
  onSave,
  onSubagents,
}: {
  feed: TeamFeed
  onSave: (f: SetupForm) => Promise<string[]>
  onSubagents: (on: boolean) => Promise<void>
}) {
  const [open, setOpen] = useState(false) // opened by its button only (review M8)
  const [form, setForm] = useState<SetupForm>(() => formFrom(feed))
  const [saving, setSaving] = useState(false)
  const [failed, setFailed] = useState<string | null>(null)
  const [done, setDone] = useState<string | null>(null)
  const models = feed.models ?? []
  const error = formError(form, feed.seats?.max, feed.limits)
  const set = (patch: Partial<SetupForm>) => setForm((f) => ({ ...f, ...patch }))

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open])

  function toggle() {
    if (!open) setForm(formFrom(feed)) // the saved set-up, not an unsaved edit from before
    setOpen((o) => !o)
    setFailed(null)
    setDone(null)
  }

  async function save() {
    setSaving(true)
    setFailed(null)
    setDone(null)
    try {
      const started = await onSave(form)
      setDone(started.length ? t('Saved. Started: {names}.', { names: started.join(', ') }) : t('Saved.'))
      setOpen(false)
    } catch (e) {
      setFailed(e instanceof Error && e.message && !e.message.startsWith('HTTP') ? e.message : t('Could not save the set-up. Try again.'))
    } finally {
      setSaving(false)
    }
  }

  const pickModel = (id: string, on: boolean) => {
    const now = form.models ?? []
    set({ models: on ? [...now.filter((m) => m !== id), id] : now.filter((m) => m !== id) })
  }

  return (
    <div className="team-setup">
      <button type="button" className={`team-ghost team-setup-open${feed.setup?.auto_start ? ' is-auto' : ''}`} aria-expanded={open} onClick={toggle}>
        {t(setupPill(feed))}
      </button>
      {done && !open && (
        <span className="team-setup-done" role="status">
          {done}
        </span>
      )}
      {open && (
        <section className="team-setup-panel" aria-label={t('Team set-up')}>
          <h2>{t('Team set-up')}</h2>
          <p className="team-setup-help">{t('Set the team once. With auto start on, each proposal that fits starts by itself.')}</p>
          <div className="team-setup-grid">
            <Count
              label={t('Sub-Leads')}
              value={form.sub_leads}
              onChange={(n) => set(n ? { sub_leads: n } : { sub_leads: 0, workers_each: 0, group_leads: 0, group_workers: 0 })}
            />
            <Count label={t('Workers per sub-Lead')} value={form.workers_each} onChange={(n) => set({ workers_each: n })} />
            <Count label={t("Lead's own workers")} value={form.lead_workers} onChange={(n) => set({ lead_workers: n })} />
          </div>
          {feed.limits && (
            <>
              <Switch
                on={isDeep(form)}
                label={t('Bigger team (experimental)')}
                onChange={(on) => set(on ? { sub_leads: Math.max(1, form.sub_leads), group_leads: 1, group_workers: 1 } : { group_leads: 0, group_workers: 0 })}
              />
              {isDeep(form) && (
                <>
                  <div className="team-setup-grid">
                    <Count label={t('Group Leads per sub-Lead')} value={form.group_leads ?? 0} onChange={(n) => set(n ? { group_leads: n } : { group_leads: 0, group_workers: 0 })} />
                    <Count label={t('Workers per group Lead')} value={form.group_workers ?? 0} onChange={(n) => set({ group_workers: n })} />
                  </div>
                  <p className="team-setup-help">
                    {t('Every member is an AI agent that uses your own AI subscription. A team of this size is not tested yet.')}
                  </p>
                </>
              )}
            </>
          )}
          <Switch on={form.gpu} label={t('One worker gets a GPU')} onChange={(on) => set({ gpu: on })} />
          <fieldset className="team-setup-models">
            <legend>{t('Models')}</legend>
            <label>
              <input type="checkbox" checked={form.models === null} onChange={(e) => set({ models: e.target.checked ? null : [] })} />
              {t('Any connected model')}
            </label>
            {form.models !== null &&
              models.map((m) => (
                <label key={m.id}>
                  <input type="checkbox" checked={form.models!.includes(m.id)} onChange={(e) => pickModel(m.id, e.target.checked)} />
                  {m.name}
                </label>
              ))}
          </fieldset>
          <Switch on={form.auto_start} label={t('Auto start')} onChange={(on) => set({ auto_start: on })} />
          <p className="team-setup-help">
            {form.auto_start ? t('Proposals that fit start by themselves.') : t('You press Start workers for each proposal.')}
          </p>
          <SubagentsSwitch on={!!feed.subagents} onChange={onSubagents} />
          <p className="team-setup-size">{formText(form, t)}</p>
          {error && (
            <p className="team-error" role="alert">
              {tm(error)}
            </p>
          )}
          {failed && (
            <p className="team-error" role="alert">
              {failed}
            </p>
          )}
          <div className="team-setup-actions">
            <button type="button" className="team-ghost" onClick={() => setOpen(false)}>
              {t('Cancel')}
            </button>
            <button type="button" className="primary" disabled={saving || !!error} onClick={() => void save()}>
              {saving ? t('Saving…') : t('Save')}
            </button>
          </div>
        </section>
      )}
    </div>
  )
}
