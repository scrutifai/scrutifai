// The open edition's agents (spec 2026-12-22-open-agents-without-installs): what the Connect page and the Start a team
// box ask the user's own PC to do, through the host helper (api/routes/local.py, cli/src/helper.ts).
// No React or DOM import, so `node --test` can drive it. The texts are English keys: the pages show them through t().
import { formSize, shapeError, type Msg, type TeamLimits } from './teamSetup.ts'

export type RequestStatus = 'queued' | 'running' | 'done' | 'failed'
export interface PcRequest {
  id: string
  kind: string
  status: RequestStatus
  message: string // the PC's latest line, then its last
  result: unknown
}
export type ApiFn = <T>(method: string, path: string, body?: unknown) => Promise<T>

export interface AskOpts {
  onUpdate?: (r: PcRequest, waitedMs: number) => void
  pollMs?: number
  sleep?: (ms: number) => Promise<void>
  signal?: { aborted: boolean } // the page was left: stop asking
  now?: () => number
  staleMs?: number // how long a request may show no change before the page stops waiting
}

const FAILED_READS = 5
/** The server fails a request whose PC went silent after 90 s. This is the page's own last stop, for a request that
 *  shows no change at all: longer than the longest wait the PC allows itself (an install: 15 minutes). */
export const STALE_MS = 20 * 60_000
export const NO_ANSWER = 'This PC did not finish that. Check that ScrutifAI\'s window is open on this PC, then try again.'

/** Ask the PC to do something and follow it to the end. Returns the last state read: done, failed, or (when the
 *  page was left) whatever it was. A request that shows no change for `staleMs` ends as failed with NO_ANSWER, so the
 *  page never waits for ever. Throws when the server will not take the request or stops answering. */
export async function askPc(api: ApiFn, kind: string, payload: Record<string, unknown>, opts: AskOpts = {}): Promise<PcRequest> {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const now = opts.now ?? Date.now
  const started = now()
  const { id } = await api<{ id: string }>('POST', '/local/requests', { kind, payload })
  let last: PcRequest = { id, kind, status: 'queued', message: '', result: null }
  let failed = 0
  let seen = ''
  let changedAt = started
  for (;;) {
    try {
      last = await api<PcRequest>('GET', `/local/requests/${id}`)
      failed = 0
      opts.onUpdate?.(last, now() - started)
      if (last.status === 'done' || last.status === 'failed') return last
      const state = `${last.status}|${last.message}`
      if (state !== seen) {
        seen = state
        changedAt = now()
      } else if (now() - changedAt > (opts.staleMs ?? STALE_MS)) {
        last = { ...last, status: 'failed', message: NO_ANSWER }
        opts.onUpdate?.(last, now() - started)
        return last
      }
    } catch (e) {
      if (++failed >= FAILED_READS) throw e
    }
    await sleep(opts.pollMs ?? 1000)
    if (opts.signal?.aborted) return last
  }
}

/** The line under a button while the PC works. */
export function progressLine(r: PcRequest, waitedMs: number): string {
  if (r.message) return r.message
  if (r.status === 'done') return 'Done.'
  if (r.status === 'failed') return 'That did not work. Try again.'
  if (r.status === 'running') return 'Working on this PC…'
  return waitedMs > 8000 ? 'Waiting for ScrutifAI\'s window on this PC. Keep that window open while you use ScrutifAI.' : 'Asking this PC…'
}

