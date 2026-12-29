import { useCallback, useEffect, useRef, useState } from 'react'
import { api } from '../api'
import { t } from '../i18n'
import { progressLine } from '../localAgents.ts'
import { BUILDING_NOW, KEEP, LONG_NOTE, askPrograms, reasonLine, sizeText, watchBuild, type ProgramsStatus } from '../programs.ts'
import {
  DOWNLOAD_URL,
  ELSEWHERE,
  GET_IT,
  LIST_URL,
  NONE_YET,
  NOTICE,
  NOT_REACHED,
  NO_AUTHOR,
  OUT_OF_DATE,
  askList,
  groupsOf,
  installPack,
  needNames,
  removePack,
  rowState,
  takenOffHere,
  takenOffLine,
  warningLine,
  type CommunityList,
  type CommunityPack,
} from '../community.ts'

// `/community`, in both editions (lib/coreNav.ts CORE_NAV): programs for the computers that other people made. The
// server reads the public list and checks it (GET /community-packs). ScrutifAI has not checked any of them for
// safety, and the box on top says so on every visit.
// In the open edition on the PC that runs ScrutifAI (`onThisPc`, the rule the Programs page has) a row has an Install
// button. It opens a warning box first. After "Install anyway" the PC downloads and checks the program, then sets
// the programs up, and the row shows the PC's lines as the Programs page does (community.ts, programs.ts).
// Everywhere else the page only lists: nothing from the list is ever installed on ScrutifAI's servers.
// The list's names, summaries, licences and sources are other people's words and are shown as they came. A category
// goes through t(): the list uses the categories of ScrutifAI's own programs.

type Flag = { aborted: boolean }
type Ended = { line: string; failed: boolean }

// The warning box before an install. Cancel has the focus when it opens, so Enter never installs. Escape closes it,
// and Tab stays on its two buttons.
function Warning({ pack, onCancel, onInstall }: { pack: CommunityPack; onCancel: () => void; onInstall: () => void }) {
  const box = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        onCancel()
        return
      }
      if (e.key !== 'Tab') return
      const buttons = [...(box.current?.querySelectorAll('button') ?? [])]
      if (buttons.length === 0) return
      const at = buttons.indexOf(document.activeElement as HTMLButtonElement)
      e.preventDefault()
      buttons[(at + (e.shiftKey ? -1 : 1) + buttons.length) % buttons.length].focus()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [onCancel])
  const line = warningLine(pack, t(NO_AUTHOR))
  return (
    <div className="cm-warn" role="alertdialog" aria-modal="true" aria-labelledby="cm-warn-title" aria-describedby="cm-warn-text">
      <div className="cm-warn-box" ref={box}>
        <h2 id="cm-warn-title">{t('Install {name}?', { name: pack.name })}</h2>
        <p id="cm-warn-text">{t(line.text, line.vars)}</p>
        <div className="cm-warn-actions">
          <button type="button" autoFocus onClick={onCancel}>
            {t('Cancel')}
          </button>
          <button type="button" className="danger" data-track="Install community program" onClick={onInstall}>
            {t('Install anyway')}
          </button>
        </div>
      </div>
    </div>
  )
}

