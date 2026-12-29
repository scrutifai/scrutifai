// The Programs page (pages/Programs.tsx) and Home's card (components/o1/ProgramsCard.tsx), in the open edition on the
// user's own PC: which programs the computers start with. Two requests to the host helper (api/routes/local.py,
// cli/src/helper_apps.ts), as section 4 of reports/T9-image-cli-report.md fixes them:
//   apps_status {}                                  -> the list of programs, the choice, a build under way
//   apps_set    { apps: "recommended" | "basic" | [ids] } -> sets the choice and sets the programs up, line by line
// The page sends ids it was given and nothing else, and reads only the fields named here.
// A program of the community list that this PC downloaded (community.ts) is in the same list, marked `community`.
// No React or DOM import, so `node --test` can drive it. The texts are English keys: the page shows them through t().
import { askPc, progressLine, type ApiFn, type AskOpts, type PcRequest } from './localAgents.ts'
import type { Line } from './ownTools.ts'

export const STATUS_KIND = 'apps_status'
export const SET_KIND = 'apps_set'
/** A build that was under way when the page opened is followed by asking the status this often. */
export const POLL_MS = 10_000
/** The PC takes a list of 200 ids at most (cli/src/helper_apps.ts LIST_MAX). */
const LIST_MAX = 200
// The ids of cli/src/packs.ts PACK_ID. Anything else never becomes a row or part of a request.
const PLAIN_ID = /^[a-z0-9][a-z0-9-]{0,39}$/
// Who made a community program: a GitHub name. Anything else is shown as no name.
const PLAIN_AUTHOR = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/
const NO_LUCK = 'That did not work. Try again.'

/** Always next to the button. The PC's own sentence (cli/src/helper_apps.ts KEEP). */
export const KEEP = 'Computers that are running now keep the programs they started with.'
export const LONG_NOTE = 'This downloads a lot and can take a long time. You can leave this page open.'
export const BASIC_SAYS = 'A browser, LibreOffice, Python and the everyday tools only'
/** Shown for a build under way that has said no line yet. */
export const BUILDING_NOW = 'The programs are being set up now.'
export const BASIC_CARD = 'Your computers have the basic programs. Add Blender, GIMP and more.'
/** The heading over the community programs in "Pick my own": they are not ScrutifAI's own. */
export const COMMUNITY_HEAD = 'Community programs (not checked for safety by ScrutifAI)'
/** Recommended and Basic are ScrutifAI's own sets: saving one takes the community programs away, so the page says so. */
export const COMMUNITY_LEAVES = 'This choice has no community programs. Saving it takes away the ones you installed.'

export type Choice = 'recommended' | 'basic' | 'custom'

export interface Program {
  id: string
  name: string
  summary: string
  category: string
  sizeMb: number // 0: not measured, no size is shown
  recommended: boolean
  tested: boolean
  chosen: boolean // part of the choice, or needed by a program that is
  installed: boolean // on the computers that start from now on
  failed: boolean // chosen, but it could not be installed the last time
  community: boolean // from the community list: made by someone else, not checked by ScrutifAI
  author: string // who made a community program, '' when the PC does not say
}

export interface ProgramsStatus {
  available: boolean // false: the programs cannot be chosen here, `reason` says why
  reason: string
  choice: Choice | null // null: nothing chosen yet
  building: { line: string } | null // a build is under way
  recommendedMb: number // 0: not measured
  programs: Program[]
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const str = (v: unknown, otherwise = ''): string => (typeof v === 'string' && v.trim() ? v.trim() : otherwise)
const size = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0)

/** The status in an `apps_status` answer, or null when the answer is not one. Programs keep the PC's order
 *  (category, then name), one row per id. */
