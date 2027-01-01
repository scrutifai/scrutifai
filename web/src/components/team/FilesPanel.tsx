// The Files view of the chat column (v2 D19): the team's results first, then the working files under a collapsed "All
// files". While the team runs: Save files now, the shared folder as a tree and the files agents sent each other,
// refreshed every 10 s while open (any file downloads: one over 25 MB is copied on the way), and once a copy is saved
// each computer's copy (zips). After the
// stop: the saved files of each computer, asked for only when opened, and zips.
import { memo, useCallback, useEffect, useMemo, useState } from 'react'
import { t } from '../../i18n'
import { pageEnv, pollWhileVisible } from '../../poll'
import { filesTree, hiddenFile, newestFirst, sameJson, type TeamFiles, type TeamMember, type TeamResults } from '../../team'
import { canSaveNow, copiedFiles, copySummary } from '../../teamFiles'
import AllFiles, { DownloadButton, FolderButton, Icon, Spinner, Tree } from './AllFiles'
import Results from './Results'
import type { TeamSource } from './source'

const REFRESH_MS = 10_000

function when(iso: string | null): string {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  const today = new Date().toDateString() === d.toDateString()
  return today ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : d.toLocaleDateString([], { day: 'numeric', month: 'short' })
}

// While the team runs: the shared folder (read live from a computer) and the files sent between agents.
function LiveFiles({ source, sharedFrom }: { source: TeamSource; sharedFrom: string }) {
  const [files, setFiles] = useState<TeamFiles | null>(null)
  const [failed, setFailed] = useState(false)
  const [open, setOpen] = useState(false)
  const [showHidden, setShowHidden] = useState(false)

  const load = useCallback(() => {
    source.files().then(
      (f) => {
        setFiles((prev) => (sameJson(prev, f) ? prev : f))
        setFailed(false)
      },
      () => setFailed(true),
    )
  }, [source])
  useEffect(() => (open ? pollWhileVisible(load, REFRESH_MS, pageEnv()) : undefined), [load, open])

  const tree = useMemo(() => (files ? filesTree(files.shared.filter((e) => showHidden || !hiddenFile(e.path))) : []), [files, showHidden])
  const sent = useMemo(() => (files ? newestFirst(files.sent).filter((s) => s.files.length > 0) : []), [files])

  return (
    <section className="team-all">
      <button type="button" className="team-all-head" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className={`team-caret${open ? ' is-open' : ''}`} aria-hidden="true" />
        <strong>{t('All files')}</strong>
      </button>
      {open &&
        (!files ? (
          <p className="team-empty">{failed ? t('Could not load the files.') : t('Loading files…')}</p>
        ) : (
          <>
            {failed && <p className="team-file-note is-bad">{t('Could not load the files.')}</p>}
            <label className="team-hidden-toggle">
              <input type="checkbox" checked={showHidden} onChange={(e) => setShowHidden(e.target.checked)} />
              {t('Show hidden files')}
            </label>
            <h3>{t('Shared folder')}</h3>
            <p className="team-path">/home/agent/team</p>
            {tree.length === 0 ? (
              <p className="team-empty">{t('Nothing shared yet.')}</p>
            ) : (
              <Tree nodes={tree} fileReq={(n) => ({ source, req: { kind: 'file', label: sharedFrom, path: n.path } })} />
            )}
            <h3>{t('Sent between agents')}</h3>
            {sent.length === 0 ? (
              <p className="team-empty">{t('No files sent between agents yet.')}</p>
            ) : (
              <ul className="team-sent">
                {sent.map((s) => (
                  <li key={s.id}>
                    <div className="team-sent-head">
                      <strong>
                        {s.from} → {s.to}
                      </strong>
                      <small>{when(s.ts)}</small>
                    </div>
                    <ul>
                      {s.files.map((f) => (
                        <li key={`${f.label}:${f.path}`} className="team-node">
                          {Icon.file}
                          <span className="team-node-name" title={f.path}>
                            {f.name}
                          </span>
                          <DownloadButton source={source} req={{ kind: 'file', label: f.label, path: f.path }} label={t('Download {name}', { name: f.name })} />
                        </li>
                      ))}
                    </ul>
                  </li>
                ))}
              </ul>
            )}
          </>
        ))}
    </section>
  )
}

// Save files now: a copy of every running computer's files, so zips and whole big files download while the team works.
function SaveNow({ source, members }: { source: TeamSource; members: TeamMember[] }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const sum = copySummary(members)
  const files = copiedFiles(members)

  async function go() {
    setBusy(true)
    setError('')
    try {
      const r = await source.saveNow()
      const bad = Object.entries(r.failed)
      if (bad.length) setError(bad.map(([label, why]) => `${label}: ${why}`).join('; '))
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const why = error || (sum.state === 'failed' ? (sum.error ?? '') : '')
  return (
    <section className="team-save-now">
      <div className="team-results-head">
        <button type="button" className="team-btn" disabled={busy || !canSaveNow(members, false)} onClick={() => void go()}>
          {t('Save files now')}
        </button>
        {sum.state === 'saved' && files > 0 && (
          <FolderButton source={source} scope="all" label={t('Open folder')} text>
            <DownloadButton source={source} req={{ kind: 'zip', scope: 'all' }} label={t('Download everything')} text={t('Download everything')} />
          </FolderButton>
        )}
      </div>
      {busy || sum.state === 'saving' ? (
        <p>
          <Spinner /> {t('Saving the files…')}
        </p>
      ) : sum.state === 'saved' ? (
        <p>{t('Saved at {time}. Zips and big files download from this copy.', { time: when(sum.ts) })}</p>
      ) : (
        !why && <p>{t("Copy every computer's files now, to download them whole while the team works.")}</p>
      )}
      {why && <p className="is-bad">{t('Could not save: {why}', { why })}</p>}
    </section>
  )
}

function FilesPanel({
  source,
  sharedFrom,
  stopped,
  members,
  results,
  onBack,
}: {
  source: TeamSource
  sharedFrom: string
  stopped: boolean
  members: TeamMember[]
  results: TeamResults | null // after the stop the page holds them; while live the panel asks every 10 s
  onBack: () => void
}) {
  const [live, setLive] = useState<TeamResults | null>(null)
  const loadResults = useCallback(() => {
    source.results().then(
      (r) => setLive((prev) => (sameJson(prev, r) ? prev : r)),
      () => undefined,
    )
  }, [source])
  useEffect(() => (stopped ? undefined : pollWhileVisible(loadResults, REFRESH_MS, pageEnv())), [loadResults, stopped])
  // A copy just saved: ask again at once, so "Download all results" shows without waiting for the next refresh.
  const copiedAt = copySummary(members).ts
  useEffect(() => {
    if (!stopped && copiedAt) loadResults()
  }, [copiedAt, stopped, loadResults])

  return (
    <div className="team-files-view">
      <div className="team-chat-head">
        <button type="button" className="team-ghost" onClick={onBack}>
          <span aria-hidden="true">←</span> {t('Back to chat')}
        </button>
        <strong>{t('Files')}</strong>
      </div>
      <div className="team-files-body">
        {stopped && <p className="team-saved">{t('The team has stopped. These are the saved files.')}</p>}
        <Results results={stopped ? results : live} source={source} compact />
        {!stopped && <SaveNow source={source} members={members} />}
        {stopped ? <AllFiles source={source} members={members} /> : <LiveFiles source={source} sharedFrom={sharedFrom} />}
        {!stopped && copiedFiles(members) > 0 && <AllFiles source={source} members={members} title={t('Saved copy')} />}
      </div>
    </div>
  )
}

export default memo(FilesPanel)
