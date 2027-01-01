// The agent team page (docs/superpowers/specs/2026-12-19-agent-team-v2-design.md D17-D19). Three columns: the small
// computers on the left, the big one in the middle (the Lead by default, the only one that takes the owner's mouse and
// keys), the chat docked on the right. The chat's left edge drags to resize it (saved in the browser); Hide chat or Esc
// gives the middle its space and a slim Chat tab brings it back. Making a computer big opens its agent's chat tab. The
// chat column also has a Files view. GET /teams/{id} is polled every 2 s while the team runs, every 3 s while its
// computers save their files after the stop, then no more (feedPollMs). After the stop the page shows each computer
// saving, the team's results, each computer's screen recording (components/team/Recordings.tsx), and the working files
// under a collapsed All files (docs/superpowers/plans/ws-g-report.md). While the team is live, a computer that has
// stopped shows its recording where its live screen was, once it is the big one.
import { useCallback, useEffect, useRef, useState } from 'react'
import AddComputers from '../components/team/AddComputers'
import { AwayButton } from '../components/team/Away'
import AllFiles, { DownloadButton, FolderButton, Spinner } from '../components/team/AllFiles'
import ChatPanel from '../components/team/ChatPanel'
import FilesPanel from '../components/team/FilesPanel'
import MessageFlight from '../components/team/MessageFlight'
import Recordings, { stoppedScreen } from '../components/team/Recordings'
import EarlierRecordings from '../components/team/EarlierRecordings'
import { TeamNav } from '../components/team/TeamNav'
import Overview, { ViewSwitch } from '../components/team/Overview'
import TeamRail from '../components/team/TeamRail'
import Results from '../components/team/Results'
import ScreenCard from '../components/team/ScreenCard'
import SetupPanel from '../components/team/SetupPanel'
import StartAgain from '../components/team/StartAgain'
import StillThere from '../components/team/StillThere'
import { VoiceBar, VoiceRing, type VoiceShown } from '../components/team/VoiceMode'
import { realSource, type TeamSource } from '../components/team/source'
import { reposLine } from '../github.ts'
import { isRtl, t } from '../i18n'
import { pageEnv, pollWhileVisible } from '../poll'
import {
  CHANNEL,
  CHAT_DEFAULT,
  CHAT_MIN,
  chooseTab,
  clampChatWidth,
  dragWidth,
  feedPollMs,
  formatSize,
  keyWidth,
  layout,
  modelName,
  offlineLine,
  sameJson,
  savingLabels,
  stoppedLines,
  anySaved,
  lostLabels,
  sharedLabel,
  showBig,
  storedChatWidth,
  totalUnread,
  unread,
  type TeamFeed,
  type TeamMember,
  type TeamResults,
  type TeamViewState,
} from '../team'
import '../team.css'
import { focusView, hasOverview, isChannel, isTree } from '../teamTree'
import { setupBody, startedLine, type SetupForm } from '../teamSetup'

const WIDTH_KEY = 'scrutifai_team_chat_width'

function readWidth(): string | null {
  try {
    return localStorage.getItem(WIDTH_KEY)
  } catch {
    return null
  }
}

function saveWidth(w: number): void {
  try {
    localStorage.setItem(WIDTH_KEY, String(w))
  } catch {
    /* storage unavailable */
  }
}

// Dev only: /teams/<id>?mock=1 (or mock=lead, mock=stopped) shows a fixture team with no API. import.meta.env.DEV is
// false in a production build, so the fixture is left out of it.
const MOCK = import.meta.env.DEV ? new URLSearchParams(location.search).get('mock') : null

// One chip per computer after the stop: saving, or how many files it saved.
function SavedChip({ m }: { m: TeamMember }) {
  return (
    <li className={`team-saved-chip${m.saving ? ' is-saving' : ''}`}>
      <strong>{m.label}</strong>
      {m.saving ? (
        <span>
          <Spinner /> {t('Saving…')}
        </span>
      ) : m.lost?.state === 'none' ? (
        <span className="team-file-note is-bad">{t('Not saved')}</span>
      ) : (
        <span>{t('{n} files · {size}', { n: m.files?.count ?? 0, size: formatSize(m.files?.bytes ?? 0) })}</span>
      )}
    </li>
  )
}