export function statusOf(result: unknown): ProgramsStatus | null {
  if (!isObj(result) || typeof result.available !== 'boolean' || !Array.isArray(result.packs)) return null
  const seen = new Set<string>()
  const programs: Program[] = []
  for (const p of result.packs) {
    if (!isObj(p) || typeof p.id !== 'string' || !PLAIN_ID.test(p.id) || !str(p.name) || seen.has(p.id)) continue
    seen.add(p.id)
    programs.push({
      id: p.id,
      name: str(p.name).slice(0, 80),
      summary: str(p.summary).slice(0, 300),
      category: str(p.category, 'Other').slice(0, 80),
      sizeMb: size(p.size_mb),
      recommended: p.recommended === true,
      tested: p.tested !== false,
      chosen: p.chosen === true,
      installed: p.installed === true,
      failed: p.failed === true,
      community: p.community === true,
      author: typeof p.author === 'string' && PLAIN_AUTHOR.test(p.author) ? p.author : '',
    })
  }
  const choice = result.choice
  return {
    available: result.available,
    reason: str(result.reason),
    choice: choice === 'recommended' || choice === 'basic' || choice === 'custom' ? choice : null,
    building: isObj(result.building) ? { line: str(result.building.line).slice(0, 300) } : null,
    recommendedMb: size(result.recommended_mb),
    programs,
  }
}

/** A size for people, as the command line writes it (cli/src/packs.ts sizeText): "350 MB", "1.4 GB". Nothing for a
 *  size that was not measured. */
export function sizeText(mb: number): string {
  if (!(mb > 0)) return ''
  if (mb < 1000) return `${Math.round(mb)} MB`
  const gb = mb / 1000
  return `${gb >= 10 ? Math.round(gb) : Math.round(gb * 10) / 10} GB`
}

/** The names the Recommended choice lists. */
export function recommendedNames(programs: Program[]): string[] {
  return programs.filter((p) => p.recommended).map((p) => p.name)
}

/** The ids ticked when the list opens: what the status says is chosen. A program that is chosen only because another
 *  needs it is ticked too: the PC works out what needs what, the page does not. Community programs are part of it:
 *  a list sent without them would take them away. */
export function picksOf(status: ProgramsStatus): string[] {
  return status.programs.filter((p) => p.chosen).map((p) => p.id)
}

/** The programs by category, in the PC's order. `query`: only the programs whose name or summary has every word. */
export function groupsOf(programs: Program[], query: string): { category: string; programs: Program[] }[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  const out: { category: string; programs: Program[] }[] = []
  for (const p of programs) {
    const text = `${p.name} ${p.summary}`.toLowerCase()
    if (!words.every((w) => text.includes(w))) continue
    const last = out[out.length - 1]
    if (last && last.category === p.category) last.programs.push(p)
    else out.push({ category: p.category, programs: [p] })
  }
  return out
}

/** ScrutifAI's own programs, and the ones from the community list, each in the PC's order. "Pick my own" shows the
 *  second group under a heading of its own. */
export function ownPrograms(programs: Program[]): Program[] {
  return programs.filter((p) => !p.community)
}
export function communityPrograms(programs: Program[]): Program[] {
  return programs.filter((p) => p.community)
}

/** Saving this choice would take a community program away: Recommended and Basic never hold one. */
export function leavesCommunity(status: ProgramsStatus, choice: Choice): boolean {
  return choice !== 'custom' && status.programs.some((p) => p.community && (p.chosen || p.installed))
}

/** The `apps_set` request: one of the two words, or the ids that are ticked (an empty list is Basic to the PC). */
export function setPayload(choice: Choice, picks: string[]): { apps: 'recommended' | 'basic' | string[] } {
  if (choice !== 'custom') return { apps: choice }
  return { apps: [...new Set(picks.filter((id) => PLAIN_ID.test(id)))].slice(0, LIST_MAX) }
}

// Why the programs cannot be chosen here: the PC's three fixed sentences (cli/src/image.ts SAY.noList,
// cli/src/local.ts NOT_SET_UP, cli/src/apps.ts SAY.ownImage). Two of them end with a command for a terminal. Someone
// who started ScrutifAI from its icon gets the same sentence without the command. Only these exact sentences are
// changed: any other text is shown as it came. The command was `npx scrutifai up` before it was named `start`: a PC
// whose command-line tool is from before the new name still says `up`, and its two sentences are read the same.
export const REASONS = {
  noList: 'This copy of ScrutifAI has no list of programs for the computers. Install ScrutifAI again.',
  notSetUp: 'ScrutifAI is not set up on this PC. Start it with: npx scrutifai start',
} as const
const NOT_SET_UP_OLDER = 'ScrutifAI is not set up on this PC. Start it with: npx scrutifai up'
const NOT_SET_UP_HERE = 'ScrutifAI is not set up on this PC. Open ScrutifAI from its icon on the desktop, then try again.'
const OWN_SET = /^This install uses a set of programs of its own \(([^()]{1,200})\), so they are not chosen here\. To choose them here, start it with: npx scrutifai (?:start|up) --apps recommended$/
const OWN_SET_HERE = 'This install uses a set of programs of its own ({name}), so they are not chosen here.'

