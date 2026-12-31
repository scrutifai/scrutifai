// The Community page (pages/Community.tsx), in both editions: programs for the computers that other people made.
// The list comes from the server (GET /community-packs, api/community_packs.py), which reads the public list and
// checks it. Nothing in it was checked for safety by ScrutifAI, and the page says so on every visit.
// Installing works only in the open edition on the PC that runs ScrutifAI, through the host helper
// (api/routes/local.py, cli/src/helper_apps.ts), as the Programs page does its work (programs.ts):
//   community_add { id, accept: true }  -> the PC downloads that program's files and checks them. It installs nothing.
//   apps_status {}                      -> what is chosen now, read again so nothing that changed meanwhile is lost
//   apps_set { apps: [chosen ids, id] } -> the PC sets the programs up, line by line
// Removing is apps_set with the chosen ids without that one. The PC deletes the program's files itself.
// Everywhere else the page only lists: nothing from the list is ever installed on ScrutifAI's servers.
// No React or DOM import, so `node --test` can drive it. The texts are English keys: the page shows them through t().
import { askPc, progressLine, type ApiFn, type AskOpts, type PcRequest } from './localAgents.ts'
import type { Line } from './ownTools.ts'
import { askPrograms, picksOf, savePrograms, setPayload, type Program, type ProgramsStatus } from './programs.ts'

export const LIST_PATH = '/community-packs'
export const ADD_KIND = 'community_add'
/** Where the page sends people when the server names no address of its own (api/community_packs.py). */
export const LIST_URL = 'https://github.com/scrutifai/packs'
export const REPORT_URL = 'https://github.com/scrutifai/packs/issues/new'
/** Where ScrutifAI for a person's own PC is downloaded: the home page's "How it works" part has the button. */
export const DOWNLOAD_URL = 'https://scrutifai.com/#how'

export const NOTICE = 'These programs are made by other people. ScrutifAI has not checked them for safety. They work on your own PC only.'
export const WARNING =
  '{name} is made by {author}, not by ScrutifAI. ScrutifAI has not checked it for safety. It will be installed on the computers ScrutifAI runs on this PC. It can read the files you give those computers and use the internet from them. Install it only if you trust its author.'
/** In place of a name, for a program whose maker the list does not name. */
export const NO_AUTHOR = 'an unknown author'
export const NOT_REACHED = 'The community list cannot be reached right now. Try again later.'
export const OUT_OF_DATE = 'This list may be out of date.'
export const NONE_YET = 'No community programs yet.'
export const ELSEWHERE = 'Works on your own PC'
export const GET_IT = 'To use these programs, run ScrutifAI on your own PC. It is free.'
export const TAKEN_OFF = '{name} was taken off the community list: {reason}. Remove it unless you trust it.'
export const TAKEN_OFF_NO_REASON = '{name} was taken off the community list. Remove it unless you trust it.'
const NO_LUCK = 'That did not work. Try again.'

// The ids of the list (api/community_packs.py _ID) and of the PC (cli/src/packs.ts PACK_ID) are the same plain words.
const PLAIN_ID = /^[a-z0-9][a-z0-9-]{0,39}$/
const PLAIN_AUTHOR = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/
const LIST_MAX = 50

export interface CommunityPack {
  id: string
  name: string
  summary: string
  category: string // 'Other' when the list names none
  version: string
  sizeMb: number // 0: not measured, no size is shown
  licence: string
  source: string // where its files are downloaded from
  author: string // a GitHub name, '' when the list names none
  stars: number | null // the stars of the program's own project on GitHub. null: not known, no number is shown
  tested: boolean
  needs: string[] // ids of other programs
  apps: string[]
}

