// Open folder (the team page, on the person's own PC): where the page offers a zip of a team's files, of its results,
// of one computer or of one folder, one press puts those files in a normal folder of the PC and opens that folder.
// The page does none of that itself. It asks this PC (POST /local/requests, kind `open_folder`), and the helper in
// ScrutifAI's own window copies the files and opens the folder (cli/src/helper_folder.ts).
//
// The page gives ids only: the team's id and the scope a zip has (`all`, `results`, a computer's label, or the label
// and a folder of its saved files). It never names a place on the PC.
//
// When no program of ScrutifAI's runs on the PC (the page is open in a browser and the window was closed), nobody
// takes the request up. The page waits NO_PROGRAM_MS, takes the request back so it cannot run later, and says so:
// the caller then offers the zip download.
//
// No React or DOM import, so `node --test` can drive it. The texts are English keys: the button shows them through t().
import { openOnThisPc } from './connect.ts'
import type { ApiFn, PcRequest } from './localAgents.ts'
import { formatSize } from './team.ts'

export const FOLDER_KIND = 'open_folder'
/** The helper asks for work every 2 seconds. A press nobody took up after this long has nobody to take it. */
export const NO_PROGRAM_MS = 6000
/** The server fails a request whose helper went silent after 90 s. This is the page's own last stop. */
export const FOLDER_STALE_MS = 3 * 60_000
const FAILED_READS = 5
/** What the server says for a request its asker stopped (api/routes/local.py ASKER_STOPPED). */
const SERVER_STOPPED = 'Stopped.'

/** Whether the page offers Open folder: only the open edition at an address of the person's own PC. On ScrutifAI's
 *  servers there is no such button and no such call. */
export function folderOffered(open: boolean, pageUrl: string): boolean {
  return openOnThisPc(open, pageUrl)
}

export type FolderEnd =
  | { kind: 'opened'; opened: boolean; folder: string; copied: number; there: number; kept: number; failed: number }
  | { kind: 'ask'; files: number; bytes: number } // more than 2 GB: the person is asked once
  | { kind: 'no-program' } // nobody on the PC took the press up
  | { kind: 'stopped' }
  | { kind: 'failed'; message: string } // the PC's or the server's own plain sentence, or '' when it gave none

export type FolderStep = { step: 'asking' } | { step: 'looking' } | { step: 'copying'; done: number; total: number }

export interface FolderOpts {
  /** The person has seen the size and said yes. */
  big?: boolean
  onStep?: (s: FolderStep) => void
  /** The person pressed Stop. */
  stop?: { wanted: boolean }
  /** The page was left: stop asking. */
  signal?: { aborted: boolean }
  pollMs?: number
  sleep?: (ms: number) => Promise<void>
  now?: () => number
  noProgramMs?: number
  staleMs?: number
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0)

/** The PC's line while it works: "Looking at the files", "Copying 120 of 3,400 files". */
export function stepOf(message: string): FolderStep {
  const m = /^Copying ([\d,]+) of ([\d,]+) files?$/.exec(message)
  if (m) return { step: 'copying', done: Number(m[1].replace(/,/g, '')), total: Number(m[2].replace(/,/g, '')) }
  return { step: 'looking' }
}

function endOf(r: PcRequest): FolderEnd {
  const result = isObj(r.result) ? r.result : {}
  if (r.status === 'done') {
    if (result.ask === 'big') return { kind: 'ask', files: num(result.files), bytes: num(result.bytes) }
    return {
      kind: 'opened', opened: result.opened === true, folder: typeof result.folder === 'string' ? result.folder : '',
      copied: num(result.copied), there: num(result.there), kept: num(result.kept), failed: num(result.failed),
    }
  }
  if (r.message === SERVER_STOPPED) return { kind: 'stopped' }
  return { kind: 'failed', message: r.message }
}

