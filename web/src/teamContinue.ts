// Team saving (the open edition): a stopped team can be started again with its files and its chat
// (api/routes/team_continue.py). What the stopped team's page and the Your teams box say and send.
// No React or DOM import, so `node --test` can drive it. The texts are English keys: the pages show them through t().
import { askPc, type ApiFn } from './localAgents.ts'
import { formatSize } from './team.ts'

export type { ApiFn }

/** GET /teams/{id}/kept, and one entry of GET /kept-teams. */
export interface KeptState {
  kept: boolean // the host still holds this team's files
  bytes: number | null // how much disk they take, when the host could say
  can_start: boolean
  why: string | null // why it cannot be started: a code of WHY below
  needed?: number
  free?: number | null
  labels?: string[]
  pc?: number | null // the computers this PC runs at once, when the team is bigger than that (why: pc_full)
  days_left?: number | null // days until the kept files end by themselves (null: kept until the team is deleted)
  kept_days?: number | null // with why not_kept: the files were kept this many days and then ended by themselves
}

export interface Line {
  key: string
  vars?: Record<string, string | number>
}

export interface Refusal {
  why: string
  needed?: number
  free?: number | null
  labels?: string[]
  pc?: number | null
  kept_days?: number | null
  free_gb?: number // why disk_low: the free space on Docker's disk, and what a computer needs to start
  min_gb?: number
}

export const START_AGAIN = 'Start again'
export const STARTING = 'Starting…'
export const WHAT_COMES_BACK = 'Each computer comes back with its own files. The shared folder and the chat come back too.'
export const PROGRAMS_NOT_KEPT = 'Programs installed outside the home folder are not kept.'
// Shown with Start again when a computer stopped suddenly and its own last files are not what is saved here.
export const LOST_COME_BACK = 'Start again brings the computers back with all their files.'
export const HELD = 'This team keeps {size} on disk until you delete it.'
export const HELD_PLAIN = 'This team keeps {size} on disk.'
export const HELD_ROW = '{size} kept on disk'
export const LEFT = 'Its files are kept for {n} more days. After that the team cannot be started again.'
export const LEFT_ONE = 'Its files are kept for 1 more day. After that the team cannot be started again.'
export const ROW_LEFT = '{n} days left'
export const ROW_LEFT_ONE = '1 day left'
export const TOTAL = 'Stopped teams keep {size} on this PC.'
export const DELETE_ROW_CONFIRM = 'Delete the team "{name}"? Its kept files, its chat, its recordings and its saved files are removed for good.'
export const DELETE_TEAM = 'Delete team'
export const DELETING = 'Deleting…'
export const DELETE_FAILED = 'Could not delete the team. Try again.'
export const DELETE_RUNNING = 'Stop the team before you delete it.'
export const STARTING_AGENTS = 'The computers are back. Starting the agents on this PC…'
export const AGENTS_BY_HAND = 'The computers are back. Start your agents yourself: this PC could not start them.'

// The recordings kept from before each start again, under the team page's Screen recordings.
export const EARLIER = 'Earlier screen recordings'
export const EARLIER_SUB = 'From before the team was started again, oldest first.'
export const EARLIER_NAME = '{name}, recording {n}'

const OTHER = 'Could not start the team again. Try again.'
// The team is bigger than this PC runs at once: the sentence of the Start a team form (teamSetup.ts), not a second one.
const PC_FULL = 'This team needs {n} computers. This PC can run {max} at once.'
// The files were kept for SCRUTIFAI_KEEP_DAYS days after the team's last stop and ended by themselves.
const EXPIRED = 'This team cannot be started again. Its files were kept for {n} days after it stopped. Its saved files are below.'
const EXPIRED_ONE = 'This team cannot be started again. Its files were kept for 1 day after it stopped. Its saved files are below.'
const WHY: Record<string, string> = {
  saving: 'The team is still saving its files. Try again when that is done.',
  not_kept: 'This team cannot be started again. It was made before teams kept their computers. Its saved files are below.',
  files_missing: 'This team cannot be started again. The kept files of {labels} are gone from the disk.',
  no_room: 'Not enough computers are available. Needed: {needed}. Available: {free}. Stop another team, then try again.',
  host_away: 'ScrutifAI cannot reach its computers. Check that Docker is running, then try again.',
  host_old: 'This install cannot start a team again yet. Update ScrutifAI, then try again.',
  start_failed: 'A computer did not start, so the team was not started. Try again.',
  disk_low: 'Not enough free disk space to start the computers. Free: {free} GB. Needed: {min} GB. Delete stopped teams you do not need, then try again.',
}

