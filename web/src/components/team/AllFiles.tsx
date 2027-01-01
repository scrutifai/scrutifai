// The working files, apart from the results: a collapsed "All files" with one row per computer, each opened on demand
// (its saved files are asked for only then), folders collapsed, long folders shown a hundred rows at a time, and
// lock files and backups hidden unless "Show hidden files" is on. Every download is a link the browser saves itself;
// a computer or a folder downloads as one zip, streamed by the server. On the person's own PC the place of each zip
// has Open folder (FolderButton): the files are put in a normal folder of the PC and that folder is opened.
import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { OPEN_EDITION } from '../../addon/open.ts'
import { openOnThisPc } from '../../connect.ts'
import { t } from '../../i18n'
import { SAY as FOLDER_SAY, clearsItself, endLines, folderOffered, stepLine, type FolderEnd, type FolderOpts, type FolderStep, type Line } from '../../openFolder'
import { ROWS_STEP, formatSize, outputTree, shownRows, zipScope, type FileNode, type LinkRequest, type MemberOutputs, type TeamMember } from '../../team'
import { STARTED_SHOWN_MS, downloadNote, type DownloadState } from '../../teamFiles'
import { download, saveChecked, type TeamSource } from './source'

export const Icon = {
  folder: (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M3 6.5A1.5 1.5 0 0 1 4.5 5h4.6l2 2h8.4A1.5 1.5 0 0 1 21 8.5v9a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5z" />
    </svg>
  ),
  file: (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M6 3h8l4 4v13a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1z" />
      <path d="M14 3v4h4" />
    </svg>
  ),
  down: (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M12 4v11M7 10.5l5 5 5-5M5 20h14" />
    </svg>
  ),
  open: (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M3 18V6.5A1.5 1.5 0 0 1 4.5 5h4.6l2 2h7.4A1.5 1.5 0 0 1 20 8.5V10" />
      <path d="M3 18.5 5.6 11a1.5 1.5 0 0 1 1.4-1h13.3a1 1 0 0 1 .95 1.3l-2.2 6.7a1.5 1.5 0 0 1-1.4 1H4a1 1 0 0 1-1-.5z" />
    </svg>
  ),
}

export function Spinner() {
  return <span className="team-spin" aria-hidden="true" />
}

// One download: asks for a signed link, then the browser saves it. Its own state, so pressing it redraws only it.
// `url`: a signed link the page already has (Results). A failed download shows the server's message when it gave one.
// On the person's own PC, one that began says so and where to look: a window with no downloads bar shows nothing by
// itself (teamFiles.ts). That line is drawn over the page, at the bottom of the window, as a child of the page's
// body: it takes no room in the row, so no button moves.
type Target = { source: TeamSource; req: LinkRequest } | { url: string }

export function DownloadButton(props: Target & { label: string; text?: string }) {
  const { label, text } = props
  const [state, setState] = useState<DownloadState>('idle')
  const [why, setWhy] = useState('')
  useEffect(() => {
    if (state !== 'started') return
    const timer = window.setTimeout(() => setState('idle'), STARTED_SHOWN_MS)
    return () => window.clearTimeout(timer)
  }, [state])
  async function go() {
    setState('busy')
    try {
      await ('url' in props ? saveChecked(props.url) : download(props.source, props.req))
      setState('started')
    } catch (e) {
      setWhy((e as Error).message)
      setState('failed')
    }
  }
  const note = downloadNote(state, why, openOnThisPc(OPEN_EDITION, location.origin))
  return (
    <>
      {note?.place === 'beside' && (
        <span className="team-file-note is-bad" role="status">
          {note.translate ? t(note.text) : note.text}
        </span>
      )}
      {note?.place === 'over' &&
        createPortal(
          <div className="team-download-said" role="status">
            {note.translate ? t(note.text) : note.text}
          </div>,
          document.body,
        )}
      <button
        type="button"
        className={text ? 'team-btn' : 'team-icon-btn'}
        aria-label={label}
        title={label}
        disabled={state === 'busy'}
        onClick={() => void go()}
      >
        {Icon.down}
        {text}
      </button>
    </>
  )
}

