import { useCallback, useEffect, useRef, useState } from 'react'
import { api } from '../api'
import { t } from '../i18n'
import { progressLine } from '../localAgents.ts'
import { BUILDING_NOW, KEEP, LONG_NOTE, askPrograms, reasonLine, sizeText, watchBuild, type ProgramsStatus } from '../programs.ts'
import {
  DOWNLOAD_URL,
  ELSEWHERE,
  EVERYTHING,
  GET_IT,
  LIST_URL,
  NONE_YET,
  NOTICE,
  NOT_REACHED,
  NO_AUTHOR,
  OUT_OF_DATE,
  SORTS,
  askList,
  categoriesOf,
  installPack,
  needNames,
  removePack,
  rowState,
  shownPacks,
  starsText,
  takenOffHere,
  takenOffLine,
  tileOf,
  warningLine,
  type Choice,
  type CommunityList,
  type CommunityPack,
  type Sort,
} from '../community.ts'

// `/community`, in both editions (lib/coreNav.ts CORE_NAV): programs for the computers that other people made. The
// server reads the public list and checks it (GET /community-packs). ScrutifAI has not checked any of them for
// safety, and the box on top says so on every visit.
// Each program is a box in a grid: a square with the first letter of its name (never the program's own logo), its
// name and author, the stars its own project has on GitHub when the server knows them, what it does, and small
// labels for its category, whether its install was checked, and its size.
// Above the boxes: a search, an order, "Show only" with its two boxes to tick, and one button for each category with
// its number of programs.
// In the open edition on the PC that runs ScrutifAI (`onThisPc`, the rule the Programs page has) a box has an Install
// button. It opens a warning box first. After "Install anyway" the PC downloads and checks the program, then sets
// the programs up, and the box shows the PC's lines as the Programs page does (community.ts, programs.ts).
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
  const [choice, setChoice] = useState<Choice>(EVERYTHING) // the search, the category, the filters and the order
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

  const choose = (part: Partial<Choice>) => setChoice((c) => ({ ...c, ...part }))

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
  const cats = list ? categoriesOf(list.packs) : []
  const boxes = list ? shownPacks(list.packs, choice, status) : []
  const takenOff = list ? takenOffHere(list, status) : []
  // The lines go in the box they are about. A set-up that no box here started, or whose box the search or a filter
  // hides, has them above the boxes.
  const inRow = takenOff.some((x) => x.id === at) || boxes.some((p) => p.id === at)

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
      <section className="cm-board">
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
                <div className="cm-tools">
                  <input
                    type="search"
                    value={choice.query}
                    onChange={(e) => choose({ query: e.target.value })}
                    placeholder={t('Search programs')}
                    aria-label={t('Search programs')}
                    autoComplete="off"
                  />
                  <label className="cm-sort">
                    <span>{t('Sort by')}</span>
                    <select value={choice.sort} onChange={(e) => choose({ sort: e.target.value as Sort })}>
                      {SORTS.map((s) => (
                        <option key={s.id} value={s.id}>
                          {t(s.label)}
                        </option>
                      ))}
                    </select>
                  </label>
                  <div className="cm-only" role="group" aria-label={t('Show only')}>
                    <span>{t('Show only')}</span>
                    <label className="cm-check">
                      <input type="checkbox" checked={choice.testedOnly} onChange={(e) => choose({ testedOnly: e.target.checked })} />
                      {t('Install checked by ScrutifAI')}
                    </label>
                    {status?.available && (
                      <label className="cm-check">
                        <input type="checkbox" checked={choice.installedOnly} onChange={(e) => choose({ installedOnly: e.target.checked })} />
                        {t('Installed on this PC')}
                      </label>
                    )}
                  </div>
                </div>
                <div className="cm-chips" role="group" aria-label={t('Categories')}>
                  <button type="button" aria-pressed={choice.category === ''} onClick={() => choose({ category: '' })}>
                    {t('All')} <span>{list.packs.length}</span>
                  </button>
                  {cats.map((c) => (
                    <button type="button" key={c.category} aria-pressed={choice.category === c.category} onClick={() => choose({ category: c.category })}>
                      {t(c.category)} <span>{c.count}</span>
                    </button>
                  ))}
                </div>
                <p className="pr-muted cm-count" role="status">
                  {t('{shown} of {count} programs', { shown: boxes.length, count: list.packs.length })}
                </p>
                {boxes.length === 0 && <p className="pr-empty">{t('No program matches your search.')}</p>}
                {boxes.length > 0 && (
                  <ul className="cm-grid">
                    {boxes.map((p) => {
                      const state = rowState(p, status, onThisPc)
                      const needs = needNames(p, list.packs, status)
                      const tile = tileOf(p)
                      const size = sizeText(p.sizeMb) // nothing for a size of 0
                      return (
                        <li className="cm-card" key={p.id}>
                          <div className="cm-head">
                            <span className="cm-tile" data-tone={tile.tone} aria-hidden="true">
                              {tile.letter}
                            </span>
                            <span className="cm-title">
                              <strong>{p.name}</strong>
                              <small>{t('by {author}', { author: p.author || t(NO_AUTHOR) })}</small>
                            </span>
                            {p.stars !== null && (
                              <span className="cm-stars" role="img" aria-label={t('{stars} stars on GitHub', { stars: p.stars })} title={t('{stars} stars on GitHub', { stars: p.stars })}>
                                <b aria-hidden="true">★</b>
                                {starsText(p.stars)}
                              </span>
                            )}
                          </div>
                          <p className="cm-sum">{p.summary}</p>
                          <div className="cm-tags">
                            <span>{t(p.category)}</span>
                            {p.tested ? <span className="ok">{t('Install checked by ScrutifAI')}</span> : <span className="warn">{t('Not tested yet, it may fail')}</span>}
                            {size && <span>{size}</span>}
                          </div>
                          <div className="cm-facts">
                            {p.licence && <small>{t('Licence: {licence}', { licence: p.licence })}</small>}
                            {p.source && <small>{t('Downloads from {source}', { source: p.source })}</small>}
                            {needs.length > 0 && <small>{t('Needs {names}', { names: needs.join(', ') })}</small>}
                          </div>
                          {at === p.id && said}
                          <div className="cm-foot">
                            <a href={list.reportUrl} target="_blank" rel="noopener noreferrer">
                              {t('Report')}
                            </a>
                            <span className="cm-side">
                              {state.kind === 'elsewhere' ? (
                                <small>{t(ELSEWHERE)}</small>
                              ) : state.kind === 'install' ? (
                                <button type="button" disabled={busy} className="primary" onClick={(e) => ask(p, e.currentTarget)}>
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
                          </div>
                        </li>
                      )
                    })}
                  </ul>
                )}
              </>
            )}
          </>
        )}
      </section>
      {asked && <Warning pack={asked} onCancel={cancel} onInstall={installAnyway} />}
    </>
  )
}