// The three kinds of agent (spec A1).
export const SUBSCRIPTIONS = [
  { tool: 'claude', name: 'Claude', app: 'Claude Code' },
  { tool: 'codex', name: 'ChatGPT', app: 'Codex' },
  { tool: 'gemini', name: 'Gemini', app: 'Gemini CLI' },
] as const
export interface KeyProvider {
  id: string
  name: string
  hint?: string // where its key comes from: one line under the key box
  region?: string // it needs an AWS region: this one when the user types none (the PC's own default, cli opencode.ts)
}
export const KEY_PROVIDERS: readonly KeyProvider[] = [
  { id: 'anthropic', name: 'Anthropic' },
  { id: 'openai', name: 'OpenAI' },
  { id: 'openrouter', name: 'OpenRouter' },
  { id: 'scaleway', name: 'Scaleway', hint: 'Make an API key in the Scaleway console, under IAM, and paste its secret key here.' },
  {
    id: 'bedrock',
    name: 'Amazon Bedrock (AWS)',
    hint: 'Make a long-term API key in the Amazon Bedrock console, under API keys, and paste it here.',
    region: 'us-east-1',
  },
  { id: 'custom', name: 'Another provider' }, // any OpenAI-compatible address
]

export interface AgentState {
  tool: string
  name: string
  kind: 'subscription' | 'key'
  installed: boolean
  ready: boolean
  models: { id: string; name: string }[]
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object'

/** The agents in an `agent_status` answer. */
export function agentsOf(result: unknown): AgentState[] {
  const list = isObj(result) && Array.isArray(result.agents) ? result.agents : []
  return list.filter(
    (a): a is AgentState => isObj(a) && typeof a.tool === 'string' && typeof a.name === 'string' && typeof a.ready === 'boolean' && Array.isArray(a.models),
  )
}

export interface AgentChoice {
  value: string // tool|model
  tool: string
  model: string
  label: string
}

/** What a team member can run with: every model of every agent that is ready. */
export function agentChoices(agents: AgentState[]): AgentChoice[] {
  return agents
    .filter((a) => a.ready)
    .flatMap((a) =>
      a.models.map((m) => ({
        value: `${a.tool}|${m.id}`,
        tool: a.tool,
        model: m.id,
        // A key's model already names its provider. A subscription with one model is just its name.
        label: a.kind === 'key' ? m.name : a.models.length > 1 ? `${a.name}: ${m.name}` : a.name,
      })),
    )
}

/** Home's first run (easy-start round): two numbered steps, shown once this PC has answered that no agent is ready.
 *  `ready` is null until then, so a user who has an agent never sees the steps come and go. */
export const FIRST_STEPS = { pick: '1. Pick your AI', say: '2. Say what you want done' } as const
export function showFirstSteps(open: boolean, ready: number | null): boolean {
  return open && ready === 0
}

export const MAX_WORKERS = 3

export function memberLabels(workers: number): string[] {
  const n = Math.max(0, Math.min(MAX_WORKERS, Math.floor(workers) || 0))
  return ['Lead', ...Array.from({ length: n }, (_, i) => `W${i + 1}`)]
}

export type Place = 'local' | 'cloud'

/** Where a team's computers can run: this PC always, ScrutifAI's servers only once the More computers page has
 *  connected this PC to them (`cloudConnected`: its mark in this browser, cloudConnect.ts wasConnected). */
export function placeChoices(cloudConnected: boolean): Place[] {
  return cloudConnected ? ['local', 'cloud'] : ['local']
}

/** The place to send: the one chosen when it is offered, otherwise this PC. */
export function placeOf(chosen: Place, cloudConnected: boolean): Place {
  return placeChoices(cloudConnected).includes(chosen) ? chosen : 'local'
}

/** The Start a team box's first line: where the team's computers run. The servers are named when they are the place. */
export function teamIntro(place: Place): string {
  return place === 'cloud'
    ? 'A Lead and its workers each get a computer on ScrutifAI\'s servers, not on this PC. You watch them work.'
    : 'A Lead and its workers each get a computer on this PC. You watch them work.'
}

/** The experimental bigger team of the Start a team box (this PC only): a third level of Leads. Each sub-Lead has
 *  group Leads, and each group Lead has workers of its own. Every number is 0 to 3. */
export interface BigTeam {
  sub_leads: number
  workers_each: number
  lead_workers: number
  group_leads: number
  group_workers: number
}

/** What the box starts with when the choice is turned on: 1 sub-Lead with 2 group Leads of 2 workers each (8 computers). */
export const BIG_TEAM: BigTeam = { sub_leads: 1, workers_each: 0, lead_workers: 0, group_leads: 2, group_workers: 2 }

/** How big a team may be on this PC, from GET /local/team-limits. Null when the server has no such answer. */
export function limitsOf(result: unknown): TeamLimits | null {
  if (!isObj(result)) return null
  const { pc, plain, deep } = result
  if (typeof plain !== 'number' || typeof deep !== 'number' || (pc !== null && typeof pc !== 'number')) return null
  return { pc, plain, deep }
}

/** The line under the shape: what it needs and what this PC can run. */
export function bigTeamLine(shape: BigTeam, limits: TeamLimits): Msg {
  return { key: 'This team needs {n} computers. This PC can run {max} at once.', vars: { n: formSize(shape), max: limits.pc ?? limits.deep } }
}

/** Why this shape cannot start, or null. Too big for this PC: the line above already has the numbers. */
export function bigTeamError(shape: BigTeam, limits: TeamLimits): Msg | null {
  const why = shapeError(shape, undefined, limits)
  if (why && formSize(shape) > limits.deep) return { key: 'Choose a smaller team.' }
  return why
}

export interface TeamPayload {
  task: string
  place: Place
  members: { label: string; tool: string; model: string }[]
  layout?: BigTeam
  subagents?: true
  files?: string[]
}

/** The `start_team` request: one pick (a choice's value) per member, Lead first. Null when there is no task or no
 *  agent to pick. `layout` is the experimental bigger team: it goes with a team on this PC only. `subagents` is the
 *  form's Subagents switch: sent only when it is on. `files` are the paths, in the owner's Files on this PC, of the
 *  files added before the start (startFiles.ts): they go with a team on this PC only. */
export function teamPayload(
  task: string, picks: string[], choices: AgentChoice[], place: Place, layout?: BigTeam, subagents?: boolean, files?: string[],
): TeamPayload | null {
  const text = task.trim()
  if (!text || !choices.length || !picks.length) return null
  const labels = memberLabels(picks.length - 1)
  return {
    task: text,
    place,
    members: labels.map((label, i) => {
      const c = choices.find((x) => x.value === picks[i]) ?? choices[0]
      return { label, tool: c.tool, model: c.model }
    }),
    ...(layout && place === 'local' ? { layout } : {}),
    ...(subagents ? { subagents: true as const } : {}),
    ...(files?.length && place === 'local' ? { files } : {}),
  }
}

/** The new team's id in a `start_team` answer. */
export function teamIdOf(result: unknown): string | null {
  const id = isObj(result) ? result.team_id : null
  return typeof id === 'string' && /^[0-9a-fA-F-]{8,40}$/.test(id) ? id : null
}

/** The `install_agent` request for an API key or a local model. Empty fields are left out. */
export function keyPayload(v: { provider: string; apiKey: string; model: string; baseUrl: string; region?: string }): Record<string, unknown> {
  const out: Record<string, unknown> = { tool: 'opencode', provider: v.provider, model: v.model.trim() }
  if (v.apiKey.trim()) out.apiKey = v.apiKey.trim()
  if (v.baseUrl.trim()) out.baseUrl = v.baseUrl.trim()
  if (v.region?.trim()) out.region = v.region.trim()
  return out
}

export interface LocalServer {
  id: string
  name: string
  baseUrl: string
  running: boolean
  models: string[]
}

/** The model servers in a `list_local_models` answer. */
export function serversOf(result: unknown): LocalServer[] {
  const list = isObj(result) && Array.isArray(result.servers) ? result.servers : []
  return list.filter(
    (s): s is LocalServer => isObj(s) && typeof s.id === 'string' && typeof s.name === 'string' && typeof s.baseUrl === 'string' && Array.isArray(s.models),
  )
}
