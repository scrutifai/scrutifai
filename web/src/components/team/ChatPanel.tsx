// The chat column (v2 D17): tabs #team, Lead, W1…; #team has the pins on top. A member's tab is the owner's chat with
// it plus its private messages. System lines are grey and centred. The Lead's proposal shows as a card.
// Add files / Add folder under the composer, or a drop anywhere on the chat, put the owner's files into the open tab's
// computer (the main Lead on a channel tab): each goes to Files under teams/<id>/ first, keeping a folder's structure,
// then into the computer, with a one-line status (docs/superpowers/plans/ws-j-report.md).
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type DragEvent } from 'react'
import { hasFiles, uploadFiles, useNoFileOpen } from '../FileDrop'
import { isRtl, t } from '../../i18n'
import { CHANNEL, OWNER, arrow, canMessage, firstLine, forOwner, isActive, isSystem, memberName, nameOf, shouldStick, tabs, timeline, type TeamFeed, type TeamMember, type TeamPin } from '../../team'
import { addedLine, droppedFiles, shownPath, teamUploadPath, uploadTarget, type DropEntry } from '../../teamFiles'
import { AwayNote } from './Away'
import { channelMembers, isChannel, isTree, pinsFor, treeTimeline } from '../../teamTree'
import TreeTabs from './TreeTabs'
import { useVoice } from '../../useVoice'
import { useVoiceChat } from '../../useVoiceChat'
import { VoiceAiNote, VoiceBar, VoiceButton, VoiceEndedNote, VoiceProblem, VoiceSendWhen, type VoiceShown } from './VoiceMode'
import { joinSpoken } from '../../voice'
import ProposalCard from './ProposalCard'
import { Dots } from './ScreenCard'

const LIVE = ['running', 'user_control']

// The pins take their own strip between the tabs and the messages (never over them), folded or open as last chosen.
const PINS_KEY = 'scrutifai_team_pins_open'

