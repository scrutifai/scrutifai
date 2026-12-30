// A team as a tree (docs/superpowers/specs/2026-12-19-team-gpu-and-layouts-design.md L1, L2, L9, L14-L16): the main
// Lead, its own workers W1..W3, sub-Leads L1..L3 and their workers L1·W1... Each sub-Lead's group has its own channel
// (#L1). A flat team (no sub-Leads) gets exactly what the page did before. The experimental third level (ScrutifAI on
// your own PC): under a sub-Lead, group Leads L1·G1..L1·G3 with their own workers L1·G1·W1.. and their own channel
// (#L1·G1). A group Lead is to its sub-Lead what a sub-Lead is to the main Lead. No i18n or React import, so node --test
// can load this file.
import { thread } from './team.ts'
import type { TeamFeed, TeamMember, TeamPin, TeamProposal, TeamViewState, TimelineItem } from './team.ts'

export const TEAM = '#team'
const SEP = '·'
const LEAD_BELOW = /^L\d+(·G\d+)?$/ // a sub-Lead (L1) or a group Lead (L1·G1)
const GROUP_LEAD = /^L\d+·G\d+$/

// Every string the tree parts of the team page show (TeamRail, Overview, ProposalTitle), for the locale test.
export const TREE_STRINGS = [
  'Focus',
  'Overview',
  'Team view',
  'Lead overlooking',
  '1 computer',
  '{n} computers',
  'Show {name}',
  'Hide {name}',
  'Proposal from {name}',
  'sub-Lead',
  '1 sub-Lead',
  '{n} sub-Leads',
  'group Lead',
  '1 group Lead',
  '{n} group Leads',
  '{a} and {b}',
  'Group {name}',
  'More chats',
  'Zoom',
  'Zoom out',
  'Zoom in',
  'Actual size',
  'Fit',
] as const

// The Lead a member answers to: 'L1·G1' for L1·G1·W2, 'L1' for L1·G1 and L1·W2, 'Lead' for L1 and W1, null for the Lead.
export function leadOf(label: string): string | null {
  if (label === 'Lead') return null
  const i = label.lastIndexOf(SEP)
  return i < 0 ? 'Lead' : label.slice(0, i)
}

// A Lead below the main Lead: a sub-Lead (L1) or a group Lead (L1·G1).
export function isSubLead(label: string): boolean {
  return LEAD_BELOW.test(label)
}

export function isGroupLead(label: string): boolean {
  return GROUP_LEAD.test(label)
}

// The Lead whose group a label is in: 'L1' for L1 and L1·W2, 'L1·G1' for L1·G1 and L1·G1·W2, null for the main group.
export function groupOf(label: string): string | null {
  if (isSubLead(label)) return label
  const lead = leadOf(label)
  return lead && lead !== 'Lead' ? lead : null
}

// The sub-Lead at the top of a label's branch: 'L1' for L1, L1·W2, L1·G1 and L1·G1·W2, null for the main group.
export function topGroupOf(label: string): string | null {
  return groupOf(label)?.split(SEP)[0] ?? null
}

export function isTree(members: TeamMember[]): boolean {
  return members.some((m) => groupOf(m.label) !== null)
}

// The Focus/Overview switch: any team with two computers or more (owner 2026-12-29; it was for teams with sub-Leads).
export function hasOverview(members: TeamMember[]): boolean {
  return members.length >= 2
}

// Where a member talks by default: its group's channel.
export function memberChannel(label: string): string {
  const g = groupOf(label)
  return g ? `#${g}` : TEAM
}

// The channels a member is in: a sub-Lead is in #team and its own, a group Lead in its sub-Lead's and its own.
export function channelsOf(label: string): string[] {
  const g = groupOf(label)
  if (!g) return [TEAM]
  if (!isSubLead(label)) return [`#${g}`]
  const above = leadOf(label)
  return [above && above !== 'Lead' ? `#${above}` : TEAM, `#${g}`]
}

export function isChannel(tab: string): boolean {
  return tab.startsWith('#')
}

// #team, then one channel per sub-Lead (and per group Lead).
export function channels(members: TeamMember[]): string[] {
  return [TEAM, ...members.filter((m) => isSubLead(m.label)).map((m) => `#${m.label}`)]
}

// The channels the tab bar always shows: #team and one per sub-Lead. With 9 group Leads the bar would not fit.
export function topChannels(members: TeamMember[]): string[] {
  return channels(members).filter((c) => !isGroupLead(c.slice(1)))
}