export interface CommunityList {
  available: boolean // false: the server could not read the list and has none from before
  stale: boolean // the server could not read the list now: this is the last one it had
  packs: CommunityPack[]
  removed: { id: string; reason: string }[] // taken off the list
  reportUrl: string
  listUrl: string
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
// At most `most` characters, counted as the server counts them, so no character is ever cut in half.
const str = (v: unknown, most: number, otherwise = ''): string => (typeof v === 'string' && v.trim() ? [...v.trim()].slice(0, most).join('') : otherwise)
const size = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0)
const count = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : null)
// A link the page opens must be a plain https address. Anything else gets the address this file knows.
const link = (v: unknown, otherwise: string): string => (typeof v === 'string' && /^https:\/\/[^\s"'<>]+$/.test(v) ? v : otherwise)

/** The list in a GET /community-packs answer, or null when the answer is not one. The server has checked the list
 *  already: this only keeps the page from breaking on an answer of another shape. Programs keep the server's order
 *  (category, then name), one row per id. */
export function listOf(answer: unknown): CommunityList | null {
  if (!isObj(answer) || typeof answer.available !== 'boolean' || !Array.isArray(answer.packs)) return null
  const removed: { id: string; reason: string }[] = []
  for (const r of Array.isArray(answer.removed) ? answer.removed : []) {
    if (!isObj(r) || typeof r.id !== 'string' || !PLAIN_ID.test(r.id) || removed.some((x) => x.id === r.id)) continue
    removed.push({ id: r.id, reason: str(r.reason, 200) })
  }
  const seen = new Set(removed.map((r) => r.id)) // a program that was taken off is never a row
  const packs: CommunityPack[] = []
  for (const p of answer.packs) {
    if (!isObj(p) || typeof p.id !== 'string' || !PLAIN_ID.test(p.id) || !str(p.name, 60) || seen.has(p.id) || p.removed === true) continue
    seen.add(p.id)
    packs.push({
      id: p.id,
      name: str(p.name, 60),
      summary: str(p.summary, 200),
      category: str(p.category, 60, 'Other'),
      version: str(p.version, 40),
      sizeMb: size(p.size_mb),
      licence: str(p.licence, 80),
      source: str(p.source, 120),
      author: typeof p.author === 'string' && PLAIN_AUTHOR.test(p.author) ? p.author : '',
      stars: count(p.stars),
      tested: p.tested === true,
      needs: (Array.isArray(p.needs) ? p.needs : []).filter((n): n is string => typeof n === 'string' && PLAIN_ID.test(n)).slice(0, LIST_MAX),
      apps: (Array.isArray(p.apps) ? p.apps : []).map((a) => str(a, 60)).filter(Boolean).slice(0, LIST_MAX),
    })
  }
  return {
    available: answer.available,
    stale: answer.stale === true,
    packs,
    removed,
    reportUrl: link(answer.report_url, REPORT_URL),
    listUrl: link(answer.list_url, LIST_URL),
  }
}

/** Read the list from the server. Null when the server cannot be asked or its answer is no list: the page then says
 *  what it says for a list that cannot be reached. */
export async function askList(api: ApiFn): Promise<CommunityList | null> {
  try {
    return listOf(await api<unknown>('GET', LIST_PATH))
  } catch {
    return null
  }
}

/** The ways the page can order the programs. The labels are English keys for t(). */
export const SORTS = [
  { id: 'name', label: 'Name' },
  { id: 'stars', label: 'Most stars' },
  { id: 'small', label: 'Smallest first' },
  { id: 'large', label: 'Largest first' },
] as const
export type Sort = (typeof SORTS)[number]['id']

/** What the person chose above the boxes. */
export interface Choice {
  query: string // only the programs whose name, summary or author has every word
  category: string // '' is every category
  testedOnly: boolean // only the programs whose install was checked ("tested" in the list)
  installedOnly: boolean // only what this PC has, chosen or installed
  sort: Sort
}

export const EVERYTHING: Choice = { query: '', category: '', testedOnly: false, installedOnly: false, sort: 'name' }

/** The categories of the list with how many programs each has, in the server's order. */
export function categoriesOf(packs: CommunityPack[]): { category: string; count: number }[] {
  const out: { category: string; count: number }[] = []
  for (const p of packs) {
    const have = out.find((c) => c.category === p.category)
    if (have) have.count += 1
    else out.push({ category: p.category, count: 1 })
  }
  return out
}

/** A number of stars as a box shows it: 0 to 999 as it is, then "1.2k", "38.2k", "120k", "1.2M". */
export function starsText(stars: number): string {
  const short = (n: number, unit: string) => `${n >= 100 ? Math.round(n) : Math.round(n * 10) / 10}${unit}`
  if (stars < 1000) return String(stars)
  return stars < 999_500 ? short(stars / 1000, 'k') : short(stars / 1_000_000, 'M')
}

/** The programs the page shows as boxes, after the search, the category, the two filters and the order. A program
 *  whose size was not measured comes last in both orders by size, and one with no star count last by stars. */
export function shownPacks(packs: CommunityPack[], choice: Choice, status: ProgramsStatus | null): CommunityPack[] {
  const words = choice.query.toLowerCase().split(/\s+/).filter(Boolean)
  const out = packs.filter((p) => {
    if (choice.category && p.category !== choice.category) return false
    if (choice.testedOnly && !p.tested) return false
    if (choice.installedOnly) {
      const have = onPc(p.id, status)
      if (!have || !(have.installed || have.chosen)) return false
    }
    const text = `${p.name} ${p.summary} ${p.author}`.toLowerCase()
    return words.every((w) => text.includes(w))
  })
  const byName = (a: CommunityPack, b: CommunityPack) => a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }) || a.id.localeCompare(b.id)
  if (choice.sort === 'name') return out.sort(byName)
  if (choice.sort === 'stars') return out.sort((a, b) => (b.stars ?? -1) - (a.stars ?? -1) || byName(a, b))
  const sign = choice.sort === 'small' ? 1 : -1
  return out.sort((a, b) => Number(!a.sizeMb) - Number(!b.sizeMb) || sign * (a.sizeMb - b.sizeMb) || byName(a, b))
}

