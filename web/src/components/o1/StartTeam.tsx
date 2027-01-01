import { useEffect, useRef, useState, type DragEvent } from 'react'
import { api, removeFile, upload } from '../../api'
import { OPEN_EDITION } from '../../addon/open.ts'
import { t } from '../../i18n'
import { go } from '../../router'
import { wasConnected } from '../../cloudConnect.ts'
import {
  OPEN_TEAM, REPOS_AS, REPOS_HELP, REPOS_HINT, REPOS_LABEL, REPOS_MAX, REPOS_NEED_TOKEN, REPOS_NOT_SET, readRepos, stateOf,
} from '../../github.ts'
import {
  BIG_TEAM,
  MAX_WORKERS,
  agentChoices,
  agentsOf,
  askPc,
  bigTeamError,
  bigTeamLine,
  limitsOf,
  memberLabels,
  placeChoices,
  placeOf,
  progressLine,
  teamIdOf,
  teamIntro,
  teamPayload,
  type AgentChoice,
  type BigTeam,
  type Place,
} from '../../localAgents.ts'
import { NAMES_TOO_LONG, addPicked, newFolder, notAddedLine, removePicked, sendPicked, sentPaths, tooLong, type Picked } from '../../startFiles.ts'
import { droppedFiles, type DropEntry } from '../../teamFiles.ts'
import { SUBAGENTS_HELP } from '../../teamHelpers.ts'
import type { TeamLimits } from '../../teamSetup.ts'
import { hasFiles, useNoFileOpen } from '../FileDrop'
import { StartFiles } from './StartFiles'

// Home's Start a team box in the open edition: the task, how many workers, and the agent each member uses. The host
// helper on this PC makes the team and starts every member's agent (cli/src/agents/team.ts), then the team page opens.
// The computers run on this PC, or on ScrutifAI's servers once the More computers page has connected this PC to them.
//
// Experimental, for a team on this PC only: a bigger team with a third level of Leads (sub-Leads, their group Leads,
// and workers under each). The user sets the shape, the box says how many computers it needs and how many this PC
// runs at once, and a team bigger than that cannot be started. The Lead then builds the team up to that shape.
//
// GitHub repositories, for a team on this PC only (github.ts): the names are checked here, and set on the team as
// soon as this PC has made it (PUT /teams/{id}/repos). The helper's own request has no field for them.
//
// Files for the team, for a team on this PC only (startFiles.ts, StartFiles.tsx): chosen with Add files or Add folder,
// or dropped anywhere on the box, then listed with their size. Start team first sends them to the owner's Files, as
// a file dropped into a team's chat is sent, and the request names them: the Lead's computer starts with them in
// /home/agent/files and its first prompt says so. A file that could not be sent says why and the start waits for the
// next press, which starts the team without it.

const COUNTS = [0, 1, 2, 3]

function Count({ label, value, from = 0, onChange }: { label: string; value: number; from?: number; onChange: (n: number) => void }) {
  return (
    <label>
      {label}
      <select value={value} onChange={(e) => onChange(Number(e.target.value))}>
        {COUNTS.filter((n) => n >= from).map((n) => (
          <option key={n} value={n}>
            {n}
          </option>
        ))}
      </select>
    </label>
  )
}

const PLACE_NAME: Record<Place, string> = { local: 'This PC', cloud: 'ScrutifAI\'s servers' }

/** `onAgents`: told how many choices of agent are ready once this PC has answered (0 when it did not), and whether
 *  it answered at all: Home asks this PC nothing more when it did not. */