/** Every string team saving added, for the translation test. */
export const STRINGS = [
  START_AGAIN,
  WHAT_COMES_BACK,
  PROGRAMS_NOT_KEPT,
  LOST_COME_BACK,
  HELD,
  HELD_ROW,
  DELETE_TEAM,
  DELETING,
  DELETE_FAILED,
  DELETE_RUNNING,
  STARTING_AGENTS,
  AGENTS_BY_HAND,
  OTHER,
  ...Object.values(WHY),
  EARLIER,
  EARLIER_SUB,
  EARLIER_NAME,
  HELD_PLAIN,
  LEFT,
  LEFT_ONE,
  ROW_LEFT,
  ROW_LEFT_ONE,
  TOTAL,
  DELETE_ROW_CONFIRM,
  EXPIRED,
  EXPIRED_ONE,
]

/** Why a team cannot be started again, in the page's words. Nothing for a running team: its page is live. */
export function whyLine(r: {
  why: string | null; needed?: number; free?: number | null; labels?: string[]; pc?: number | null
  kept_days?: number | null; free_gb?: number; min_gb?: number
}): Line | null {
  if (!r.why || r.why === 'running') return null
  if (r.why === 'pc_full') return { key: PC_FULL, vars: { n: r.needed ?? 0, max: r.pc ?? 0 } }
  if (r.why === 'not_kept' && r.kept_days) return r.kept_days === 1 ? { key: EXPIRED_ONE } : { key: EXPIRED, vars: { n: r.kept_days } }
  if (r.why === 'disk_low') return { key: WHY.disk_low, vars: { free: r.free_gb ?? 0, min: r.min_gb ?? 0 } }
  const key = WHY[r.why] ?? OTHER
  if (r.why === 'no_room') return { key, vars: { needed: r.needed ?? 0, free: r.free ?? 0 } }
  if (r.why === 'files_missing') return { key, vars: { labels: (r.labels ?? []).join(', ') } }
  return { key }
}

function sizeLine(key: string, k: KeptState | null | undefined): Line | null {
  return k && k.kept && typeof k.bytes === 'number' ? { key, vars: { size: formatSize(k.bytes) } } : null
}

/** How much disk a stopped team holds (the team page). "Until you delete it" only when the files do not end by themselves. */
export const heldLine = (k: KeptState | null | undefined): Line | null => sizeLine(typeof k?.days_left === 'number' ? HELD_PLAIN : HELD, k)

function daysLine(many: string, one: string, k: KeptState | null | undefined): Line | null {
  if (!k || !k.kept || typeof k.days_left !== 'number') return null
  return k.days_left <= 1 ? { key: one } : { key: many, vars: { n: k.days_left } }
}

/** Until when a stopped team's files are kept (the team page). Nothing when they are kept until the team is deleted. */
export const leftLine = (k: KeptState | null | undefined): Line | null => daysLine(LEFT, LEFT_ONE, k)
/** The same, short, for a row of Your teams. */
export const rowLeft = (k: KeptState | null | undefined): Line | null => daysLine(ROW_LEFT, ROW_LEFT_ONE, k)

/** Home: how much disk the stopped teams keep in all. Nothing when none keeps files or no size is known. */
export function totalLine(all: Record<string, KeptState>): Line | null {
  const bytes = Object.values(all).reduce((sum, k) => sum + (k.kept && typeof k.bytes === 'number' ? k.bytes : 0), 0)
  return bytes > 0 ? { key: TOTAL, vars: { size: formatSize(bytes) } } : null
}

/** The stopped teams Your teams lists: the newest `first`, and every older one that still keeps files, so each
 *  team that holds disk has its Delete button. */