// Open folder, on the person's own PC only (openFolder.ts): in the place of a zip's Download button. One press asks
// this PC to put the files of the zip's scope in a normal folder and to open it. A line says how far the copy is, and
// Stop ends it. Before more than 2 GB is copied the size is said and the person is asked once.
// `children` is the zip's own Download button: it is all there is on ScrutifAI's servers, and on the person's own PC
// it comes back beside a folder that could not be opened (no program of ScrutifAI's answered, or the copy failed).
//
// What Open folder says is drawn over the page, at the bottom of the window, with its Stop, Copy, Cancel and Close
// (as the line of a download that began): it takes no room in the row, so no button moves and a narrow row is not
// squeezed. The lines of several buttons stand one above the other in one holder, a child of the page's body. A press
// of any Open folder button takes away the plain "Opened" lines of the others, so they do not pile up.
// The zip's button that comes back stands in one group with Open folder: the two stay side by side at the row's end,
// and in a narrow row the group goes on two lines inside the row, so Open folder is never pushed out of it.
const FOLDER_SHOWN_MS = 15_000
const FOLDER_SAID_ID = 'team-folder-said-all'
const FOLDER_PRESSED = new EventTarget()
const said = (l: Line) => (l.translate === false ? l.text : t(l.text, l.vars))

function folderSaidHolder(): HTMLElement {
  let el = document.getElementById(FOLDER_SAID_ID)
  if (!el) {
    el = document.createElement('div')
    el.id = FOLDER_SAID_ID
    el.className = 'team-folder-said-all'
    document.body.appendChild(el)
  }
  return el
}

export function FolderButton({ source, scope, label, text, children }: { source: TeamSource; scope: string; label: string; text?: boolean; children: ReactNode }) {
  if (!source.folder || !folderOffered(OPEN_EDITION, location.origin)) return <>{children}</>
  return (
    <FolderPress folder={source.folder} scope={scope} label={label} text={text}>
      {children}
    </FolderPress>
  )
}

function FolderPress({ folder, scope, label, text, children }: {
  folder: (scope: string, opts: FolderOpts) => Promise<FolderEnd>
  scope: string
  label: string
  text?: boolean
  children: ReactNode
}) {
  const [step, setStep] = useState<FolderStep | null>(null) // this PC is working on the press
  const [end, setEnd] = useState<FolderEnd | null>(null)
  const [stopping, setStopping] = useState(false)
  const [closed, setClosed] = useState(false) // the person closed the line of the end
  const stop = useRef({ wanted: false })
  const left = useRef({ aborted: false })
  useEffect(() => {
    const mark = { aborted: false }
    left.current = mark
    return () => {
      mark.aborted = true
    }
  }, [])
  useEffect(() => {
    if (!end || !clearsItself(end)) return
    const timer = window.setTimeout(() => setEnd(null), FOLDER_SHOWN_MS)
    return () => window.clearTimeout(timer)
  }, [end])
  useEffect(() => {
    const tidy = () => setEnd((e) => (e && clearsItself(e) ? null : e))
    FOLDER_PRESSED.addEventListener('press', tidy)
    return () => FOLDER_PRESSED.removeEventListener('press', tidy)
  }, [])

  async function go(big = false) {
    const mark = left.current
    FOLDER_PRESSED.dispatchEvent(new Event('press'))
    stop.current = { wanted: false }
    setStopping(false)
    setClosed(false)
    setEnd(null)
    setStep({ step: 'asking' })
    let got: FolderEnd
    try {
      got = await folder(scope, { big, stop: stop.current, signal: mark, onStep: (s) => !mark.aborted && setStep(s) })
    } catch (e) {
      got = { kind: 'failed', message: (e as Error).message }
    }
    if (mark.aborted) return
    setStep(null)
    setEnd(got)
  }

  const shown = end ? endLines(end) : null
  return (
    <>
      {(step || (shown && !closed)) &&
        createPortal(
          <div className={`team-folder-said${shown?.bad ? ' is-bad' : ''}`} role="status">
            <span>{step ? said(stepLine(step)) : shown?.lines.map(said).join(' ')}</span>
            {step && (
              <button
                type="button"
                disabled={stopping}
                onClick={() => {
                  stop.current.wanted = true
                  setStopping(true)
                }}
              >
                {t(FOLDER_SAY.stop)}
              </button>
            )}
            {end?.kind === 'ask' && (
              <>
                <button type="button" onClick={() => void go(true)}>
                  {t(FOLDER_SAY.copy)}
                </button>
                <button type="button" onClick={() => setEnd(null)}>
                  {t(FOLDER_SAY.cancel)}
                </button>
              </>
            )}
            {end && end.kind !== 'ask' && !clearsItself(end) && (
              <button type="button" onClick={() => setClosed(true)}>
                {t(FOLDER_SAY.close)}
              </button>
            )}
          </div>,
          folderSaidHolder(),
        )}
      <span className="team-folder-buttons">
        {shown?.download && children}
        <button type="button" className={text ? 'team-btn' : 'team-icon-btn'} aria-label={label} title={label} disabled={step !== null} onClick={() => void go()}>
          {Icon.open}
          {text && t(FOLDER_SAY.open)}
        </button>
      </span>
    </>
  )
}

