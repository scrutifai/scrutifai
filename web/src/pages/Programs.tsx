import { useCallback, useEffect, useRef, useState } from 'react'
import { api } from '../api'
import GraphicsSwitch from '../components/GraphicsSwitch'
import { t } from '../i18n'
import { progressLine } from '../localAgents.ts'
import {
  BASIC_SAYS,
  BUILDING_NOW,
  COMMUNITY_HEAD,
  COMMUNITY_LEAVES,
  KEEP,
  LONG_NOTE,
  askPrograms,
  communityPrograms,
  groupsOf,
  leavesCommunity,
  ownPrograms,
  picksOf,
  reasonLine,
  recommendedNames,
  savePrograms,
  setPayload,
  sizeText,
  watchBuild,
  type Choice,
  type Program,
  type ProgramsStatus,
} from '../programs.ts'

// `/programs`, in the open edition on the PC that runs ScrutifAI (lib/coreNav.ts PC_ONLY): which programs the
// computers start with. The PC lists the programs and does the work (programs.ts): Recommended, Basic, or a list of
// the user's own, then one button. Setting the programs up downloads a lot, so the page shows the PC's latest line
// while it works. A set-up that was already under way when the page opened is followed, never started a second time.
// The PC's lines, summaries and categories are English: they go through t(), as the agents box shows the PC's lines.
// A program this PC got from the community list (pages/Community.tsx) is in "Pick my own" too, under a heading of its
// own that says ScrutifAI has not checked it. It stays ticked like any other, so a save never takes it away unseen.
// Below it, the switch for computers that use the PC's graphics card (components/GraphicsSwitch.tsx).

type Flag = { aborted: boolean }