export function shownEnded<T extends { id: string }>(ended: T[], kept: Record<string, KeptState>, first = 6): T[] {
  return ended.filter((r, i) => i < first || kept[r.id]?.kept === true)
}
/** The same, short, for a row of Your teams. */
export const rowLine = (k: KeptState | null | undefined): Line | null => sizeLine(HELD_ROW, k)

/** What the server said when it refused: {"code", "needed", "free", "labels", "pc", ...} in the error's body. */
export function refusalOf(err: unknown): Refusal {
  const body = (err as { body?: Partial<Omit<Refusal, 'why'>> & { code?: unknown } } | null)?.body
  const why = body && typeof body.code === 'string' ? body.code : 'other'
  return {
    why, needed: body?.needed, free: body?.free, labels: body?.labels, pc: body?.pc,
    kept_days: body?.kept_days, free_gb: body?.free_gb, min_gb: body?.min_gb,
  }
}

export type Deleted = { ok: true } | { ok: false; line: string }

/** Delete a stopped team with its kept files (DELETE /teams/{id}: the signed-in owner only). On the PC that runs
 *  ScrutifAI the PC is then told to forget the team (the host helper's `forget_team` removes what it kept for the
 *  team's agents). The PC is asked and not waited for: the team is gone either way. */
export async function deleteTeam(api: ApiFn, id: string, thisPc: boolean): Promise<Deleted> {
  try {
    await api('DELETE', `/teams/${id}`)
  } catch (e) {
    return { ok: false, line: (e as { body?: { code?: string } } | null)?.body?.code === 'running' ? DELETE_RUNNING : DELETE_FAILED }
  }
  if (thisPc) {
    try {
      await api('POST', '/local/requests', { kind: 'forget_team', payload: { team_id: id } })
    } catch {
      /* no helper to ask: nothing of the team is left on the server, and the PC's small folder stays */
    }
  }
  return { ok: true }
}

export interface StartOpts {
  thisPc: boolean // the page is open on the PC that runs ScrutifAI: its window can start the agents again
  onStep?: (step: 'computers' | 'agents') => void
  sleep?: (ms: number) => Promise<void>
}

export type Started = { ok: true; agents: string | null } | { ok: false; refusal: Refusal }

/** Start a stopped team again: the computers (POST /teams/{id}/start-again), then, on the PC that runs ScrutifAI,
 *  the agents (the host helper's `continue_team`). The team counts as started once its computers are: `agents` is
 *  the PC's last line about the agents, or null when the PC was not asked. */
export async function startAgain(api: ApiFn, id: string, opts: StartOpts): Promise<Started> {
  opts.onStep?.('computers')
  try {
    await api('POST', `/teams/${id}/start-again`)
  } catch (e) {
    return { ok: false, refusal: refusalOf(e) }
  }
  if (!opts.thisPc) return { ok: true, agents: null }
  opts.onStep?.('agents')
  try {
    const r = await askPc(api, 'continue_team', { team_id: id }, { sleep: opts.sleep })
    return { ok: true, agents: r.message || (r.status === 'done' ? null : AGENTS_BY_HAND) }
  } catch {
    return { ok: true, agents: AGENTS_BY_HAND }
  }
}

/** The kept state of each of the user's stopped teams. Empty when the server has none to give (the hosted app). */
export async function keptAll(api: ApiFn): Promise<Record<string, KeptState>> {
  try {
    return (await api<{ teams: Record<string, KeptState> }>('GET', '/kept-teams')).teams ?? {}
  } catch {
    return {}
  }
}

/** One recording kept from before a start again (GET /teams/{id}/recordings). `url` is a signed link. */
export interface Earlier {
  label: string
  n: number // 1 for the oldest of this computer
  size: number | null
  ts: string | null
  url: string
}

/** A team's earlier recordings, oldest first. Empty when it has none, and when the server has none to give. */
export async function earlierRecordings(api: ApiFn, id: string): Promise<Earlier[]> {
  try {
    return (await api<{ recordings: Earlier[] }>('GET', `/teams/${id}/recordings`)).recordings ?? []
  } catch {
    return []
  }
}
