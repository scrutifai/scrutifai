// The team's Set-up panel (docs/superpowers/specs/2026-12-21-team-autostart-design.md S4): the owner sets the shape, the
// GPU, the models and the auto start switch once, and proposals that fit start by themselves. No i18n or React import,
// so node --test can load this file. The strings here are English keys the panel passes through t().
import type { TeamFeed } from './team.ts'

export const GROUP_MAX = 3 // sub-Leads in a team, workers under one Lead, group Leads under one sub-Lead

// Every string the Set-up panel shows, so the locale test covers it (teamSetup.test.ts).
export const SETUP_STRINGS = [
  'Set up team',
  'Auto start on',
  'Auto start off',
  'Saved.',
  'Saved. Started: {names}.',
  'Could not save the set-up. Try again.',
  'Team set-up',
  'Set the team once. With auto start on, each proposal that fits starts by itself.',
  'Sub-Leads',
  'Workers per sub-Lead',
  "Lead's own workers",
  'One worker gets a GPU',
  'Models',
  'Any connected model',
  'Auto start',
  'Proposals that fit start by themselves.',
  'You press Start workers for each proposal.',
  'Cancel',
  'Save',
  'Saving…',
  '{n} computers',
  'the Lead',
  '1 sub-Lead',
  '{n} sub-Leads',
  '1 worker',
  '{n} workers',
  '1 with a GPU',
  'Workers per sub-Lead needs at least 1 sub-Lead.',
  'This needs {n} computers. Your limit is {max}.',
  'Pick at least one model, or Any connected model.',
  'Bigger team (experimental)',
  'Group Leads per sub-Lead',
  'Workers per group Lead',
  'Every member is an AI agent that uses your own AI subscription. A team of this size is not tested yet.',
  '1 group Lead',
  '{n} group Leads',
  'Group Leads need at least 1 sub-Lead.',
  'Workers per group Lead needs at least 1 group Lead.',
  'This team needs {n} computers. This PC can run {max} at once.',
  '{n} of {max} computers started. The rest start by themselves when their Lead proposes them.',
  '{n} of {max} computers started. You press Start workers for each proposal.',
  'Subagents', // the panel's Subagents switch (teamHelpers.ts has its other strings)
  'Could not save. Try again.',
] as const

export interface TeamLayout {
  sub_leads: number
  workers_each: number
  lead_workers: number
  gpu: boolean
  // The experimental third level, on your own PC only: group Leads under each sub-Lead, workers under each group Lead.
  // Both are left out of a team without the choice.
  group_leads?: number
  group_workers?: number
}

/** How big a team may be on this PC (the feed's `limits`, GET /local/team-limits). ScrutifAI's servers send none. */
export interface TeamLimits {
  pc: number | null // the computers this PC runs at once; null: not set
  plain: number // the most for a team with a Lead, sub-Leads and workers
  deep: number // the most with group Leads too
}

/** The experimental choice is on: the shape has group Leads. */
export function isDeep(f: Pick<TeamLayout, 'group_leads'>): boolean {
  return (f.group_leads ?? 0) > 0
}

export interface TeamSetup {
  auto_start: boolean
  models: string[] | null // null: any model connected on the owner's computer
}

export interface SetupForm extends TeamLayout, TeamSetup {}

export interface SetupBody {
  layout: TeamLayout & { models?: string[] }
  auto_start: boolean
}

/** An English key for t() and its values: t(m.key, m.vars). */
export interface Msg {
  key: string
  vars?: Record<string, number>
}

type FeedLike = Pick<TeamFeed, 'members' | 'stopped_at'> & { layout?: TeamLayout | null; setup?: TeamSetup | null; limits?: TeamLimits | null }

export function formFrom(feed: FeedLike): SetupForm {
  const l = feed.layout
  const s = feed.setup
  if (!l) return { sub_leads: 0, workers_each: 0, lead_workers: 2, gpu: false, models: null, auto_start: true }
  return {
    sub_leads: l.sub_leads,
    workers_each: l.workers_each,
    lead_workers: l.lead_workers,
    gpu: !!l.gpu,
    ...(isDeep(l) ? { group_leads: l.group_leads, group_workers: l.group_workers ?? 0 } : {}),
    models: s?.models ?? null,
    auto_start: s ? s.auto_start : false,
  }
}

type Shape = Omit<TeamLayout, 'gpu'> & { gpu?: boolean }