/** The sentence to show for a `reason`, with what goes into its {placeholders}, for t(). */
export function reasonLine(reason: string): Line {
  if (reason === REASONS.notSetUp || reason === NOT_SET_UP_OLDER) return { text: NOT_SET_UP_HERE }
  const own = OWN_SET.exec(reason)
  if (own) return { text: OWN_SET_HERE, vars: { name: own[1] } }
  return { text: reason }
}

export interface ProgramsAnswer {
  status: ProgramsStatus | null // null: nothing to show
  line: string // what the page says in its place
  failed: boolean
}

/** Ask the PC for the programs. While it has not answered, `opts.onUpdate` gets each state for progressLine, the
 *  same lines the agents box shows. */
export async function askPrograms(api: ApiFn, opts: AskOpts = {}): Promise<ProgramsAnswer> {
  let r: PcRequest
  try {
    r = await askPc(api, STATUS_KIND, {}, opts)
  } catch (e) {
    return { status: null, line: (e as Error).message || NO_LUCK, failed: true }
  }
  if (r.status === 'failed') return { status: null, line: progressLine(r, 0), failed: true }
  if (r.status !== 'done') return { status: null, line: '', failed: false } // the page was left
  const status = statusOf(r.result)
  return status ? { status, line: '', failed: false } : { status: null, line: NO_LUCK, failed: true }
}

/** Follow a build that was under way when the page opened: ask the status every POLL_MS until no build runs, the PC
 *  stops answering or the page is left. It never sends `apps_set`. `onStatus` gets each status that still builds. */
export async function watchBuild(api: ApiFn, opts: AskOpts & { onStatus?: (s: ProgramsStatus) => void } = {}): Promise<ProgramsAnswer> {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  for (;;) {
    await sleep(POLL_MS)
    if (opts.signal?.aborted) return { status: null, line: '', failed: false }
    const r = await askPrograms(api, { signal: opts.signal, sleep: opts.sleep, pollMs: opts.pollMs, now: opts.now })
    if (!r.status?.building) return r
    opts.onStatus?.(r.status)
  }
}

/** Send the choice and follow the PC to the end. `onLine` gets each new line while it works. The end is the PC's last
 *  message, as it is: it is written for the person. Null when the page was left. */
export async function savePrograms(
  api: ApiFn,
  payload: { apps: 'recommended' | 'basic' | string[] },
  opts: AskOpts & { onLine?: (line: string) => void } = {},
): Promise<{ line: string; failed: boolean } | null> {
  let said = ''
  let r: PcRequest
  try {
    r = await askPc(api, SET_KIND, payload, {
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
  if (r.status !== 'done' && r.status !== 'failed') return null
  return { line: progressLine(r, 0), failed: r.status === 'failed' }
}

/** Home's card: the basic programs are chosen, they can be changed here, nothing is being set up, and the card was
 *  not put away. */
export function showBasicCard(status: ProgramsStatus | null, dismissed: boolean): boolean {
  return !!status && status.available && status.choice === 'basic' && !status.building && !dismissed
}

// The card is put away for good in this browser.
const CARD_KEY = 'scrutifai_programs_card'
type Store = { getItem: (k: string) => string | null; setItem: (k: string, v: string) => void }

export function cardDismissed(storage?: Store): boolean {
  try {
    return (storage ?? localStorage).getItem(CARD_KEY) === 'hidden'
  } catch {
    return false
  }
}

export function dismissCard(storage?: Store): void {
  try {
    ;(storage ?? localStorage).setItem(CARD_KEY, 'hidden')
  } catch {
    /* storage unavailable */
  }
}