export default function TeamView({ id }: { id: string }) {
  const [source, setSource] = useState<TeamSource | null>(() => (MOCK ? null : realSource(id)))
  const [feed, setFeed] = useState<TeamFeed | null>(null)
  const [results, setResults] = useState<TeamResults | null>(null)
  const [failed, setFailed] = useState(false)
  const [misses, setMisses] = useState(0) // failed reads in a row: the network dropped (ws-l)
  const [view, setView] = useState<TeamViewState>({ big: 'Lead', tab: CHANNEL, open: true, panel: 'chat' })
  const [seen, setSeen] = useState<Record<string, string | undefined>>({})
  const [overview, setOverview] = useState(false) // the Overview instead of Focus (L15), for a team with two computers or more
  const [voice, setVoice] = useState<VoiceShown | null>(null) // voice mode on: its ring and bar go on the big screen
  const [againNote, setAgainNote] = useState<string | null>(null) // after Start again: this PC's line about the agents
  const voiceNow = useRef(voice)
  useEffect(() => {
    voiceNow.current = voice
  })
  // The owner's chosen chat width, kept as chosen; a narrower window only shrinks what is shown (chatW below).
  const [pref, setPref] = useState(() => storedChatWidth(readWidth(), Infinity))
  const [win, setWin] = useState(() => window.innerWidth)
  const [resizing, setResizing] = useState(false)
  const body = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (import.meta.env.DEV && MOCK) void import('../components/team/mock').then((m) => setSource(m.mockSource(MOCK)))
  }, [])

  const load = useCallback(() => {
    source?.feed().then(
      (f) => {
        setFeed((prev) => (sameJson(prev, f) ? prev : f)) // unchanged: nothing is drawn again
        setFailed(false)
        setMisses(0)
      },
      () => {
        setFailed(true)
        setMisses((n) => n + 1) // the poll goes on, so the page comes back by itself with the network
      },
    )
  }, [source])
  const pollMs = feed ? feedPollMs(feed) : 2000
  useEffect(() => (source && pollMs !== null ? pollWhileVisible(load, pollMs, pageEnv()) : undefined), [load, source, pollMs])

  // After the stop: the results, asked for again each time a computer finishes saving.
  const stoppedAt = feed?.stopped_at ?? null
  const savingKey = feed ? savingLabels(feed).join(',') : ''
  useEffect(() => {
    if (!source || stoppedAt === null) return
    let live = true
    source.results().then(
      (r) => {
        if (live) setResults((prev) => (sameJson(prev, r) ? prev : r))
      },
      () => undefined,
    )
    return () => {
      live = false
    }
  }, [source, stoppedAt, savingKey])

  const closeFiles = useCallback(() => setView((v) => ({ ...v, panel: 'chat' })), [])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      if (voiceNow.current) return voiceNow.current.onOff() // first the voice chat, then the panel
      setView((v) => ({ ...v, open: false }))
    }
    const onResize = () => setWin(window.innerWidth)
    window.addEventListener('keydown', onKey)
    window.addEventListener('resize', onResize)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('resize', onResize)
    }
  }, [])

  useEffect(() => {
    if (!resizing) saveWidth(pref)
  }, [pref, resizing])

  const onSeen = useCallback((tab: string, lastId: string) => setSeen((s) => (s[tab] === lastId ? s : { ...s, [tab]: lastId })), [])

  if (!feed || !source) {
    return <div className="team-page team-loading">{failed ? t('Could not load the team. Retrying…') : t('Loading the team…')}</div>
  }

  const members = feed.members
  const { big: bigLabel, small } = layout(
    members.map((m) => m.label),
    view.big,
  )
  const counts = unread(feed.messages, members, seen)
  const stopped = feed.stopped_at !== null
  const repos = reposLine(feed.repos) // the team's GitHub repositories, in the top bar
  const saving = savingLabels(feed)
  const model = (m: TeamMember) => modelName(m.model, feed.models, feed.proposal)
  const bigMember = members.find((m) => m.label === bigLabel)
  const chatW = clampChatWidth(pref, win)
  const tree = isTree(members)
  const canOverview = hasOverview(members)
  const showOverview = canOverview && overview
  const show = (label: string) => {
    setView(focusView(members, label))
    setOverview(false)
  }
  // The owner's job title for a member (null: none). The page reads the team again, so every place shows it.
  async function setJob(label: string, job: string | null) {
    await source!.setJob(label, job)
    load()
  }
  // Pause recording and enter password, and Password entered (components/team/PasswordPause.tsx).
  async function password(m: TeamMember, press: 'pause' | 'back') {
    await (press === 'pause' ? source!.pausePassword(m) : source!.passwordEntered(m))
    load()
  }
  // Log in to a website: the private login window (components/team/LoginWindow.tsx).
  async function login(m: TeamMember, press: 'open' | 'done' | 'cancel', url?: string) {
    await source!.login(m, press, url)
    load()
  }
  const tiles = { big: bigLabel, model, onShow: show, Screen: source.Screen, onJob: setJob }
  const started = startedLine(feed)
  const startedText = started && t(started.key, started.vars)

  async function send(tab: string, text: string, voice?: boolean) {
    const target = isChannel(tab) ? null : (members.find((m) => m.label === tab) ?? null)
    await source!.send(target, text, isChannel(tab) && tab !== CHANNEL ? tab : undefined, voice)
    load()
  }

  async function accept(pid: string, gpu?: Record<string, boolean>) {
    await source!.accept(pid, gpu)
    load()
  }

  async function setSubagents(on: boolean) {
    await source!.setSubagents(on)
    load()
  }

  async function saveSetup(form: SetupForm): Promise<string[]> {
    const out = await source!.saveSetup(setupBody(form))
    load()
    return out.started ?? []
  }

  async function addComputers(count: number, note: string) {
    await source!.addComputers(count, note)
    load()
  }

  async function stopNow() {
    await source!.stop().catch(() => undefined)
    load()
  }

  async function stopTeam() {
    if (!window.confirm(t('Stop the whole team? Every computer stops and its files are saved.'))) return
    await stopNow()
  }

  // The answer to "Are you still there?": the team's idle clock starts again, and the next read has no `idle`.
  async function stillHere() {
    await source!.stillHere().catch(() => undefined)
    load()
  }

  // Stepping away opens the Lead's chat, where its questions come in: the owner may have only a minute.
  async function setAway(away: boolean) {
    await source!.setAway(away)
    if (away) setView((v) => ({ ...v, tab: 'Lead', open: true, panel: 'chat' }))
    load()
  }

  function resizeTo(e: React.PointerEvent<HTMLDivElement>) {
    const box = body.current?.getBoundingClientRect()
    if (!box) return
    setPref(dragWidth({ x: e.clientX, left: box.left + 8, right: box.right - 8, rtl: isRtl, win: window.innerWidth }))
  }

  const columns = view.open ? `minmax(200px, 20%) minmax(0, 1fr) ${chatW}px` : 'minmax(200px, 20%) minmax(0, 1fr) 40px'

  return (
    <div className={`team-page${resizing ? ' is-resizing' : ''}`}>
      <header className="team-bar">
        <a className="team-brand" href="/">
          Scrutif<b>AI</b>
        </a>
        <TeamNav />
        <span className="team-bar-sep" aria-hidden="true" />
        <h1 className="team-name">{feed.name}</h1>
        <span className={`team-pill${stopped ? ' is-off' : ''}`}>
          <i aria-hidden="true" />
          {stopped ? t('Stopped') : t('Live')}
        </span>
        {offlineLine(misses) && (
          <span className="team-offline" role="status">
            {t('Reconnecting…')}
          </span>
        )}
        {againNote && !stopped && (
          <span className="team-again-note" role="status">
            {t(againNote)}
          </span>
        )}
        {repos && (
          <span className="team-repos" title={t(repos.key, repos.vars)}>
            {t(repos.key, repos.vars)}
          </span>
        )}
        <span className="team-bar-fill" />
        {canOverview && !stopped && <ViewSwitch overview={overview} onChange={setOverview} />}
        {!stopped && feed.add && <AddComputers add={feed.add} onAdd={addComputers} />}
        {!stopped && <SetupPanel feed={feed} onSave={saveSetup} onSubagents={setSubagents} />}
        {!stopped && <AwayButton away={!!feed.away_at} onAway={setAway} />}
        {feed.seats && !stopped && (
          <span className="team-seats" title={startedText ?? undefined}>
            {t('{used} of {max} computers', { used: feed.seats.used, max: started?.vars?.max ?? feed.seats.max })}
          </span>
        )}
        {!stopped && (
          <button type="button" className="team-stop" onClick={() => void stopTeam()}>
            {t('Stop team')}
          </button>
        )}
      </header>

      <div className="team-body" ref={body} style={{ gridTemplateColumns: columns }}>
        {stopped ? (
          <div className="team-ended">
            <div className="team-ended-head">
              <div>
                <h2>{t('Team stopped')}</h2>
                {saving.length > 0 ? (
                  <p className="team-saving">
                    <Spinner /> {t("Saving each computer's files…")}
                  </p>
                ) : (
                  stoppedLines(members).map((line) => (
                    <p key={line.key} className="team-empty">
                      {t(line.key, line.vars)}
                    </p>
                  ))
                )}
              </div>
              {saving.length === 0 && anySaved(members) && (
                <FolderButton source={source} scope="all" label={t('Open folder')} text>
                  <DownloadButton source={source} req={{ kind: 'zip', scope: 'all' }} label={t('Download everything')} text={t('Download everything')} />
                </FolderButton>
              )}
            </div>
            {saving.length === 0 && !MOCK && (
              <StartAgain id={id} name={feed.name} onStarted={load} onNote={setAgainNote} lost={lostLabels(members).length > 0} />
            )}
            <ul className="team-saved-chips">
              {members.map((m) => (
                <SavedChip key={m.label} m={m} />
              ))}
            </ul>
            <Results results={results} source={source} />
            <Recordings source={source} members={members} />
            {!MOCK && <EarlierRecordings id={id} />}
            <AllFiles source={source} members={members} />
          </div>
        ) : showOverview ? (
          <Overview members={members} {...tiles} />
        ) : (
          <>
            {tree ? (
              <TeamRail members={members} {...tiles} />
            ) : (
            <aside className="team-rail" aria-label={t('Computers')}>
              {small.length === 0 ? (
                <p className="team-rail-empty">
                  {feed.setup?.auto_start
                    ? t('Workers appear here as they start. A proposal that fits your set-up starts by itself.')
                    : t('Workers appear here after you press Start workers.')}
                </p>
              ) : (
                small.map((label) => {
                  const m = members.find((x) => x.label === label)!
                  return <ScreenCard key={m.run_id} m={m} big={false} model={model(m)} onShow={() => setView(showBig(label))} Screen={source.Screen} onJob={(job) => setJob(label, job)} />
                })
              )}
            </aside>
            )}
            <main className="team-main">
              {bigMember && (
                <div className="team-main-fit">
                  {voice && <VoiceRing look={voice.look} />}
                  <ScreenCard
                    key={bigMember.run_id}
                    m={bigMember}
                    big
                    model={model(bigMember)}
                    onShow={() => undefined}
                    Screen={source.Screen}
                    overlay={voice && <VoiceBar v={voice} />}
                    recording={stoppedScreen(source, bigMember)}
                    onJob={(job) => setJob(bigMember.label, job)}
                    onPassword={(press) => password(bigMember, press)}
                    onLogin={feed.login_window ? (press, url) => login(bigMember, press, url) : undefined}
                  />
                </div>
              )}
            </main>
          </>
        )}

        {view.open ? (
          <section className="team-chat" aria-label={t('Chat')}>
            <div
              className="team-resize"
              role="separator"
              aria-orientation="vertical"
              aria-label={t('Resize the chat')}
              aria-valuenow={chatW}
              aria-valuemin={CHAT_MIN}
              aria-valuemax={clampChatWidth(Infinity, win)}
              tabIndex={0}
              title={t('Resize the chat')}
              onPointerDown={(e) => {
                try {
                  e.currentTarget.setPointerCapture(e.pointerId)
                } catch {
                  /* no such pointer (a synthetic event): the drag still works while over the edge */
                }
                setResizing(true)
              }}
              onPointerMove={(e) => resizing && resizeTo(e)}
              onPointerUp={() => setResizing(false)}
              onPointerCancel={() => setResizing(false)}
              onLostPointerCapture={() => setResizing(false)}
              onDoubleClick={() => setPref(CHAT_DEFAULT)}
              onKeyDown={(e) => {
                if (keyWidth(chatW, e.key, isRtl, win) === null) return
                e.preventDefault()
                setPref((w) => keyWidth(clampChatWidth(w, win), e.key, isRtl, win) ?? w)
              }}
            />
            {view.panel === 'files' ? (
              <FilesPanel source={source} sharedFrom={sharedLabel(members)} stopped={stopped} members={members} results={results} onBack={closeFiles} />
            ) : (
              <ChatPanel
                feed={feed}
                tab={view.tab}
                focus={bigLabel}
                counts={counts}
                onTab={(tab) => setView((v) => chooseTab(v, tab))}
                onFiles={() => setView((v) => ({ ...v, panel: 'files' }))}
                onHide={() => setView((v) => ({ ...v, open: false }))}
                onSend={send}
                onAccept={accept}
                onSeen={onSeen}
                onAddFiles={(target, paths) => source.addFiles(target, paths)}
                screen={!!bigMember && !showOverview}
                onVoice={setVoice}
              />
            )}
          </section>
        ) : (
          <button type="button" className="team-chat-tab" aria-label={t('Show chat')} title={t('Show chat')} onClick={() => setView((v) => ({ ...v, open: true }))}>
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d={isRtl ? 'M9 6l6 6-6 6' : 'M15 6l-6 6 6 6'} />
            </svg>
            <span>{t('Chat')}</span>
            {totalUnread(counts) > 0 && <em>{totalUnread(counts)}</em>}
          </button>
        )}
      </div>
      {!stopped && <MessageFlight messages={feed.messages} members={members} overview={showOverview} />}
      {!stopped && feed.idle && <StillThere idle={feed.idle} onStay={stillHere} onStop={stopNow} />}
    </div>
  )
}