/** One press of Open folder, followed to its end. Throws only when the server will not take the request at all. */
export async function openFolder(api: ApiFn, team: string, scope: string, opts: FolderOpts = {}): Promise<FolderEnd> {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const now = opts.now ?? Date.now
  const started = now()
  const payload = opts.big ? { team, scope, big: true } : { team, scope }
  const { id } = await api<{ id: string }>('POST', '/local/requests', { kind: FOLDER_KIND, payload })
  opts.onStep?.({ step: 'asking' })
  const takeBack = () => api<PcRequest>('POST', `/local/requests/${id}/stop`).catch(() => null)
  let failed = 0
  let seen = ''
  let changedAt = started
  for (;;) {
    try {
      const r = await api<PcRequest>('GET', `/local/requests/${id}`)
      failed = 0
      if (r.status === 'done' || r.status === 'failed') return endOf(r)
      if (opts.stop?.wanted) {
        await takeBack()
        return { kind: 'stopped' }
      }
      if (r.status === 'queued') {
        if (now() - started >= (opts.noProgramMs ?? NO_PROGRAM_MS)) {
          // taken back, so the copy cannot begin minutes later when the window is opened again
          const after = await takeBack()
          // the PC took it up in the same moment and has already finished: that end stands
          if (after && after.status === 'done') return endOf(after)
          return { kind: 'no-program' }
        }
      } else {
        opts.onStep?.(stepOf(r.message))
        const state = r.message
        if (state !== seen) {
          seen = state
          changedAt = now()
        } else if (now() - changedAt > (opts.staleMs ?? FOLDER_STALE_MS)) {
          await takeBack()
          return { kind: 'failed', message: '' }
        }
      }
    } catch {
      if (++failed >= FAILED_READS) return { kind: 'failed', message: '' }
    }
    await sleep(opts.pollMs ?? 500)
    if (opts.signal?.aborted) return { kind: 'stopped' }
  }
}

export interface Line {
  text: string
  vars?: Record<string, string | number>
  /** False: the PC's own sentence, shown as it is. */
  translate?: boolean
}

export const SAY = {
  open: 'Open folder',
  openOf: 'Open the folder of {name}',
  openNamed: 'Open the folder {name}',
  asking: 'Asking this PC…',
  looking: 'Looking at the files…',
  copying: 'Copying {done} of {total} files',
  stop: 'Stop',
  stopped: 'Stopped. The files copied so far stay in the folder.',
  opened: 'Opened. The files are in the folder {folder} of your user folder.',
  notOpened: 'The files are in the folder {folder} of your user folder. ScrutifAI could not open it for you.',
  kept: 'Files you changed were kept: {n}. The new copies have a number in their names.',
  notCopied: 'Files that could not be copied: {n}. Press Open folder again.',
  big: 'These are {n} files, {size} in all. Copy them to this PC?',
  copy: 'Copy',
  cancel: 'Cancel',
  close: 'Close',
  noProgram: 'ScrutifAI on this PC did not answer, so the folder cannot be opened. Start ScrutifAI again, or download the files.',
  failed: 'The folder could not be opened. You can download the files.',
  orDownload: 'You can download the files.',
} as const

/** Every text of the button, for the locale test (team.ts TEAM_STRINGS holds them too). */
export const FOLDER_STRINGS: readonly string[] = Object.values(SAY)

/** The line beside the button while this PC works. */
export function stepLine(s: FolderStep): Line {
  if (s.step === 'copying') return { text: SAY.copying, vars: { done: s.done.toLocaleString('en-US'), total: s.total.toLocaleString('en-US') } }
  return { text: s.step === 'asking' ? SAY.asking : SAY.looking }
}

/** What the button says at the end: one line or a few, the first one the main one. `bad`: shown as a fault, and the
 *  zip download is offered beside it. */
export function endLines(end: FolderEnd): { lines: Line[]; bad: boolean; download: boolean } {
  switch (end.kind) {
    case 'opened': {
      const lines: Line[] = [{ text: end.opened ? SAY.opened : SAY.notOpened, vars: { folder: end.folder } }]
      if (end.kept) lines.push({ text: SAY.kept, vars: { n: end.kept } })
      if (end.failed) lines.push({ text: SAY.notCopied, vars: { n: end.failed } })
      return { lines, bad: end.failed > 0, download: false }
    }
    case 'ask':
      return { lines: [{ text: SAY.big, vars: { n: end.files.toLocaleString('en-US'), size: formatSize(end.bytes) } }], bad: false, download: false }
    case 'stopped':
      return { lines: [{ text: SAY.stopped }], bad: false, download: false }
    case 'no-program':
      return { lines: [{ text: SAY.noProgram }], bad: true, download: true }
    case 'failed':
      // the PC's own sentence says why, then the way out
      return end.message
        ? { lines: [{ text: end.message, translate: false }, { text: SAY.orDownload }], bad: true, download: true }
        : { lines: [{ text: SAY.failed }], bad: true, download: true }
  }
}

/** Whether a line that was shown goes away by itself: only a plain "Opened", so the row has its room again. */
export function clearsItself(end: FolderEnd): boolean {
  return end.kind === 'opened' && end.opened && !end.kept && !end.failed
}
