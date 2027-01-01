// Files in and out of a live team from the team page (docs/superpowers/plans/ws-j-report.md): Add files / Add folder
// and drops in the chat (components/team/ChatPanel.tsx), and Save files now (components/team/FilesPanel.tsx). No i18n
// or React import, so node --test can load this file. Callers translate the strings with t(); they are in
// team.ts TEAM_STRINGS.
import type { CopyState, TeamMember } from './team.ts'

export const ADD_BATCH = 20 // POST /runs/{id}/files takes at most 20 paths
const ADDABLE = ['running', 'user_control'] // what POST /runs/{id}/files takes
const SHOWN_NAMES = 3

// Where an added file goes in the owner's Files: teams/<first 8 of the team id>/<its path in the chosen or dropped
// folder, else its name>. `..`, `.` and empty parts are dropped, so the path stays inside that folder.
export function teamUploadPath(teamId: string, f: { name: string; webkitRelativePath?: string }, rel?: string): string {
  const raw = (rel || f.webkitRelativePath || f.name).replace(/\\/g, '/')
  const parts = raw.split('/').filter((p) => p !== '' && p !== '.' && p !== '..')
  return `teams/${teamId.slice(0, 8)}/${parts.length ? parts.join('/') : 'file'}`
}

// A path in Files as the owner reads it: without the teams/<id>/ part.
export function shownPath(path: string): string {
  return path.replace(/^teams\/[^/]+\//, '')
}

// The computer that gets added files: the open tab's member when it runs; on a channel tab (#team, #L1) the main Lead.
export function uploadTarget(members: TeamMember[], tab: string): TeamMember | null {
  const m = tab.startsWith('#') ? members.find((x) => x.role === 'lead') : members.find((x) => x.label === tab)
  return m && ADDABLE.includes(m.status) ? m : null
}

// The one-line status after the files went in: [string, vars] for t().
export function addedLine(label: string, paths: string[]): [string, Record<string, string | number>] {
  if (paths.length > SHOWN_NAMES) return ['Added {n} files to {name}', { n: paths.length, name: label }]
  return ['Added to {name}: {names}', { name: label, names: paths.map(shownPath).join(', ') }]
}

// What a drop holds, as the browser's FileSystemEntry (DataTransferItem.webkitGetAsEntry) gives it.
export interface DropEntry {
  isFile: boolean
  isDirectory: boolean
  name: string
  fullPath: string
  file?: (ok: (f: File) => void, bad: (e: unknown) => void) => void
  createReader?: () => { readEntries: (ok: (entries: DropEntry[]) => void, bad: (e: unknown) => void) => void }
}

export const DROP_MAX = 5000 // files taken from one drop

// The files of a drop, folders walked, each with its path inside what was dropped (a folder keeps its name).
export async function droppedFiles(entries: DropEntry[], max = DROP_MAX): Promise<{ file: File; rel: string }[]> {
  const out: { file: File; rel: string }[] = []
  async function walk(e: DropEntry): Promise<void> {
    if (out.length >= max) return
    if (e.isFile && e.file) {
      const file = await new Promise<File>((ok, bad) => e.file!(ok, bad))
      out.push({ file, rel: e.fullPath.replace(/^\/+/, '') || file.name })
      return
    }
    if (e.isDirectory && e.createReader) {
      const reader = e.createReader()
      for (;;) {
        const batch = await new Promise<DropEntry[]>((ok, bad) => reader.readEntries(ok, bad))
        if (batch.length === 0) break // readEntries gives a folder in batches, then an empty one
        for (const child of batch) await walk(child)
      }
    }
  }
  for (const e of entries) await walk(e)
  return out
}

// ---- Save files now ----

export interface CopySummary {
  state: 'none' | 'saving' | 'saved' | 'failed'
  ts: string | null // the newest saved copy
  error: string | null
}

// The team's Save files now in one line: saving while any computer still copies, saved once any copy is in (the newest
// time), failed when every copy failed.
export function copySummary(members: TeamMember[]): CopySummary {
  const copies = members.map((m) => m.copy).filter((c): c is CopyState => !!c)
  if (copies.length === 0) return { state: 'none', ts: null, error: null }
  const failed = copies.filter((c) => c.state === 'failed')
  const error = failed.length ? (failed.map((c) => c.error).find(Boolean) ?? null) : null
  if (copies.some((c) => c.state === 'saving')) return { state: 'saving', ts: null, error }
  const saved = copies.filter((c) => c.state === 'saved').map((c) => c.ts ?? '').sort()
  if (saved.length === 0) return { state: 'failed', ts: null, error }
  return { state: 'saved', ts: saved[saved.length - 1] || null, error }
}

// Save files now takes a press while the team is live, a computer runs, and no copy is still going.
export function canSaveNow(members: TeamMember[], stopped: boolean): boolean {
  return !stopped && members.some((m) => ADDABLE.includes(m.status)) && copySummary(members).state !== 'saving'
}

// Whether a live team has a copy to download (the feed counts each live computer's copy).
export function copiedFiles(members: TeamMember[]): number {
  return members.reduce((n, m) => n + (m.files?.count ?? 0), 0)
}

// The browser saves whatever a download link answers, an error too (a 413 was saved as "file.json"). So the page opens
// the link once itself, up to its headers only, then stops: an error is thrown with the server's message (an empty
// message when it gave none), and a file is then saved by the browser from a second request. A big live file's copy,
// made during the first request, is reused by the second.
export async function checkLink(url: string, get: typeof fetch = (u, init) => fetch(u, init)): Promise<void> {
  const stop = new AbortController()
  const res = await get(url, { signal: stop.signal })
  if (res.ok) {
    stop.abort()
    return
  }
  let why = ''
  try {
    const body = await res.json()
    if (body && typeof body.detail === 'string') why = body.detail
  } catch {
    // not JSON: no message
  }
  throw new Error(why)
}

// ---- what a Download button says ----

// A window with no downloads bar gives no sign that a download began: ScrutifAI's own window, which the start command
// opens, is one. So the page says it itself, and says where the browser puts the file.
// Run on a Linux PC (Chromium 156 started with --app=, 31 Dec 2026): the file is saved in the Downloads folder every
// time, and all the browser shows is a strip of its own downloads box, cut off at the left edge of the window.
export const DOWNLOAD_STARTED = 'Download started. Look in your Downloads folder.'
// How long the line stays: long enough to read.
export const STARTED_SHOWN_MS = 8000

export type DownloadState = 'idle' | 'busy' | 'started' | 'failed'

// The server's own reasons a person can meet after a press, in the page's words.
export const PLAIN_REASONS: Record<string, string> = {
  'no saved files here': 'There are no saved files to download here.',
  'file not found': 'This file is not saved.',
}

// What a Download button says: nothing, that the download began, or why it failed. `translate`: the text is a key for
// t(); the server's own reason is shown as it is. `thisPc`: ScrutifAI runs on the person's own PC (connect.ts
// openOnThisPc). Only there does a download that began say so: on our servers nothing changes.
// `place`: a failure is 'beside' its button, in the row, as it always was. A download that began is 'over' the page,
// at the bottom of the window. Beside the button it pushed "Download everything" to another row and made a narrow
// row of the Files panel taller, so the buttons moved under the pointer, and went back eight seconds later.
export function downloadNote(
  state: DownloadState, why: string, thisPc: boolean,
): { text: string; translate: boolean; bad: boolean; place: 'over' | 'beside' } | null {
  if (state === 'started') return thisPc ? { text: DOWNLOAD_STARTED, translate: true, bad: false, place: 'over' } : null
  if (state !== 'failed') return null
  if (PLAIN_REASONS[why]) return { text: PLAIN_REASONS[why], translate: true, bad: true, place: 'beside' }
  return why
    ? { text: why, translate: false, bad: true, place: 'beside' }
    : { text: 'Could not download. Try again.', translate: true, bad: true, place: 'beside' }
}