function Pins({ pins }: { pins: TeamPin[] }) {
  const [shown, setShownState] = useState(() => {
    try {
      return localStorage.getItem(PINS_KEY) !== '0'
    } catch {
      return true
    }
  })
  const setShown = (v: boolean) => {
    setShownState(v)
    try {
      localStorage.setItem(PINS_KEY, v ? '1' : '0')
    } catch {
      /* private mode: not kept */
    }
  }
  const [open, setOpen] = useState<Record<number, boolean>>({})
  return (
    <div className="team-pins">
      <button type="button" className="team-pins-head" aria-expanded={shown} onClick={() => setShown(!shown)}>
        <span className={`team-caret${shown ? ' is-open' : ''}`} aria-hidden="true" />
        {t('Pinned')} <span className="team-count">{pins.length}</span>
      </button>
      {shown && (
        <ul>
          {pins.map((p) => {
            const { more } = firstLine(p.text)
            const full = !!open[p.id]
            return (
              <li key={p.id}>
                {more ? (
                  <button type="button" className={`team-pin${full ? ' is-open' : ''}`} aria-expanded={full} title={full ? t('Show less') : t('Show more')} onClick={() => setOpen((o) => ({ ...o, [p.id]: !full }))}>
                    {full ? p.text.trim() : firstLine(p.text).first}
                  </button>
                ) : (
                  <span className="team-pin">{p.text.trim()}</span>
                )}
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}

// A message not for the owner: one line with an ellipsis, and Show more when something is cut.
function QuietText({ text, onResize }: { text: string; onResize: () => void }) {
  const [open, setOpen] = useState(false)
  const [cut, setCut] = useState(false)
  const line = useRef<HTMLDivElement>(null)
  const { first, more } = firstLine(text)
  useLayoutEffect(() => {
    const el = line.current
    if (!el || open) return
    const measure = () => setCut(more || el.scrollWidth > el.clientWidth)
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [open, more, first])
  const firstRender = useRef(true)
  useLayoutEffect(() => {
    if (firstRender.current) firstRender.current = false
    else onResize() // the message grew or shrank: is the view still at the bottom?
  }, [open, onResize])
  return (
    <>
      <div ref={line} className={`team-text${open ? '' : ' is-quiet'}`}>
        {open ? text : first}
      </div>
      {(cut || open) && (
        <button type="button" className="team-more" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? t('Show less') : t('Show more')}
        </button>
      )}
    </>
  )
}

export default function ChatPanel({
  feed,
  tab,
  counts,
  focus,
  onTab,
  onFiles,
  onHide,
  onSend,
  onAccept,
  onSeen,
  onAddFiles,
  screen = false,
  onVoice,
}: {
  feed: TeamFeed
  tab: string
  counts: Record<string, number>
  focus?: string // the computer in the middle: its own tab shows after the channels (a tree team)
  onTab: (tab: string) => void
  onFiles: () => void
  onHide: () => void
  onSend: (tab: string, text: string, voice?: boolean) => Promise<void>
  onAccept: (proposalId: string, gpu?: Record<string, boolean>) => Promise<void>
  onSeen: (tab: string, lastId: string) => void
  onAddFiles: (target: TeamMember, paths: string[]) => Promise<void> // paths already in the owner's Files
  screen?: boolean // a computer is big in the middle: voice mode shows on it, else at the foot of the chat
  onVoice?: (v: VoiceShown | null) => void // voice mode's look, for the big screen
}) {
  const list = useRef<HTMLDivElement>(null)
  const [text, setText] = useState('')
  const [sending, setSending] = useState(false)
  const [sendFailed, setSendFailed] = useState(false)
  const spokenAfter = useRef('')
  const voice = useVoice((spoken) => setText(joinSpoken(spokenAfter.current, spoken)))
  const filePicker = useRef<HTMLInputElement>(null)
  const folderPicker = useRef<HTMLInputElement>(null)
  const [adding, setAdding] = useState(false)
  const [addStatus, setAddStatus] = useState('')
  const [over, setOver] = useState(false)
  useNoFileOpen()
  useEffect(() => folderPicker.current?.setAttribute('webkitdirectory', ''), []) // not in React's input props

  const members = feed.members
  const stopped = feed.stopped_at !== null
  const tree = isTree(members)
  const items = useMemo(() => (tree ? treeTimeline(feed, tab) : timeline(feed.messages, tab, feed.proposal)), [tree, feed, tab])
  const lastMsg = [...items].reverse().find((i) => i.kind === 'msg')
  const lastId = lastMsg && lastMsg.kind === 'msg' ? lastMsg.msg.id : undefined
  const lastKey = `${lastId}:${(feed.proposals ?? [feed.proposal]).map((p) => p?.status ?? '').join()}`
  const target = isChannel(tab) ? null : members.find((m) => m.label === tab)
  const canSend = !stopped && !sending && canMessage(members, tab)
  const busyHere = (isChannel(tab) ? (tree ? channelMembers(members, tab) : members) : target ? [target] : []).filter((m) => LIVE.includes(m.status) && isActive(m))
  const pins = tree ? pinsFor(feed.pins, tab) : tab === CHANNEL ? feed.pins : []
  const addTo = stopped ? null : uploadTarget(members, tab)

  useEffect(() => {
    if (lastId) onSeen(tab, lastId)
  }, [tab, lastId, onSeen])
  // The view follows new messages only while it was at the bottom; opening a tab and the owner's own sends go to the bottom.
  const stuck = useRef(true)
  const shownTab = useRef(tab)
  const checkStuck = useCallback(() => {
    const el = list.current
    if (el) stuck.current = shouldStick(el.scrollTop, el.scrollHeight, el.clientHeight)
  }, [])
  useEffect(() => {
    const el = list.current
    if (!el) return
    if (shownTab.current !== tab) {
      shownTab.current = tab
      stuck.current = true
    }
    if (stuck.current) el.scrollTo({ top: el.scrollHeight })
  }, [lastKey, tab, busyHere.length])

  async function send(words = text.trim(), spoken = false, to = tab): Promise<boolean> {
    if (!words || (to === tab ? !canSend : stopped || sending || !canMessage(members, to))) return false
    setSending(true)
    setSendFailed(false)
    stuck.current = true
    try {
      await onSend(to, words, spoken)
      setText('')
      voice.drop()
      return true
    } catch {
      setSendFailed(true)
      return false
    } finally {
      setSending(false)
    }
  }

  // Files chosen or dropped: each to Files, then the ones that made it into the computer, even when a later one failed.
  async function addFiles(items: { file: File; rel?: string }[]) {
    if (items.length === 0 || adding) return
    const target = addTo
    if (!target) {
      setAddStatus(t('No running computer to give the files to.'))
      return
    }
    setAdding(true)
    const rels = new Map(items.map((i) => [i.file, i.rel]))
    const r = await uploadFiles(
      items.map((i) => i.file),
      (path) => setAddStatus(t('Uploading {name}…', { name: shownPath(path) })),
      (f) => teamUploadPath(feed.id, f, rels.get(f)),
    )
    let said = ''
    if (r.done.length) {
      try {
        await onAddFiles(target, r.done)
        const [key, vars] = addedLine(target.label, r.done)
        said = t(key, vars)
      } catch (e) {
        said = `${t('Failed: {why}', { why: (e as Error).message })} ${t('The files are saved in Files.')}`
      }
    }
    setAddStatus([said, r.error && t('Failed: {why}', { why: shownPath(r.error) })].filter(Boolean).join(' '))
    setAdding(false)
  }

  async function onDrop(e: DragEvent) {
    e.preventDefault()
    setOver(false)
    if (!addTo || adding) return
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
    void addFiles(items)
  }

  function picked(input: HTMLInputElement) {
    const list = Array.from(input.files ?? [])
    input.value = ''
    void addFiles(list.map((file) => ({ file }))) // a folder's files carry webkitRelativePath
  }
  const chat = useVoiceChat({ feed, tab, text, setText, send: (words, to) => send(words, true, to) })
  const { look, partner, toggle: voiceOff } = chat
  const shownVoice: VoiceShown | null = useMemo(() => (look.kind === 'off' ? null : { look, tab: partner, onOff: voiceOff }), [look, partner, voiceOff])
  const voiceUp = useRef(onVoice)
  useEffect(() => {
    voiceUp.current = onVoice
  })
  useEffect(() => {
    voiceUp.current?.(shownVoice)
  }, [shownVoice])
  useEffect(() => () => voiceUp.current?.(null), [])

  return (
    <div
      className="team-chat-drop"
      onDragOver={(e) => {
        if (!hasFiles(e) || !addTo) return
        e.preventDefault()
        setOver(true)
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver(false)
      }}
      onDrop={(e) => void onDrop(e)}
    >
      <div className="team-chat-head">
        <strong>{t('Chat')}</strong>
        <VoiceButton chat={chat} onStart={voice.drop} />
        <span className="team-chat-actions">
          <button type="button" className="team-ghost" onClick={onFiles}>
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M3 6.5A1.5 1.5 0 0 1 4.5 5h4.6l2 2h8.4A1.5 1.5 0 0 1 21 8.5v9a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5z" />
            </svg>
            {t('Files')}
          </button>
          <button type="button" className="team-icon-btn" aria-label={t('Hide chat')} title={`${t('Hide chat')} (Esc)`} onClick={onHide}>
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d={isRtl ? 'M15 6l-6 6 6 6' : 'M9 6l6 6-6 6'} />
            </svg>
          </button>
        </span>
      </div>
      {!stopped && feed.away_at && <AwayNote />}
      {tree ? (
        <TreeTabs members={members} tab={tab} focus={focus ?? 'Lead'} counts={counts} onTab={onTab} />
      ) : (
      <div className="team-tabs" role="tablist" aria-label={t('Chat')}>
        {tabs(members).map((name) => (
          <button key={name} type="button" role="tab" aria-selected={tab === name} className={tab === name ? 'is-on' : ''} onClick={() => onTab(name)}>
            <span className="team-tab-name">{nameOf(members, name)}</span>
            {tab !== name && counts[name] > 0 && <em aria-label={t('{n} new', { n: counts[name] })}>{counts[name]}</em>}
          </button>
        ))}
      </div>
      )}
      {pins.length > 0 && <Pins pins={pins} />}
      <div className="team-msgs" ref={list} onScroll={checkStuck} role="log" aria-live="polite">
        {items.length === 0 && busyHere.length === 0 && <p className="team-empty">{t('No messages yet.')}</p>}
        {items.map((it) =>
          it.kind === 'proposal' ? (
            <ProposalCard key={`p-${it.proposal.id}`} p={it.proposal} onAccept={onAccept} stopped={stopped} gpu={feed.gpu} members={members} />
          ) : isSystem(it.msg) ? (
            <p key={it.msg.id} className="team-sys">
              {it.msg.text}
            </p>
          ) : (
            <div key={it.msg.id} className={`team-msg${it.msg.from === OWNER ? ' is-me' : ''}${it.msg.question ? ' is-question' : ''}`}>
              <small>{arrow(it.msg, t('You'), members)}</small>
              {forOwner(it.msg) ? <div className="team-text">{it.msg.text}</div> : <QuietText text={it.msg.text} onResize={checkStuck} />}
              {it.msg.files.length > 0 && (
                <div className="team-files">
                  {it.msg.files.map((f) => (
                    <u key={f}>{f}</u>
                  ))}
                </div>
              )}
            </div>
          ),
        )}
        {busyHere.map((m) => (
          <div key={`busy-${m.label}`} className="team-msg team-busy">
            {isChannel(tab) && <small>{memberName(m.label, m.job)}</small>}
            <Dots label={m.label} />
          </div>
        ))}
      </div>
      {sendFailed && <p className="team-error">{t('Could not send. Try again.')}</p>}
      <div className="team-add">
        <button type="button" className="team-ghost" disabled={!addTo || adding} title={addTo ? undefined : t('No running computer to give the files to.')} onClick={() => filePicker.current?.click()}>
          {t('Add files')}
        </button>
        <button type="button" className="team-ghost" disabled={!addTo || adding} title={addTo ? undefined : t('No running computer to give the files to.')} onClick={() => folderPicker.current?.click()}>
          {t('Add folder')}
        </button>
        <span className="team-add-status" role="status">
          {over && addTo ? t('Drop files to give them to {name}', { name: addTo.label }) : addStatus}
        </span>
        <input ref={filePicker} type="file" multiple hidden onChange={(e) => picked(e.target)} />
        <input ref={folderPicker} type="file" multiple hidden onChange={(e) => picked(e.target)} />
      </div>
      <VoiceProblem chat={chat} />
      <VoiceEndedNote chat={chat} />
      <VoiceSendWhen chat={chat} />
      <VoiceAiNote chat={chat} />
      {shownVoice && !screen && <VoiceBar v={shownVoice} docked />}
      <div className="team-input">
        <div className="team-input-box">
          <textarea
            value={text}
            rows={2}
            aria-label={t('Message {name}…', { name: tab })}
            placeholder={t('Message {name}…', { name: tab })}
            disabled={stopped}
            onChange={(e) => {
              voice.drop()
              setText(e.target.value)
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault()
                if (!chat.sendNow()) void send()
              }
            }}
          />
          {voice.can && (
            <button
              type="button"
              className={`chat-mic team-mic${voice.on ? ' on' : ''}`}
              aria-label={voice.on ? t('Stop listening') : t('Speak instead of typing')}
              title={voice.on ? t('Stop listening') : t('Speak instead of typing')}
              aria-pressed={voice.on}
              disabled={!canSend}
              onClick={() => {
                if (chat.on) return chat.bargeIn()
                if (voice.on) return voice.stop()
                spokenAfter.current = text
                voice.start()
              }}
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <rect x="9" y="2" width="6" height="12" rx="3" />
                <path d="M5 11a7 7 0 0 0 14 0M12 18v4M8 22h8" />
              </svg>
            </button>
          )}
        </div>
        <button type="button" className="primary team-send" disabled={!canSend || !text.trim()} onClick={() => void send()}>
          {t('Send')}
        </button>
      </div>
    </div>
  )
}