// A tree of files. Folders start closed; an open folder shows its first hundred rows and a "Show more" button.
export function Tree({
  nodes,
  fileReq,
  folderReq,
}: {
  nodes: FileNode[]
  fileReq: (n: FileNode) => { source: TeamSource; req: LinkRequest } | null
  folderReq?: (n: FileNode) => { source: TeamSource; req: LinkRequest } | null
}) {
  const [open, setOpen] = useState<Record<string, boolean>>({})
  const [limit, setLimit] = useState<Record<string, number>>({})

  function rows(list: FileNode[], key: string, depth: number) {
    const { rows: shown, more } = shownRows(list, limit[key] ?? ROWS_STEP)
    return (
      <>
        {shown.map((n) => node(n, depth))}
        {more > 0 && (
          <li>
            <button
              type="button"
              className="team-more"
              style={{ marginInlineStart: 8 + depth * 16 }}
              onClick={() => setLimit((l) => ({ ...l, [key]: (l[key] ?? ROWS_STEP) + ROWS_STEP }))}
            >
              {t('Show {n} more', { n: Math.min(more, ROWS_STEP) })}
            </button>
          </li>
        )}
      </>
    )
  }

  function node(n: FileNode, depth: number) {
    const pad = { paddingInlineStart: 8 + depth * 16 }
    if (n.dir) {
      const isOpen = !!open[n.path]
      const zip = folderReq?.(n)
      return (
        <li key={n.path}>
          <div className="team-node is-dir" style={pad}>
            <button type="button" className="team-node-toggle" aria-expanded={isOpen} onClick={() => setOpen((s) => ({ ...s, [n.path]: !isOpen }))}>
              <span className={`team-caret${isOpen ? ' is-open' : ''}`} aria-hidden="true" />
              {Icon.folder}
              <span className="team-node-name">{n.name}</span>
              <span className="team-node-meta">
                {n.files === 1 ? t('1 file') : t('{n} files', { n: n.files })} · {formatSize(n.size)}
              </span>
            </button>
            {zip && (
              <FolderButton source={zip.source} scope={zip.req.kind === 'zip' ? zip.req.scope : ''} label={t(FOLDER_SAY.openNamed, { name: n.name })}>
                <DownloadButton source={zip.source} req={zip.req} label={t('Download the folder {name}', { name: n.name })} />
              </FolderButton>
            )}
          </div>
          {isOpen && n.children.length > 0 && <ul>{rows(n.children, n.path, depth + 1)}</ul>}
        </li>
      )
    }
    const get = fileReq(n)
    return (
      <li key={n.path}>
        <div className="team-node" style={pad}>
          <span className="team-caret is-none" aria-hidden="true" />
          {Icon.file}
          <span className="team-node-name" title={n.path}>
            {n.name}
          </span>
          <span className="team-node-meta">{formatSize(n.size)}</span>
          {get && <DownloadButton source={get.source} req={get.req} label={t('Download {name}', { name: n.name })} />}
        </div>
      </li>
    )
  }

  return <ul className="team-tree">{rows(nodes, '', 0)}</ul>
}

