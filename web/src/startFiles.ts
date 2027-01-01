// Files added before a team starts (owner 2026-12-31: "adding files before hand, before the run begins"): chosen or
// dropped in Home's Start a team box (components/o1/StartFiles.tsx), listed with their size, removable. When Start team
// is pressed each goes to the owner's Files the way a file dropped into a team's chat does (PUT /files/{path}, under
// teams/<8 characters>/, keeping a folder's structure: teamFiles.ts), and the start request names the paths. The Lead's
// computer then starts with them in /home/agent/files, before its agent starts (api/teams.py create_team).
// A file that cannot be sent says why on its row and the start waits: the next press starts without it.
// No i18n, React or api import, so node --test can load this file. Callers translate the strings with t().
import { shownPath, teamUploadPath } from './teamFiles.ts'

export const START_FILES_MAX = 50 // as many as a computer starts with (api/routes/runs.py MAX_RUN_FILES)
export const REQUEST_MAX = 16_000 // the most a request to this PC may hold (api/routes/local.py PAYLOAD_MAX)

export interface Line {
  key: string
  vars?: Record<string, string | number>
  why?: string // a reason to translate too, for the key's {why}
}

/** What a chosen file needs to be listed and sent: the browser's File has it. */
export interface FileLike {
  name: string
  size: number
  webkitRelativePath?: string
}

export interface Picked<F extends FileLike = File> {
  path: string // where it goes in the owner's Files
  name: string // as the owner reads it: without the teams/<folder>/ part
  size: number
  file: F
  state: 'new' | 'sent' | 'failed'
  why?: string // failed: the reason, in plain words
}

/** The folder of one Start a team box under teams/ in the owner's Files: 8 plain characters, as a team's own folder
 *  has (the first 8 of its id). The team has no id yet when its first files are sent. */
export function newFolder(fill: (bytes: Uint8Array<ArrayBuffer>) => unknown = (b) => crypto.getRandomValues(b)): string {
  const bytes = new Uint8Array(4)
  fill(bytes)
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}

/** The list with `items` added. A file whose path is already listed takes that one's place and is sent again. Files
 *  over `max` are not taken: `left` counts them. */
export function addPicked<F extends FileLike>(
  list: Picked<F>[],
  items: { file: F; rel?: string }[],
  folder: string,
  max = START_FILES_MAX,
): { list: Picked<F>[]; left: number } {
  const out = [...list]
  let left = 0
  for (const { file, rel } of items) {
    const path = teamUploadPath(folder, file, rel)
    const row: Picked<F> = { path, name: shownPath(path), size: file.size, file, state: 'new' }
    const at = out.findIndex((p) => p.path === path)
    if (at >= 0) out[at] = row
    else if (out.length < max) out.push(row)
    else left += 1
  }
  return { list: out, left }
}

export function removePicked<F extends FileLike>(list: Picked<F>[], path: string): Picked<F>[] {
  return list.filter((p) => p.path !== path)
}

/** Why a file was not taken, in plain words, from the upload's error (api.ts ApiError has the status). */
export function whyNot(e: unknown): string {
  const status = (e as { status?: unknown } | null)?.status
  if (status === 413) return 'there is not enough storage for it'
  if (status === 422) return 'its name has a sign that cannot be used. Rename it, then add it again'
  if (status === 409) return 'a file and a folder have the same name'
  return 'it could not be sent'
}

/** Send every file that was not sent yet to the owner's Files, one after the other. One that fails is marked with its
 *  reason and the others still go. A file that failed before is not tried again: the team starts without it. */
export async function sendPicked<F extends FileLike>(
  list: Picked<F>[],
  upload: (path: string, file: F) => Promise<unknown>,
  each?: (name: string) => void,
): Promise<Picked<F>[]> {
  const out: Picked<F>[] = []
  for (const p of list) {
    if (p.state !== 'new') {
      out.push(p)
      continue
    }
    each?.(p.name)
    try {
      await upload(p.path, p.file)
      out.push({ ...p, state: 'sent' })
    } catch (e) {
      out.push({ ...p, state: 'failed', why: whyNot(e) })
    }
  }
  return out
}

/** The paths the start request names: the files that are in the owner's Files. */
export function sentPaths<F extends FileLike>(list: Picked<F>[]): string[] {
  return list.filter((p) => p.state === 'sent').map((p) => p.path)
}

/** After a press: the files that failed now, in one line. Null when none did, and the team starts. */
export function notAddedLine<F extends FileLike>(before: Picked<F>[], after: Picked<F>[]): Line | null {
  const was = new Map(before.map((p) => [p.path, p.state]))
  const failed = after.filter((p) => p.state === 'failed' && was.get(p.path) === 'new')
  if (failed.length === 0) return null
  if (failed.length === 1) {
    return { key: '{name} was not added: {why}. Press Start team to start without it.', vars: { name: failed[0].name }, why: failed[0].why }
  }
  return { key: '{n} files were not added. Press Start team to start without them.', vars: { n: failed.length } }
}

/** The line for files over the most a team starts with. Null when none was left out. */
export function leftOutLine(left: number, max = START_FILES_MAX): Line | null {
  if (left <= 0) return null
  return { key: 'A team starts with at most {max} files, so {n} were left out. Add them in the chat after the team starts.', vars: { max, n: left } }
}

export const NAMES_TOO_LONG = 'These file names are too long to send together. Remove some files, then add them in the chat after the team starts.'

/** How long the server counts a request (Python's json.dumps): ", " and ": " between parts, and every character
 *  outside ASCII as \uXXXX. */
export function pyJsonLength(v: unknown): number {
  if (typeof v === 'string') {
    let n = JSON.stringify(v).length
    for (let i = 0; i < v.length; i++) if (v.charCodeAt(i) > 0x7f) n += 5
    return n
  }
  if (Array.isArray(v)) return 2 + v.reduce<number>((n, x) => n + pyJsonLength(x), 0) + 2 * Math.max(0, v.length - 1)
  if (v && typeof v === 'object') {
    const parts = Object.entries(v).filter(([, x]) => x !== undefined)
    return 2 + parts.reduce((n, [k, x]) => n + pyJsonLength(k) + 2 + pyJsonLength(x), 0) + 2 * Math.max(0, parts.length - 1)
  }
  return JSON.stringify(v ?? null).length
}

/** True when the server would refuse the request for its length. Checked before any file is sent. */
export function tooLong(payload: unknown, max = REQUEST_MAX): boolean {
  return pyJsonLength(payload) > max
}

// Every string the files before a start added to the pages (startFiles.test.ts checks the five translations).
export const START_FILES_STRINGS = [
  'Files for the team',
  'or drop them here',
  "They are on the Lead's computer when it starts.",
  'Not added: {why}',
  '{name} was not added: {why}. Press Start team to start without it.',
  '{n} files were not added. Press Start team to start without them.',
  'A team starts with at most {max} files, so {n} were left out. Add them in the chat after the team starts.',
  NAMES_TOO_LONG,
  'there is not enough storage for it',
  'its name has a sign that cannot be used. Rename it, then add it again',
  'a file and a folder have the same name',
  'it could not be sent',
]