export function StartTeam({ onAgents }: { onAgents?: (ready: number, answered: boolean) => void }) {
  const [choices, setChoices] = useState<AgentChoice[] | null>(null)
  const [task, setTask] = useState('')
  const [workers, setWorkers] = useState(0)
  const [picks, setPicks] = useState<string[]>([])
  const [place, setPlace] = useState<Place>('local')
  const [limits, setLimits] = useState<TeamLimits | null>(null)
  const [big, setBig] = useState(false) // the experimental bigger team: off until the user turns it on
  const [shape, setShape] = useState<BigTeam>(BIG_TEAM)
  const [subagents, setSubagents] = useState(false) // each Claude Code agent may start up to 2 subagents: off at first
  const [busy, setBusy] = useState(false)
  const [line, setLine] = useState('')
  const [failed, setFailed] = useState(false)
  const [repoText, setRepoText] = useState('')
  const [login, setLogin] = useState<string | null | undefined>(undefined) // whose GitHub token is saved; null: none
  const [made, setMade] = useState<string | null>(null) // a team that started without its repositories
  const [picked, setPicked] = useState<Picked[]>([]) // the files added before the start
  const [left, setLeft] = useState(0) // files over the most a team starts with, from the last choice
  const [over, setOver] = useState(false) // files are being dragged over the box
  const folder = useRef('') // this box's folder under teams/ in the owner's Files, made with its first file
  const gone = useRef({ aborted: false })
  useNoFileOpen()

  useEffect(() => {
    const flag = gone.current
    flag.aborted = false
    const known = (list: AgentChoice[], answered = false) => {
      setChoices(list)
      onAgents?.(list.length, answered)
    }
    askPc(api, 'agent_status', {}, { signal: flag })
      .then((r) => {
        if (r.status === 'done') known(agentChoices(agentsOf(r.result)), true)
        else if (r.status === 'failed') {
          known([])
          setLine(t(progressLine(r, 0)))
          setFailed(true)
        }
      })
      .catch(() => known([]))
    // How big a team may be on this PC. A server that does not say (an older one) gets no bigger team.
    api<unknown>('GET', '/local/team-limits')
      .then((r) => {
        if (!flag.aborted) setLimits(limitsOf(r))
      })
      .catch(() => undefined)
    // Whether a GitHub token is saved. A server that does not have the route (an older one, ScrutifAI's own servers)
    // gets no field.
    if (OPEN_EDITION) {
      api<unknown>('GET', '/account/github')
        .then((r) => {
          if (!flag.aborted) setLogin(stateOf(r).login)
        })
        .catch(() => undefined)
    }
    return () => {
      flag.aborted = true
    }
  }, [onAgents])

  const here = placeOf(place, wasConnected()) === 'local'
  const deep = big && here && !!limits
  // A bigger team starts with its Lead alone: the Lead proposes the rest, up to the shape.
  const labels = memberLabels(deep ? 0 : workers)
  const tooBig = deep && limits ? bigTeamError(shape, limits) : null
  const reshape = (patch: Partial<BigTeam>) => setShape((s) => ({ ...s, ...patch }))
  const withRepos = OPEN_EDITION && here && login !== undefined
  const typed = withRepos ? readRepos(repoText) : { repos: [], error: null }
  // The files go to this PC's own server, so only a team on this PC starts with them.
  const withFiles = here && !!choices?.length

  function addFiles(items: { file: File; rel?: string }[]) {
    if (!withFiles || busy || items.length === 0) return
    folder.current ||= newFolder()
    const out = addPicked(picked, items, folder.current)
    setPicked(out.list)
    setLeft(out.left)
  }

  function removeOne(path: string) {
    const p = picked.find((x) => x.path === path)
    setPicked(removePicked(picked, path))
    setLeft(0)
    // One that an earlier press already sent is taken out of Files again. The start request names only what is listed.
    if (p?.state === 'sent') void removeFile(path).catch(() => undefined)
  }

  async function onDrop(e: DragEvent) {
    e.preventDefault()
    setOver(false)
    if (!withFiles || busy) return
    const entries = Array.from(e.dataTransfer.items ?? [])
      .map((i) => (i.kind === 'file' ? (i.webkitGetAsEntry?.() as DropEntry | null) : null))
      .filter((x): x is DropEntry => !!x)
    const files = Array.from(e.dataTransfer.files) // read now: the drop's lists empty once this handler awaits
    let items: { file: File; rel?: string }[]
    try {
      items = entries.length ? await droppedFiles(entries) : files.map((file) => ({ file }))
    } catch {
      items = files.map((file) => ({ file }))
    }
    addFiles(items)
  }

  async function start() {
    const mine = withFiles ? picked : []
    const request = (files: string[]) =>
      teamPayload(task, labels.map((_, i) => picks[i] ?? ''), choices ?? [], placeOf(place, wasConnected()), deep ? shape : undefined, subagents, files)
    const planned = request(mine.filter((p) => p.state !== 'failed').map((p) => p.path))
    if (!planned) return
    setMade(null)
    if (planned.files && tooLong(planned)) {
      // Said before anything is sent: the server would refuse the request for its length.
      setLine(t(NAMES_TOO_LONG))
      setFailed(true)
      return
    }
    setBusy(true)
    setFailed(false)
    try {
      const sent = await sendPicked(mine, upload, (name) => setLine(t('Uploading {name}…', { name })))
      if (gone.current.aborted) return
      if (mine.length) setPicked(sent)
      const not = notAddedLine(mine, sent)
      if (not) {
        setLine(t(not.key, { ...not.vars, ...(not.why ? { why: t(not.why) } : {}) }))
        setFailed(true)
        return
      }
      const payload = request(sentPaths(sent))
      if (!payload) return
      setLine(t('Asking this PC…'))
      const r = await askPc(api, 'start_team', { ...payload }, { onUpdate: (u, ms) => setLine(t(progressLine(u, ms))), signal: gone.current })
      const id = r.status === 'done' ? teamIdOf(r.result) : null
      setLine(t(progressLine(r, 0)))
      setFailed(!id)
      if (id && typed.repos.length) {
        try {
          await api('PUT', `/teams/${id}/repos`, { repos: typed.repos })
        } catch {
          // The team runs. Its page is one press away, and the line says what is missing.
          setMade(id)
          setLine(t(REPOS_NOT_SET))
          setFailed(true)
          return
        }
      }
      if (id) go(`/teams/${id}`)
    } catch (e) {
      setLine((e as Error).message || t('That did not work. Try again.'))
      setFailed(true)
    } finally {
      setBusy(false)
    }
  }

  return (
    <section
      className="o1-box"
      id="start-team"
      onDragOver={(e) => {
        if (!hasFiles(e) || !withFiles || busy) return
        e.preventDefault()
        setOver(true)
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver(false)
      }}
      onDrop={(e) => void onDrop(e)}
    >
      <h2 className="o1-box-title">{t('Start a team')}</h2>
      <p className="o1-small">{t(teamIntro(placeOf(place, wasConnected())))}</p>
      {choices === null ? (
        <p className="o1-caption">{t('Loading...')}</p>
      ) : choices.length === 0 ? (
        <p className="o1-small">
          {t('No agent is ready yet.')} <a href="/connect#agents">{t('Connect one first')}</a>
        </p>
      ) : (
        <div className="o1-fields">
          <label>
            {t('What should the team do?')}
            <textarea rows={3} value={task} onChange={(e) => setTask(e.target.value)} maxLength={8000} />
          </label>
          {withFiles && <StartFiles picked={picked} left={left} over={over} disabled={busy} onAdd={addFiles} onRemove={removeOne} />}
          {!deep && (
            <label>
              {t('Workers')}
              <select value={workers} onChange={(e) => setWorkers(Number(e.target.value))}>
                {Array.from({ length: MAX_WORKERS + 1 }, (_, n) => (
                  <option key={n} value={n}>
                    {n === 0 ? t('None to start with. The Lead asks for them.') : n}
                  </option>
                ))}
              </select>
            </label>
          )}
          {labels.map((label, i) => (
            <label key={label}>
              {label === 'Lead' ? t('The Lead uses') : t('{label} uses', { label })}
              <select value={picks[i] ?? choices[0].value} onChange={(e) => setPicks(labels.map((_, j) => (j === i ? e.target.value : (picks[j] ?? choices[0].value))))}>
                {choices.map((c) => (
                  <option key={c.value} value={c.value}>
                    {c.label}
                  </option>
                ))}
              </select>
            </label>
          ))}
          <label>
            {t('Where the computers run')}
            <select value={placeOf(place, wasConnected())} onChange={(e) => setPlace(e.target.value === 'cloud' ? 'cloud' : 'local')}>
              {placeChoices(wasConnected()).map((p) => (
                <option key={p} value={p}>
                  {t(PLACE_NAME[p])}
                </option>
              ))}
            </select>
          </label>
          {withRepos && (
            <label>
              {t(REPOS_LABEL)}
              <textarea rows={2} value={repoText} onChange={(e) => setRepoText(e.target.value)} placeholder={t(REPOS_HINT)} spellCheck={false} maxLength={1000} />
              <span className={typed.error ? 'error' : 'o1-caption'} role={typed.error ? 'alert' : undefined}>
                {typed.error
                  ? t(typed.error.key, typed.error.vars)
                  : `${t(REPOS_HELP, { n: REPOS_MAX })} ${login ? t(REPOS_AS, { login }) : t(REPOS_NEED_TOKEN)}`}
              </span>
            </label>
          )}
          {limits && here && (
            <label className="o1-check">
              <input type="checkbox" checked={big} onChange={(e) => setBig(e.target.checked)} />
              {t('Bigger team (experimental)')}
            </label>
          )}
          {deep && limits && (
            <div className="o1-shape" role="group" aria-label={t('Bigger team (experimental)')}>
              <p className="o1-caption">{t('Every member is an AI agent that uses your own AI subscription. A team of this size is not tested yet.')}</p>
              <div className="o1-shape-counts">
                <Count label={t('Sub-Leads')} value={shape.sub_leads} from={1} onChange={(n) => reshape({ sub_leads: n })} />
                <Count label={t('Workers per sub-Lead')} value={shape.workers_each} onChange={(n) => reshape({ workers_each: n })} />
                <Count label={t('Group Leads per sub-Lead')} value={shape.group_leads} from={1} onChange={(n) => reshape({ group_leads: n })} />
                <Count label={t('Workers per group Lead')} value={shape.group_workers} onChange={(n) => reshape({ group_workers: n })} />
                <Count label={t('Lead\'s own workers')} value={shape.lead_workers} onChange={(n) => reshape({ lead_workers: n })} />
              </div>
              <p className="o1-caption">{t('The Lead starts alone and builds the team up to this shape by itself.')}</p>
              <p className={tooBig ? 'error' : 'o1-caption'} role="status">
                {t(bigTeamLine(shape, limits).key, bigTeamLine(shape, limits).vars)}
                {tooBig && ` ${t(tooBig.key, tooBig.vars)}`}
              </p>
            </div>
          )}
          <label className="o1-check">
            <input type="checkbox" checked={subagents} onChange={(e) => setSubagents(e.target.checked)} />
            {t('Subagents')}
          </label>
          <p className="o1-caption">{t(SUBAGENTS_HELP)}</p>
          <button type="button" className="o1-btn o1-btn-primary" disabled={busy || !task.trim() || !!tooBig || !!typed.error} onClick={start}>
            {busy ? t('Starting…') : t('Start team')}
          </button>
        </div>
      )}
      {line && (
        <p className={failed ? 'error' : 'o1-caption'} role="status">
          {line}
          {made && (
            <>
              {' '}
              <a href={`/teams/${made}`}>{t(OPEN_TEAM)}</a>
            </>
          )}
        </p>
      )}
    </section>
  )
}