// One computer in All files: its count, a zip of everything it saved, and its files once opened.
function Computer({ source, m, showHidden }: { source: TeamSource; m: TeamMember; showHidden: boolean }) {
  const [open, setOpen] = useState(false)
  const [data, setData] = useState<MemberOutputs | null>(null)
  const [failed, setFailed] = useState(false)
  const saving = !!m.saving
  const count = m.files?.count ?? 0

  useEffect(() => {
    if (!open || saving) return
    let live = true
    source.outputs(m.label).then(
      (d) => {
        if (!live) return
        setData(d)
        setFailed(false)
      },
      () => {
        if (live) setFailed(true)
      },
    )
    return () => {
      live = false
    }
  }, [open, saving, source, m.label, count, m.copy?.ts])

  const tree = useMemo(() => (data ? outputTree(data.files, showHidden) : []), [data, showHidden])

  return (
    <li className="team-computer">
      <div className="team-computer-head">
        <button type="button" className="team-node-toggle" aria-expanded={open} disabled={saving} onClick={() => setOpen(!open)}>
          <span className={`team-caret${open ? ' is-open' : ''}`} aria-hidden="true" />
          <strong>{m.label}</strong>
          <span className="team-node-meta">
            {saving ? (
              <>
                <Spinner /> {t('Saving…')}
              </>
            ) : (
              t('{n} files · {size}', { n: count, size: formatSize(m.files?.bytes ?? 0) })
            )}
          </span>
        </button>
        {!saving && count > 0 && (
          <FolderButton source={source} scope={zipScope(m.label)} label={t(FOLDER_SAY.openOf, { name: m.label })}>
            <DownloadButton source={source} req={{ kind: 'zip', scope: zipScope(m.label) }} label={t('Download all')} />
          </FolderButton>
        )}
      </div>
      {open && !saving && (
        <div className="team-computer-files">
          {failed ? (
            <p className="team-file-note is-bad">{t('Could not load the files.')}</p>
          ) : !data ? (
            <p className="team-empty">{t('Loading…')}</p>
          ) : tree.length === 0 ? (
            <p className="team-empty">{t('Nothing saved.')}</p>
          ) : (
            <Tree
              nodes={tree}
              fileReq={(n) => ({ source, req: { kind: 'file', label: m.label, rel: n.path } })}
              folderReq={(n) => ({ source, req: { kind: 'zip', scope: zipScope(m.label, n.path) } })}
            />
          )}
        </div>
      )}
    </li>
  )
}

// The saved files of every computer, after the team stops; while it is live, each computer's Save files now copy.
function AllFiles({ source, members, title }: { source: TeamSource; members: TeamMember[]; title?: string }) {
  const [open, setOpen] = useState(false)
  const [showHidden, setShowHidden] = useState(false)
  const total = members.reduce((s, m) => ({ count: s.count + (m.files?.count ?? 0), bytes: s.bytes + (m.files?.bytes ?? 0) }), { count: 0, bytes: 0 })
  return (
    <section className="team-all">
      <button type="button" className="team-all-head" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className={`team-caret${open ? ' is-open' : ''}`} aria-hidden="true" />
        <strong>{title ?? t('All files')}</strong>
        <span className="team-node-meta">{t('{n} files · {size}', { n: total.count, size: formatSize(total.bytes) })}</span>
      </button>
      {open && (
        <>
          <label className="team-hidden-toggle">
            <input type="checkbox" checked={showHidden} onChange={(e) => setShowHidden(e.target.checked)} />
            {t('Show hidden files')}
          </label>
          <ul className="team-computers">
            {members.map((m) => (
              <Computer key={m.label} source={source} m={m} showHidden={showHidden} />
            ))}
          </ul>
        </>
      )}
    </section>
  )
}

export default memo(AllFiles)