export const TONES = 6

/** The square at the top of a program's box: the first letter or digit of its name on one of TONES colours. The
 *  colour comes from the id, so a program keeps its colour. A program's own logo is never shown. */
export function tileOf(pack: { id: string; name: string }): { letter: string; tone: number } {
  const first = [...pack.name].find((c) => /[\p{L}\p{N}]/u.test(c)) ?? '?'
  let sum = 0
  for (const c of pack.id) sum = (sum * 31 + c.charCodeAt(0)) % 9973
  return { letter: first.toUpperCase(), tone: sum % TONES }
}

/** The names of the programs this one needs: from the community list, else from the PC's own list, else the id. */
export function needNames(pack: CommunityPack, packs: CommunityPack[], status: ProgramsStatus | null): string[] {
  return pack.needs.map((id) => packs.find((p) => p.id === id)?.name ?? status?.programs.find((p) => p.id === id)?.name ?? id)
}

/** This PC's row for a community program: the one with its id that the PC marks as a community program. */
function onPc(id: string, status: ProgramsStatus | null): Program | undefined {
  return status?.programs.find((p) => p.id === id && p.community)
}

/** What the end of a row holds.
 *  - elsewhere: the hosted service, or the open edition opened from another device. No button: "Works on your own PC".
 *  - waiting:   this PC has not said yet what it has, or did not answer. No button.
 *  - closed:    this PC says the programs cannot be chosen here. No button: the page shows the PC's reason once.
 *  - install:   the Install button.
 *  - installed: "Installed" and the Remove button. `failed`: chosen, but it could not be installed the last time. */
export type RowState =
  | { kind: 'elsewhere' | 'waiting' | 'closed' | 'install' }
  | { kind: 'installed'; failed: boolean }

export function rowState(pack: { id: string }, status: ProgramsStatus | null, onThisPc: boolean): RowState {
  if (!onThisPc) return { kind: 'elsewhere' }
  if (!status) return { kind: 'waiting' }
  if (!status.available) return { kind: 'closed' }
  const have = onPc(pack.id, status)
  return have && (have.installed || have.chosen) ? { kind: 'installed', failed: have.failed && !have.installed } : { kind: 'install' }
}

export interface TakenOff {
  id: string
  name: string // as this PC names it: the list no longer has the program
  reason: string
}