export default function Programs() {
  const [status, setStatus] = useState<ProgramsStatus | null>(null)
  const [line, setLine] = useState('Asking this PC…') // the wait, or the PC's latest line while it works
  const [failed, setFailed] = useState(false) // `line` says what went wrong
  const [last, setLast] = useState<{ line: string; failed: boolean } | null>(null) // how the last save ended
  const [choice, setChoice] = useState<Choice>('recommended')
  const [picks, setPicks] = useState<string[]>([])
  const [query, setQuery] = useState('')
  const [saving, setSaving] = useState(false)
  const shown = useRef<Flag>({ aborted: false })
  const have = useRef(false) // a list is on the page: reading it again shows no waiting line

  // Read the programs from the PC. What the PC says is chosen is what the page shows as chosen. `keep`: a save did
  // not work, so what the person chose and ticked stays as they left it.
  const load = useCallback(async (keep = false, flag: Flag = shown.current) => {
    const take = (s: ProgramsStatus) => {
      have.current = true
      setStatus(s)
      if (keep) return
      setChoice(s.choice ?? 'recommended')
      setPicks(picksOf(s))
    }
    let r = await askPrograms(api, {
      signal: flag,
      onUpdate: (u, ms) => {
        if (!have.current && (u.status === 'queued' || u.status === 'running')) setLine(progressLine(u, ms))
      },
    })
    if (flag.aborted) return
    if (r.status?.building) {
      // A set-up is under way (the page was left and opened again, or another window started it): follow it.
      take(r.status)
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
      take(r.status)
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
    void load(false, flag)
    return () => {
      flag.aborted = true
    }
  }, [load])

  function again() {
    setFailed(false)
    setLine('Asking this PC…')
    void load()
  }

  async function save() {
    setSaving(true)
    setFailed(false)
    setLast(null)
    const end = await savePrograms(api, setPayload(choice, picks), { signal: shown.current, onLine: setLine })
    if (!end) return // the page was left
    setLine('')
    setLast(end)
    setSaving(false)
    void load(end.failed)
  }

  function tick(id: string) {
    setPicks((v) => (v.includes(id) ? v.filter((x) => x !== id) : [...v, id]))
  }

  const busy = saving || Boolean(status?.building)
  const reason = reasonLine(status?.reason ?? '')
  const ended = last ? reasonLine(last.line) : null // the same fixed sentences, without a command
  const groups = status && choice === 'custom' ? groupsOf(ownPrograms(status.programs), query) : []
  const community = status && choice === 'custom' ? groupsOf(communityPrograms(status.programs), query).flatMap((g) => g.programs) : []

  // One program of "Pick my own": its box, its name and what it is. A community program also says who made it.
  const row = (p: Program) => (
    <li key={p.id}>
      <label className="pr-pick">
        <input type="checkbox" checked={picks.includes(p.id)} disabled={busy} onChange={() => tick(p.id)} />
        <span className="pr-row-main">
          <strong>{p.name}</strong>
          {p.community && p.author && <small>{t('by {author}', { author: p.author })}</small>}
          <small>
            {t(p.summary)}
            {p.sizeMb > 0 && <> ({sizeText(p.sizeMb)})</>}
          </small>
          {p.installed ? <small>{t('Installed')}</small> : p.failed ? <small className="error">{t('Could not be installed last time')}</small> : null}
          {!p.tested && <small>{t('Not tested yet, it may fail')}</small>}
        </span>
      </label>
    </li>
  )

  return (
    <>
      <h1>{t('Programs on your computers')}</h1>
      <p className="pr-lead">{t('Choose the programs your computers start with.')}</p>
      <p className="pr-muted">
        {t('Looking for more?')} <a href="/community">{t('See the programs made by the community.')}</a>
      </p>
      <section className="pr-card">
        {status === null ? (
          <>
            <p className={failed ? 'error' : 'pr-muted'} role="status">
              {t(line)}
            </p>
            {failed && (
              <button type="button" style={{ alignSelf: 'flex-start' }} onClick={again}>
                {t('Try again')}
              </button>
            )}
          </>
        ) : !status.available ? (
          <p className="pr-note">{t(reason.text, reason.vars)}</p>
        ) : (
          <>
            <div className="pr-picks" role="radiogroup" aria-label={t('Programs on your computers')}>
              <label className="pr-pick">
                <input type="radio" name="programs" checked={choice === 'recommended'} disabled={busy} onChange={() => setChoice('recommended')} />
                <span className="pr-row-main">
                  <strong>{t('Recommended')}</strong>
                  <small>
                    {recommendedNames(status.programs).join(', ')}
                    {status.recommendedMb > 0 && <> ({t('about {size}', { size: sizeText(status.recommendedMb) })})</>}
                  </small>
                </span>
              </label>
              <label className="pr-pick">
                <input type="radio" name="programs" checked={choice === 'basic'} disabled={busy} onChange={() => setChoice('basic')} />
                <span className="pr-row-main">
                  <strong>{t('Basic')}</strong>
                  <small>{t(BASIC_SAYS)}</small>
                </span>
              </label>
              <label className="pr-pick">
                <input type="radio" name="programs" checked={choice === 'custom'} disabled={busy} onChange={() => setChoice('custom')} />
                <span className="pr-row-main">
                  <strong>{t('Pick my own')}</strong>
                </span>
              </label>
            </div>

            {choice === 'custom' && (
              <>
                <input
                  type="search"
                  value={query}
                  disabled={busy}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder={t('Search programs')}
                  aria-label={t('Search programs')}
                  autoComplete="off"
                />
                {groups.length === 0 && community.length === 0 && <p className="pr-empty">{t('No program matches your search.')}</p>}
                {groups.map((g) => (
                  <div className="pr-panel" key={g.category}>
                    <p className="o1-label">{t(g.category)}</p>
                    <ul className="pr-list">{g.programs.map(row)}</ul>
                  </div>
                ))}
                {community.length > 0 && (
                  <div className="pr-panel">
                    <p className="o1-label">{t(COMMUNITY_HEAD)}</p>
                    <ul className="pr-list">{community.map(row)}</ul>
                  </div>
                )}
              </>
            )}
            {leavesCommunity(status, choice) && <p className="pr-note">{t(COMMUNITY_LEAVES)}</p>}

            <p className="pr-muted">{t(KEEP)}</p>
            <button type="button" className="primary" style={{ alignSelf: 'flex-start' }} disabled={busy} data-track="Save programs" onClick={save}>
              {busy ? t('Setting up…') : t('Save and set up')}
            </button>
            <div role="status" aria-live="polite">
              {line && <p className={failed ? 'error' : 'pr-muted'}>{t(line)}</p>}
              {busy && <p className="pr-muted">{t(LONG_NOTE)}</p>}
              {!busy && last && ended && <p className={last.failed ? 'error' : 'pr-muted'}>{t(ended.text, ended.vars)}</p>}
            </div>
            {failed && (
              <button type="button" style={{ alignSelf: 'flex-start' }} onClick={again}>
                {t('Try again')}
              </button>
            )}
          </>
        )}
      </section>
      <GraphicsSwitch />
    </>
  )
}