export default function Community({ onThisPc }: { onThisPc: boolean }) {
  const [list, setList] = useState<CommunityList | null>(null) // null with `loading` off: the server gave no list
  const [loading, setLoading] = useState(true)
  const [status, setStatus] = useState<ProgramsStatus | null>(null) // what this PC has. Only asked on this PC
  const [line, setLine] = useState(onThisPc ? 'Asking this PC…' : '') // the wait, or the PC's latest line while it works
  const [failed, setFailed] = useState(false) // `line` says what went wrong
  const [last, setLast] = useState<Ended | null>(null) // how the last install or removal ended
  const [at, setAt] = useState('') // the id of the program the lines are about: they show in its row
  const [working, setWorking] = useState(false)
  const [query, setQuery] = useState('')
  const [asked, setAsked] = useState<CommunityPack | null>(null) // the warning box is open for this program
  const shown = useRef<Flag>({ aborted: false })
  const have = useRef(false) // this PC has answered: asking it again shows no waiting line
  const opener = useRef<HTMLElement | null>(null) // the Install button that opened the warning box

  const loadList = useCallback(async (flag: Flag = shown.current) => {
    const l = await askList(api)
    if (flag.aborted) return
    setList(l)
    setLoading(false)
  }, [])

  // Read from this PC what it has. A set-up that is under way (this page was left and opened again, or the Programs
  // page started it) is followed, never started a second time.
  const loadPc = useCallback(async (flag: Flag = shown.current) => {
    let r = await askPrograms(api, {
      signal: flag,
      onUpdate: (u, ms) => {
        if (!have.current && (u.status === 'queued' || u.status === 'running')) setLine(progressLine(u, ms))
      },
    })
    if (flag.aborted) return
    if (r.status?.building) {
      have.current = true
      setStatus(r.status)
      setFailed(false)
      setLine(r.status.building.line || BUILDING_NOW)
      r = await watchBuild(api, {
        signal: flag,
        onStatus: (s) => {
          setStatus(s)
          setLine(s.building?.line || BUILDING_NOW)
        },
      })
      if (flag.aborted) return
    }
    if (r.status) {
      have.current = true
      setStatus(r.status)
      setLine('')
      setFailed(false)
    } else {
      setLine(r.line)
      setFailed(r.failed)
    }
  }, [])

  useEffect(() => {
    const flag: Flag = { aborted: false }
    shown.current = flag
    void loadList(flag)
    if (onThisPc) void loadPc(flag)
    return () => {
      flag.aborted = true
    }
  }, [loadList, loadPc, onThisPc])

  function listAgain() {
    setLoading(true)
    void loadList()
  }

  function pcAgain() {
    setFailed(false)
    setLine('Asking this PC…')
    void loadPc()
  }

  // One install or removal: the PC's lines show in the program's row while it works, then how it ended, and what
  // this PC has is read again.
  async function work(id: string, run: (opts: { signal: Flag; onLine: (line: string) => void }) => Promise<Ended | null>) {
    setWorking(true)
    setFailed(false)
    setLast(null)
    setAt(id)
    setLine('Asking this PC…')
    const end = await run({ signal: shown.current, onLine: setLine })
    if (!end) return // the page was left
    setLine('')
    setLast(end)
    setWorking(false)
    void loadPc()
  }

  const install = (p: CommunityPack) => work(p.id, (opts) => installPack(api, p.id, opts))
  const remove = (id: string) => work(id, (opts) => removePack(api, id, opts))

  function ask(p: CommunityPack, button: HTMLElement) {
    opener.current = button
    setAsked(p)
  }

  const cancel = useCallback(() => {
    setAsked(null)
    opener.current?.focus()
  }, [])

  function installAnyway() {
    const p = asked
    setAsked(null)
    if (p) void install(p)
  }

  const busy = working || Boolean(status?.building)
  const reason = reasonLine(status?.reason ?? '')
  const ended = last ? reasonLine(last.line) : null // the PC's fixed sentences, without a command for a terminal
  const groups = list ? groupsOf(list.packs, query) : []
  const takenOff = list ? takenOffHere(list, status) : []
  // The lines go in the row they are about. A set-up that no row here started, or whose row the search hides, has
  // them above the list.
  const inRow = takenOff.some((x) => x.id === at) || groups.some((g) => g.packs.some((p) => p.id === at))

  const said = (
    <span className="cm-said" role="status" aria-live="polite">
      {line && <small className={failed ? 'error' : undefined}>{t(line)}</small>}
      {busy && <small>{t(LONG_NOTE)}</small>}
      {!busy && last && ended && <small className={last.failed ? 'error' : undefined}>{t(ended.text, ended.vars)}</small>}
    </span>
  )

  return (
    <>
      <h1>{t('Community programs')}</h1>
      <section className="pr-card cm-notice" role="note">
        <p>{t(NOTICE)}</p>
        <a href={list?.listUrl ?? LIST_URL} target="_blank" rel="noopener noreferrer">
          {t('How to add your own program')}
        </a>
      </section>
      {!onThisPc && (
        <p className="pr-lead">
          {t(GET_IT)}{' '}
          <a href={DOWNLOAD_URL} target="_blank" rel="noopener noreferrer">
            {t('Get ScrutifAI for your PC')}
          </a>
        </p>
      )}
      <section className="pr-card">
        {loading ? (
          <p className="pr-muted" role="status">
            {t('Loading…')}
          </p>
        ) : !list || !list.available ? (
          <>
            <p className="pr-muted" role="status">
              {t(NOT_REACHED)}
            </p>
            <button type="button" style={{ alignSelf: 'flex-start' }} onClick={listAgain}>
              {t('Try again')}
            </button>
          </>
        ) : (
          <>
            {list.stale && <p className="pr-muted">{t(OUT_OF_DATE)}</p>}
            {onThisPc &&
              (status === null ? (
                <>
                  <p className={failed ? 'error' : 'pr-muted'} role="status">
                    {t(line)}
                  </p>
                  {failed && (
                    <button type="button" style={{ alignSelf: 'flex-start' }} onClick={pcAgain}>
                      {t('Try again')}
                    </button>
                  )}
                </>
              ) : !status.available ? (
                <p className="pr-note">{t(reason.text, reason.vars)}</p>
              ) : (
                <>
                  <p className="pr-muted">{t(KEEP)}</p>
                  {!inRow && said}
                  {failed && (
                    <button type="button" style={{ alignSelf: 'flex-start' }} onClick={pcAgain}>
                      {t('Try again')}
                    </button>
                  )}
                </>
              ))}
            {takenOff.map((x) => {
              const gone = takenOffLine(x)
              return (
                <div className="cm-gone" role="alert" key={x.id}>
                  <p>
                    {t(gone.text, gone.vars)}
                    {at === x.id && said}
                  </p>
                  {status?.available && (
                    <button type="button" disabled={busy} data-track="Remove community program" onClick={() => void remove(x.id)}>
                      {t('Remove')}
                    </button>
                  )}
                </div>
              )
            })}
            {list.packs.length === 0 ? (
              <p className="pr-empty">{t(NONE_YET)}</p>
            ) : (
              <>
                <input
                  type="search"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder={t('Search programs')}
                  aria-label={t('Search programs')}
                  autoComplete="off"
                />
                {groups.length === 0 && <p className="pr-empty">{t('No program matches your search.')}</p>}
                {groups.map((g) => (
                  <div className="pr-panel" key={g.category}>
                    <p className="o1-label">{t(g.category)}</p>
                    <ul className="pr-list cm-list">
                      {g.packs.map((p) => {
                        const state = rowState(p, status, onThisPc)
                        const needs = needNames(p, list.packs, status)
                        const facts = [
                          sizeText(p.sizeMb),
                          p.licence && t('Licence: {licence}', { licence: p.licence }),
                          p.source && t('Downloads from {source}', { source: p.source }),
                        ].filter(Boolean)
                        return (
                          <li key={p.id}>
                            <span className="pr-row-main">
                              <strong>{p.name}</strong>
                              <small>{t('by {author}', { author: p.author || t(NO_AUTHOR) })}</small>
                              <small>{p.summary}</small>
                              {facts.length > 0 && <small>{facts.join(' · ')}</small>}
                              {!p.tested && <small>{t('Not tested yet, it may fail')}</small>}
                              {needs.length > 0 && <small>{t('Needs {names}', { names: needs.join(', ') })}</small>}
                              <small>
                                <a href={list.reportUrl} target="_blank" rel="noopener noreferrer">
                                  {t('Report')}
                                </a>
                              </small>
                              {at === p.id && said}
                            </span>
                            <span className="cm-side">
                              {state.kind === 'elsewhere' ? (
                                <small>{t(ELSEWHERE)}</small>
                              ) : state.kind === 'install' ? (
                                <button type="button" disabled={busy} onClick={(e) => ask(p, e.currentTarget)}>
                                  {t('Install')}
                                </button>
                              ) : state.kind === 'installed' ? (
                                <>
                                  <small className={state.failed ? 'error' : undefined}>{state.failed ? t('Could not be installed last time') : t('Installed')}</small>
                                  <button type="button" disabled={busy} data-track="Remove community program" onClick={() => void remove(p.id)}>
                                    {t('Remove')}
                                  </button>
                                </>
                              ) : null}
                            </span>
                          </li>
                        )
                      })}
                    </ul>
                  </div>
                ))}
              </>
            )}
          </>
        )}
      </section>
      {asked && <Warning pack={asked} onCancel={cancel} onInstall={installAnyway} />}
    </>
  )
}