/** The programs that were taken off the list and that this PC still has, chosen or installed. */
export function takenOffHere(list: CommunityList, status: ProgramsStatus | null): TakenOff[] {
  const out: TakenOff[] = []
  for (const r of list.removed) {
    const have = onPc(r.id, status)
    if (have && (have.installed || have.chosen)) out.push({ id: r.id, name: have.name, reason: r.reason })
  }
  return out
}

/** The warning row for a program that was taken off. The list's reason is one sentence of its own, with or without a
 *  full stop: the row ends it once. */
export function takenOffLine(x: TakenOff): Line {
  const reason = x.reason.replace(/[.\s]+$/, '')
  return reason ? { text: TAKEN_OFF, vars: { name: x.name, reason } } : { text: TAKEN_OFF_NO_REASON, vars: { name: x.name } }
}

/** The warning box before an install. */
export function warningLine(pack: { name: string; author: string }, noAuthor: string = NO_AUTHOR): Line {
  return { text: WARNING, vars: { name: pack.name, author: pack.author || noAuthor } }
}

/** The `community_add` request. `accept` says the person pressed "Install anyway" in the warning box. */
export function addPayload(id: string): { id: string; accept: true } {
  return { id, accept: true }
}

/** The `apps_set` request that installs: everything that is chosen now, and this program. */
export function installPayload(status: ProgramsStatus, id: string): { apps: string[] } {
  return setPayload('custom', [...picksOf(status), id]) as { apps: string[] }
}

/** The `apps_set` request that removes: everything that is chosen now without this program. An empty list is Basic
 *  to the PC. */
export function removePayload(status: ProgramsStatus, id: string): { apps: string[] } {
  return setPayload('custom', picksOf(status).filter((x) => x !== id)) as { apps: string[] }
}

type WorkOpts = AskOpts & { onLine?: (line: string) => void }
type End = { line: string; failed: boolean } | null // null: the page was left

// What is chosen on this PC now. It is read again before every change, so a program that another window added
// meanwhile is not taken away by a list from before.
async function chosenNow(api: ApiFn, opts: WorkOpts): Promise<{ status: ProgramsStatus } | { end: End }> {
  const now = await askPrograms(api, { signal: opts.signal, sleep: opts.sleep, pollMs: opts.pollMs, now: opts.now, staleMs: opts.staleMs })
  if (now.status) return { status: now.status }
  return { end: now.failed ? { line: now.line, failed: true } : null }
}

/** Install a community program, after the person pressed "Install anyway": the PC downloads and checks its files,
 *  then sets the programs up with it. `onLine` gets each new line while the PC works. The end is the PC's last
 *  message, as it is. A program whose files the PC refuses is never sent to `apps_set`. */
export async function installPack(api: ApiFn, id: string, opts: WorkOpts = {}): Promise<End> {
  if (!PLAIN_ID.test(id)) return { line: NO_LUCK, failed: true }
  let said = ''
  let r: PcRequest
  try {
    r = await askPc(api, ADD_KIND, addPayload(id), {
      ...opts,
      onUpdate: (u, ms) => {
        if (u.status !== 'queued' && u.status !== 'running') return
        const line = progressLine(u, ms)
        if (line !== said) opts.onLine?.((said = line))
      },
    })
  } catch (e) {
    return { line: (e as Error).message || NO_LUCK, failed: true }
  }
  if (r.status === 'failed') return { line: progressLine(r, 0), failed: true }
  if (r.status !== 'done') return null
  const now = await chosenNow(api, opts)
  if ('end' in now) return now.end
  return savePrograms(api, installPayload(now.status, id), opts)
}

/** Remove a community program from the computers that start from now on. The PC deletes its files itself. */
export async function removePack(api: ApiFn, id: string, opts: WorkOpts = {}): Promise<End> {
  if (!PLAIN_ID.test(id)) return { line: NO_LUCK, failed: true }
  const now = await chosenNow(api, opts)
  if ('end' in now) return now.end
  return savePrograms(api, removePayload(now.status, id), opts)
}