// The tab bar's channels: the top ones, and the open tab when it is a group Lead's channel.
export function shownChannels(members: TeamMember[], tab: string): string[] {
  const top = topChannels(members)
  return isChannel(tab) && !top.includes(tab) && channels(members).includes(tab) ? [...top, tab] : top
}

export function inChannel(m: TeamMember, channel: string): boolean {
  return channelsOf(m.label).includes(channel)
}

export interface Group {
  key: string // 'Lead' or the sub-Lead's (group Lead's) label
  lead: TeamMember | undefined // the main Lead, the sub-Lead or the group Lead
  workers: TeamMember[] // the Lead's own workers
  groups?: Group[] // a sub-Lead's group Leads, each with its workers (the experimental third level)
}

function groupUnder(members: TeamMember[], lead: TeamMember): Group {
  const below = members.filter((m) => leadOf(m.label) === lead.label)
  const out: Group = { key: lead.label, lead, workers: below.filter((m) => !isSubLead(m.label)) }
  const leads = below.filter((m) => isSubLead(m.label))
  if (leads.length) out.groups = leads.map((s) => groupUnder(members, s))
  return out
}

// The rail's groups (L14): the main Lead with its own workers first, then one group per sub-Lead. A sub-Lead's group
// Leads are inside its group.
export function groups(members: TeamMember[]): Group[] {
  const out: Group[] = [{ key: 'Lead', lead: members.find((m) => m.label === 'Lead'), workers: members.filter((m) => /^W\d+$/.test(m.label)) }]
  for (const s of members.filter((m) => isSubLead(m.label) && !isGroupLead(m.label))) out.push(groupUnder(members, s))
  return out
}

// The computers in a group: its Lead, its workers and everyone in its group Leads' groups.
export function groupSize(g: Group): number {
  return (g.lead ? 1 : 0) + g.workers.length + (g.groups ?? []).reduce((n, s) => n + groupSize(s), 0)
}

// The tabs shown (the mockup): every channel, then the focused member's own chat, and the open tab if it is another.
export function chatTabs(members: TeamMember[], focus: string, tab: string): string[] {
  const out = channels(members)
  for (const x of [focus, tab]) if (x && !out.includes(x) && members.some((m) => m.label === x)) out.push(x)
  return out
}

// Making a computer big opens a chat: its own (a flat team, v2 D18, unchanged) or its channel (a tree).
export function focusView(members: TeamMember[], label: string): TeamViewState {
  return { big: label, tab: isTree(members) ? memberChannel(label) : label, open: true, panel: 'chat' }
}

function proposerOf(p: TeamProposal): string {
  return p.proposer ?? 'Lead'
}

// The proposals a tab shows: a Lead's latest proposal in its own channel and its own tab.
export function proposalsFor(feed: TeamFeed, tab: string): TeamProposal[] {
  const all = feed.proposals ?? (feed.proposal ? [feed.proposal] : [])
  return all.filter((p) => {
    const who = proposerOf(p)
    return tab === who || tab === (who === 'Lead' ? TEAM : `#${who}`)
  })
}

// A tab's messages with each of its proposal cards at the time it was made (v2 timeline, one card per Lead).
export function treeTimeline(feed: TeamFeed, tab: string): TimelineItem[] {
  const items: TimelineItem[] = thread(feed.messages, tab).map((msg) => ({ kind: 'msg', msg }))
  for (const proposal of proposalsFor(feed, tab)) {
    const at = proposal.created_at ? Date.parse(proposal.created_at) : NaN
    const i = items.findIndex((it) => it.kind === 'msg' && it.msg.ts !== null && Date.parse(it.msg.ts) > at)
    items.splice(i === -1 ? items.length : i, 0, { kind: 'proposal', proposal })
  }
  return items
}

export function pinsFor(pins: TeamPin[], tab: string): TeamPin[] {
  if (!isChannel(tab)) return []
  return pins.filter((p) => (p.channel ?? TEAM) === tab)
}

export function channelMembers(members: TeamMember[], channel: string): TeamMember[] {
  return members.filter((m) => inChannel(m, channel))
}

// "2 sub-Leads and 1 worker" as parts the page translates; null for a plain count of workers.
export function proposalCounts(p: TeamProposal): { subs: number; workers: number } {
  const subs = p.workers.filter((w) => w.role === 'lead').length
  return { subs, workers: p.workers.length - subs }
}

// What the Leads in a proposal are called: the main Lead proposes sub-Leads, a sub-Lead proposes group Leads.
export function leadsNamed(p: TeamProposal): 'sub' | 'group' {
  return proposerOf(p) === 'Lead' ? 'sub' : 'group'
}