export function formSize(f: Shape): number {
  const groups = isDeep(f) ? (f.group_leads ?? 0) * (1 + (f.group_workers ?? 0)) : 0
  return 1 + f.sub_leads * (1 + f.workers_each + groups) + f.lead_workers
}

type Tr = (key: string, vars?: Record<string, number>) => string

/** "9 computers: the Lead, 2 sub-Leads, 6 workers, 1 with a GPU", each part through `tr` (the panel passes t). */
export function formText(f: Shape, tr: Tr = (k, v) => english({ key: k, vars: v })): string {
  const groupLeads = isDeep(f) ? f.sub_leads * (f.group_leads ?? 0) : 0
  const workers = f.sub_leads * f.workers_each + f.lead_workers + groupLeads * (f.group_workers ?? 0)
  const parts = [tr('the Lead')]
  if (f.sub_leads) parts.push(f.sub_leads === 1 ? tr('1 sub-Lead') : tr('{n} sub-Leads', { n: f.sub_leads }))
  if (groupLeads) parts.push(groupLeads === 1 ? tr('1 group Lead') : tr('{n} group Leads', { n: groupLeads }))
  if (workers) parts.push(workers === 1 ? tr('1 worker') : tr('{n} workers', { n: workers }))
  if (f.gpu && workers) parts.push(tr('1 with a GPU'))
  return `${tr('{n} computers', { n: formSize(f) })}: ${parts.join(', ')}`
}

/** What is wrong with a shape, or null. `limits` is what this PC allows (your own PC only): the shape is held to the
 *  number for its kind, and the message names the PC when the PC is what holds it. */
export function shapeError(f: Shape, maxSeats: number | undefined, limits?: TeamLimits | null): Msg | null {
  if (f.workers_each > 0 && f.sub_leads === 0) return { key: 'Workers per sub-Lead needs at least 1 sub-Lead.' }
  if ((f.group_leads ?? 0) > 0 && f.sub_leads === 0) return { key: 'Group Leads need at least 1 sub-Lead.' }
  if ((f.group_workers ?? 0) > 0 && !isDeep(f)) return { key: 'Workers per group Lead needs at least 1 group Lead.' }
  const n = formSize(f)
  const max = limits ? (isDeep(f) ? limits.deep : limits.plain) : maxSeats
  if (max !== undefined && n > max) {
    return limits && limits.pc !== null && limits.pc <= max
      ? { key: 'This team needs {n} computers. This PC can run {max} at once.', vars: { n, max: limits.pc } }
      : { key: 'This needs {n} computers. Your limit is {max}.', vars: { n, max } }
  }
  return null
}

export function formError(f: SetupForm, maxSeats: number | undefined, limits?: TeamLimits | null): Msg | null {
  const shape = shapeError(f, maxSeats, limits)
  if (shape) return shape
  if (f.models !== null && f.models.length === 0) return { key: 'Pick at least one model, or Any connected model.' }
  return null
}

export function setupBody(f: SetupForm): SetupBody {
  const layout: SetupBody['layout'] = { sub_leads: f.sub_leads, workers_each: f.workers_each, lead_workers: f.lead_workers, gpu: f.gpu }
  if (isDeep(f)) Object.assign(layout, { group_leads: f.group_leads, group_workers: f.group_workers ?? 0 })
  if (f.models !== null) layout.models = f.models
  return { layout, auto_start: f.auto_start }
}

export function setupPill(feed: FeedLike): string {
  if (!feed.layout) return 'Set up team'
  return feed.setup?.auto_start ? 'Auto start on' : 'Auto start off'
}

export function startedLine(feed: FeedLike): Msg | null {
  if (!feed.layout) return null
  // Never "11 of 9": a press by hand or a smaller set-up can leave more computers than the layout.
  const vars = { n: feed.members.length, max: Math.max(formSize(feed.layout), feed.members.length) }
  return feed.setup?.auto_start
    ? { key: '{n} of {max} computers started. The rest start by themselves when their Lead proposes them.', vars }
    : { key: '{n} of {max} computers started. You press Start workers for each proposal.', vars }
}

/** A Msg as English, for tests and titles. */
export function english(m: Msg): string {
  let out = m.key
  for (const [k, v] of Object.entries(m.vars ?? {})) out = out.split(`{${k}}`).join(String(v))
  return out
}
