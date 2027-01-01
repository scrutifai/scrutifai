// The agent team page's logic (pages/TeamView.tsx, api/routes/teams.py). No i18n or React import, so node --test can
// load this file. Callers translate the strings with t().
import { RECORDING_STRINGS } from './teamRecording.ts'
import type { TeamAdd } from './teamAdd.ts'
import type { TeamLayout, TeamLimits, TeamSetup } from './teamSetup.ts'
import { shortWhen } from './lib/format.ts'

export interface FileCount {
  count: number
  bytes: number
}

export interface TeamMember {
  label: string
  role: 'lead' | 'worker' | string
  run_id: string
  status: string
  activity: 'busy' | 'thinking' | 'waiting' | 'quiet' | string // thinking: the agent's log moves, no tool call yet
  files?: FileCount // the files it saved (after it stopped), hidden ones not counted
  saving?: boolean // the team stopped and this computer is still saving its files
  // It ended without a clean stop (the PC or Docker was closed, its host restarted), and what is saved of it: 'saving'
  // (from its kept folder, now), 'kept' (saved from its kept folder), 'copy' (its last Save files now copy, made at
  // `ts`) or 'none'. Null for any other end.
  lost?: { state: 'saving' | 'kept' | 'copy' | 'none' | string; ts: string | null } | null
  model?: string | null // a model id from TeamFeed.models
  task?: string | null
  job?: string | null // its job title ("QA tester"), from the Lead's proposal or the owner; shown after the label
  agent?: { state: 'none' | 'started' | 'failed' | string; detail?: string | null }
  gpu?: boolean // a GPU computer (G5)
  group?: string | null // the sub-Lead whose group it is in (L1)
  copy?: CopyState | null // its latest Save files now (teamFiles.ts)
  login?: { state: 'ready' | 'shared' | string; site: string } | null // the private login window (loginStep)
  password?: 'pausing' | 'ready' | string | null // the owner paused the recording to type a password (passwordStep)
  recording?: { bytes: number } | null // its screen recording, once it has stopped (teamRecording.ts)
  helpers?: { n: number; text: string }[] // its agent's running subagents: the green squares on its card (teamHelpers.ts)
}

// A member's latest Save files now (docs/superpowers/plans/ws-j-report.md).
export interface CopyState {
  state: 'saving' | 'saved' | 'failed' | string
  ts: string | null
  files?: number
  bytes?: number
  skipped?: number
  error?: string | null
}

// `from` and `to` are a member's label, 'owner', or (as `to`) '#team'.
export interface TeamMessage {
  id: string
  ts: string | null
  from: string
  to: string
  text: string
  files: string[]
  question?: boolean
  mentions?: string[]
  system?: boolean // an owner-block note the page shows as a system line ("The owner pressed Start workers")
}

export interface TeamPin {
  id: number
  text: string
  ts: string | null
  channel?: string // '#team' or a sub-Lead's '#L1' (L9)
}

export interface TeamModel {
  id: string
  name: string
  harness?: string
}

export interface ProposalWorker {
  label: string
  task: string
  model: string | null // null: no model named (a team made over MCP): the owner's agent runs its default
  model_name?: string | null
  gpu?: boolean // the Lead asks for a GPU (G1)
  role?: 'worker' | 'lead' | string // 'lead': a sub-Lead (L4)
  job?: string | null // the job title the Lead gives it ("QA tester")
}

export interface TeamProposal {
  id: string
  status: 'pending' | 'accepted' | 'replaced' | string
  note?: string | null
  created_at: string | null
  workers: ProposalWorker[]
  proposer?: string // 'Lead' or a sub-Lead (L5)
  auto?: boolean // started by the owner's set-up (auto start), not a press
  added?: boolean // started because the owner pressed Add computers (components/team/AddComputers.tsx)
  fit?: { ok: boolean; why: string } // pending under auto start: why it waits for the owner
}

// The v2 fields are optional so the page still works on a feed without them.
export interface TeamFeed {
  id: string
  name: string
  created_at: string | null
  stopped_at: string | null
  members: TeamMember[]
  pins: TeamPin[]
  messages: TeamMessage[]
  models?: TeamModel[]
  proposal?: TeamProposal | null
  seats?: { used: number; max: number }
  watch_url?: string
  subagents?: boolean // the owner's Subagents switch: each Claude Code agent may start up to 2 (teamHelpers.ts)
  gpu?: { used: number; max: number; free: boolean } // whether a worker could get a GPU now (G4)
  proposals?: TeamProposal[] // each Lead's latest (L5)
  layout_text?: string | null
  layout?: TeamLayout | null // the owner's shape (teamSetup.ts)
  setup?: TeamSetup | null // auto start and the allowed models
  limits?: TeamLimits | null // your own PC only: how big a team may be here (ScrutifAI's servers send none)
  repos?: string[] // the open edition: the team's GitHub repositories as owner/name (github.ts)
  login_window?: boolean // whether this server has "Log in to a website" (LoginWindow.tsx). Off when not sent
  away_at?: string | null // when the owner pressed Stepping away, until I'm back (components/team/Away.tsx)
  add?: TeamAdd | null // how many more computers can join now (teamAdd.ts). null once the team has stopped
  idle?: TeamIdle | null // set once nothing happened in the team for the warning time: the page asks (StillThere)
}

// Only where idle teams are stopped (ScrutifAI's servers): whole minutes with no call on any computer of the team, and
// the minutes left until the whole team is stopped. Counted on the server.
export interface TeamIdle {
  minutes: number
  left: number
}

/** The sentence under "Are you still there?". */
export function idleText(idle: TeamIdle): { key: string; vars: Record<string, number> } {
  const vars = { minutes: idle.minutes, left: idle.left }
  if (idle.left <= 1) {
    return { key: 'Nothing has happened in this team for {minutes} minutes. It stops within a minute. Its files are saved.', vars }
  }
  return { key: 'Nothing has happened in this team for {minutes} minutes. It stops in {left} minutes. Its files are saved.', vars }
}

// GET /teams/{id}/files
export interface SharedEntry {
  path: string
  size: number
  mtime: string | null
  dir: boolean
  copy?: boolean // a Save files now copy holds it, so it downloads whatever its size
}

export interface SentFile {
  name: string
  label: string // the computer that holds it (the receiver)
  path: string
}

export interface SentEntry {
  id: string
  from: string
  to: string
  ts: string | null
  files: SentFile[]
}

export interface TeamFiles {
  source: 'live' | 'saved' | string
  shared: SharedEntry[]
  sent: SentEntry[]
}

// GET /teams/{id}/results: the Lead's delivered files (or /home/agent/team/final), each with a signed link.
export interface ResultFile {
  label: string
  path: string
  name: string
  note: string | null
  size: number | null
  image: boolean
  missing: boolean
  url: string | null
  thumb_url: string | null // a small picture the server made (saved pictures only)
}

export interface TeamResults {
  source: 'live' | 'saved' | string
  saving: boolean
  delivered: boolean
  files: ResultFile[]
  zip_url: string | null
}

// GET /teams/{id}/outputs?label=: one computer's saved files.
export interface OutputFile {
  path: string
  size: number
  hidden: boolean
}

export interface MemberOutputs {
  label: string
  saving: boolean
  copy?: boolean // while live: the files of its Save files now copy
  files: OutputFile[]
}

// POST /teams/{id}/links
export type LinkRequest =
  | { kind: 'file'; label: string; path?: string; rel?: string }
  | { kind: 'zip'; scope: string }
  | { kind: 'recording'; label: string } // a stopped computer's screen recording

export const CHANNEL = '#team'
export const OWNER = 'owner'

// Every string the team page shows, for the locale test.
export const TEAM_STRINGS = [
  'Message {name}…',
  'You',
  'Pinned',
  'Hide chat',
  'Show chat',
  'Stop team',
  'Stop the whole team? Every computer stops and its files are saved.',
  // stepping away (Away.tsx)
  'Stepping away',
  "I'm back",
  'Press before you leave the computer. The Lead asks its questions now, and the team carries on even when you do not answer.',
  'The Lead tells you what it decided without you.',
  'The Lead is asking its questions now. Answer what you can before you go. The team carries on either way.',
  'Could not tell the team. Try again.',
  'You added these', // a proposal the owner's Add computers started (teamAdd.ts)
  'Team stopped',
  'No outputs yet',
  '{name} is working',
  'Show {name} big',
  'Loading the team…',
  'Could not send. Try again.',
  'Send',
  'Speak instead of typing',
  'Stop listening',
  // v2
  'Could not load the team. Retrying…',
  'Reconnecting…', // ws-l: the page lost the network, or an agent waits for its internet to come back
  'Live',
  'Stopped',
  '{used} of {max} computers',
  'Every computer has stopped. Its files are saved below and in Files.',
  'These computers stopped suddenly, so their files were not saved here: {names}.',
  'These computers stopped suddenly: {names}. Their files below are the copy from the last Save files now, made {time}.',
  'Computers',
  'Workers appear here after you press Start workers.',
  'Chat',
  'Resize the chat',
  'Files',
  'Back to chat',
  '{n} new',
  'No messages yet.',
  'Show more',
  'Show less',
  'Working',
  'Thinking',
  'Waiting',
  'Idle',
  'Starting',
  'Agent could not start',
  'Agent could not start: {reason}',
  'Proposal from the Lead',
  '1 worker',
  '{n} workers',
  'Replaced',
  'Start workers',
  'Starting…',
  'Started',
  'Could not start the workers. Try again.',
  'Shared folder',
  'Sent between agents',
  'Nothing shared yet.',
  'No files sent between agents yet.',
  'Loading files…',
  'Could not load the files.',
  'The team has stopped. These are the saved files.',
  'Download {name}',
  'Too big to download (over 25 MB)',
  'Over 25 MB',
  'Could not download. Try again.',
  'There are no saved files to download here.',
  'This file is not saved.',
  'Download started. Look in your Downloads folder.',
  // Open folder, on the person's own PC (openFolder.ts SAY, kept equal by a test)
  'Open folder',
  'Open the folder of {name}',
  'Open the folder {name}',
  'Asking this PC…',
  'Looking at the files…',
  'Copying {done} of {total} files',
  'Stop',
  'Stopped. The files copied so far stay in the folder.',
  'Opened. The files are in the folder {folder} of your user folder.',
  'The files are in the folder {folder} of your user folder. ScrutifAI could not open it for you.',
  'Files you changed were kept: {n}. The new copies have a number in their names.',
  'Files that could not be copied: {n}. Press Open folder again.',
  'These are {n} files, {size} in all. Copy them to this PC?',
  'Copy',
  'Close',
  'ScrutifAI on this PC did not answer, so the folder cannot be opened. Start ScrutifAI again, or download the files.',
  'The folder could not be opened. You can download the files.',
  'You can download the files.',
  '1 file',
  '{n} files',
  // after the stop (ws-g)
  'Results',
  'Saving each computer\'s files…',
  'Saving…',
  '{n} files · {size}',
  'Download all results',
  'Download everything',
  'Download all',
  'Download the folder {name}',
  'No results yet. The Lead marks the finished files when the work is done.',
  'Files in the team\'s final folder',
  'Not saved',
  'All files',
  'Show hidden files',
  'Show {n} more',
  'Loading…',
  'Nothing saved.',
  // files in and out of a live team (ws-j, teamFiles.ts)
  'Add files',
  'Add folder',
  'Uploading {name}…',
  'Added to {name}: {names}',
  'Added {n} files to {name}',
  'Failed: {why}',
  'The files are saved in Files.',
  'No running computer to give the files to.',
  'Drop files to give them to {name}',
  'Save files now',
  'Saving the files…',
  'Saved at {time}. Zips and big files download from this copy.',
  'Could not save: {why}',
  "Copy every computer's files now, to download them whole while the team works.",
  'Saved copy',
  // voice mode (ws-n, components/team/VoiceMode.tsx)
  'Voice mode',
  'End voice chat',
  'Voice chat ended because you left this page.',
  'Voice chat ended because nobody was talking.',
  'Voice chat with {name} ended.',
  'Start speaking',
  'To {name}',
  'Sending',
  'Keep talking to add more',
  'Getting ready to listen',
  'Talk to the team. Your message goes when you finish, and replies are read aloud. Your voice stays on this device.',
  'Talk to the team. Your message goes when you finish, and replies are read aloud. Your voice goes to our servers to be turned into text, and we do not keep it.',
  'Your voice goes to our servers to be turned into text. We do not keep it.',
  'Voice chat is full right now. Please type, or try again later.',
  'Send after',
  'You are talking to AI, and the voices you hear are made by AI.',
  'Who made the voices',
  'A short pause',
  'A normal pause',
  'A long pause',
  'I say "send"',
  'Say "send" or press Enter when you are done.',
  'Talk to the team. A pause sends what you said, and replies are read aloud. Your browser sends your voice to its maker to turn it into text.',
  'The microphone is blocked. Allow it in your browser settings.',
  'Voice typing is not working right now. Please type instead.',
  'Workers appear here as they start. A proposal that fits your set-up starts by itself.',
  'Started by your set-up',
  'Auto start left this one for you: it does not fit your set-up. The proposer was told what fits. You can still start it.',
  // a member's job title (components/team/ScreenCard.tsx)
  'Change the job of {name}',
  'A job, such as QA tester',
  'Could not save the job. Try again.',
  // the password pause (components/team/PasswordPause.tsx)
  'Pause recording and enter password',
  'Password entered',
  'Pausing the recording. Do not type your password yet.',
  "Recording paused. The agent's commands are paused too, but a program that is already running could still read what you type. Enter your password, then press Password entered.",
  'Could not pause the recording. Do not type a password. Try again.',
  'Could not start the agent again. The recording is still paused. Try again.',
  'After that, the agent can use the account you signed in to.',
  // the private login window (components/team/LoginWindow.tsx)
  'Log in to a website',
  'Beta: under development',
  'Which website? It opens in a private window, designed to stay hidden from the agent.',
  'Opening a private window. Do not type your password yet.',
  'Private window: {site}',
  'This window is designed to stay hidden from the agent and out of the recording. Sign in, then press Done.',
  'Could not open a private window. Check the address and try again.',
  'That did not work. Press Done or Cancel again.',
  'The agent can now use your account on {site} until the computer stops. The recording shows it from now on.',
  'Open',
  'Cancel',
  'Done',
  'OK',
  // a stopped computer's screen recording (teamRecording.ts, components/team/Recordings.tsx)
  ...RECORDING_STRINGS,
] as const

// #team (POST /teams/{id}/messages) reaches members that are running or that the owner controls (user_control). A
// member tab uses the run's own chat (POST /runs/{id}/messages), which takes running runs only.
// A sub-Lead's channel (#L1) reaches that sub-Lead and its workers (L9).
const CHATTING = ['running', 'user_control']
export function canMessage(members: TeamMember[], tab: string): boolean {
  if (tab === CHANNEL) return members.some((m) => CHATTING.includes(m.status))
  if (tab.startsWith('#')) return members.some((m) => inGroupChannel(m.label, tab) && CHATTING.includes(m.status))
  return members.some((m) => m.label === tab && m.status === 'running')
}

// The channel's Lead and the members right under it (a group Lead's workers are in its own channel, not its sub-Lead's).
function inGroupChannel(label: string, channel: string): boolean {
  const sub = channel.slice(1)
  return label === sub || (label.startsWith(`${sub}·`) && !label.slice(sub.length + 1).includes('·'))
}

// Only team- names: app-wide rules for .lead, .big or .small would otherwise reach the screens.
export function screenClass(isBig: boolean, role: string): string {
  return `team-screen ${isBig ? 'team-big' : 'team-small'}${role === 'lead' ? ' team-lead' : ''}`
}

// #team, each sub-Lead's (and group Lead's) channel (a tree team, L9), then every member.
export function tabs(members: TeamMember[]): string[] {
  const subs = members.filter((m) => /^L\d+(·G\d+)?$/.test(m.label)).map((m) => `#${m.label}`)
  return [CHANNEL, ...subs, ...members.map((m) => m.label)]
}

// A channel (#team, #L1): its posts. A member: its chat with the owner, and its private messages with teammates.
export function thread(messages: TeamMessage[], tab: string): TeamMessage[] {
  if (tab.startsWith('#')) return messages.filter((m) => m.to === tab)
  return messages.filter((m) => !m.to.startsWith('#') && (m.from === tab || m.to === tab))
}

// Addressed to the owner: sent to the owner, an ask_user question, a system line, or the owner's own message. Anything
// else is member-to-member or a team-wide post. The API only puts team labels in `mentions`, so a post cannot name the owner.
export function forOwner(m: TeamMessage): boolean {
  return m.to === OWNER || m.from === OWNER || m.question === true || isSystem(m)
}

// True when the chat view sits at or near the bottom (within `near` px) and so should follow a new message.
export function shouldStick(scrollTop: number, scrollHeight: number, clientHeight: number, near = 80): boolean {
  return scrollHeight - scrollTop - clientHeight <= near
}

// Messages after the last one seen in each tab that are addressed to the owner (never the owner's own).
export function unread(messages: TeamMessage[], members: TeamMember[], seen: Record<string, string | undefined>): Record<string, number> {
  const out: Record<string, number> = {}
  for (const tab of tabs(members)) {
    const list = thread(messages, tab)
    const last = seen[tab]
    const at = last ? list.findIndex((m) => m.id === last) : -1
    out[tab] = list.slice(at + 1).filter((m) => m.from !== OWNER && (m.to === OWNER || m.question === true)).length
  }
  return out
}

// The big computer and the small ones. An unknown big one falls back to the first (the Lead).
export function layout(labels: string[], big: string): { big: string; small: string[] } {
  const b = labels.includes(big) ? big : labels[0]
  return { big: b, small: labels.filter((l) => l !== b) }
}

// A member's job title: one line of at most JOB_MAX characters (the server's api.teams.JOB_MAX).
export const JOB_MAX = 40

// What the owner typed as a job: trimmed, and nothing typed means no job.
export function cleanJob(text: string): string | null {
  return text.trim() || null
}

// A member's name where the page shows it: its label, then its job when it has one ("W1 · QA tester").
export function memberName(label: string, job?: string | null): string {
  const j = job?.trim()
  return j ? `${label} · ${j}` : label
}

// The name of whoever `label` is: a member with its job; a channel, the owner or an unknown label as it is.
export function nameOf(members: TeamMember[] | undefined, label: string): string {
  return memberName(label, members?.find((m) => m.label === label)?.job)
}

// `members`: the sender is shown with its job.
export function arrow(m: TeamMessage, you: string, members?: TeamMember[]): string {
  const name = (who: string) => (who === OWNER ? you : who)
  return `${m.from === OWNER ? you : nameOf(members, m.from)} → ${name(m.to)}`
}

// Busy or thinking: the chat shows their dots.
export function isActive(m: TeamMember): boolean {
  return m.activity === 'busy' || m.activity === 'thinking'
}

export function busyLabels(members: TeamMember[]): string[] {
  return members.filter((m) => m.status === 'running' && isActive(m)).map((m) => m.label)
}

// ---- v2: layout, proposal card, files panel (docs/superpowers/specs/2026-12-19-agent-team-v2-design.md D17-D19) ----

export const SYSTEM = 'system'
export const CHAT_MIN = 280
export const CHAT_DEFAULT = 340
export const CHAT_STEP = 16

// The chat column: 280 px up to half the window.
export function clampChatWidth(w: number, win: number): number {
  return Math.max(CHAT_MIN, Math.min(Math.round(w), Math.floor(win / 2)))
}

export function storedChatWidth(raw: string | null, win: number): number {
  const n = raw === null ? NaN : Number.parseInt(raw, 10)
  return clampChatWidth(Number.isFinite(n) ? n : CHAT_DEFAULT, win)
}

// The chat is docked on the far side, so its width is the distance from the pointer to that side.
export function dragWidth(p: { x: number; left: number; right: number; rtl: boolean; win: number }): number {
  return clampChatWidth(p.rtl ? p.x - p.left : p.right - p.x, p.win)
}

// The edge is a separator: the arrow towards the middle widens the chat. null for any other key.
export function keyWidth(w: number, key: string, rtl: boolean, win: number): number | null {
  const grow = rtl ? 'ArrowRight' : 'ArrowLeft'
  const shrink = rtl ? 'ArrowLeft' : 'ArrowRight'
  if (key === grow) return clampChatWidth(w + CHAT_STEP, win)
  if (key === shrink) return clampChatWidth(w - CHAT_STEP, win)
  if (key === 'Home') return CHAT_MIN
  if (key === 'End') return clampChatWidth(Infinity, win)
  return null
}

export interface TeamViewState {
  big: string // the computer in the middle
  tab: string // the chat tab
  open: boolean // the chat column is shown
  panel: 'chat' | 'files'
}

// D18: making a computer big opens its agent's chat.
export function showBig(label: string): TeamViewState {
  return { big: label, tab: label, open: true, panel: 'chat' }
}

export function chooseTab(v: TeamViewState, tab: string): TeamViewState {
  return { ...v, tab, panel: 'chat' }
}

export function isSystem(m: TeamMessage): boolean {
  return m.from === SYSTEM || m.system === true
}

export type TimelineItem = { kind: 'msg'; msg: TeamMessage } | { kind: 'proposal'; proposal: TeamProposal }

// A tab's messages, with the proposal card in #team and the Lead's tab at the time it was made.
export function timeline(messages: TeamMessage[], tab: string, proposal: TeamProposal | null | undefined): TimelineItem[] {
  const items: TimelineItem[] = thread(messages, tab).map((msg) => ({ kind: 'msg', msg }))
  if (!proposal || (tab !== CHANNEL && tab !== 'Lead')) return items
  const at = proposal.created_at ? Date.parse(proposal.created_at) : NaN
  const i = items.findIndex((it) => it.kind === 'msg' && it.msg.ts !== null && Date.parse(it.msg.ts) > at)
  items.splice(i === -1 ? items.length : i, 0, { kind: 'proposal', proposal })
  return items
}

export function firstLine(text: string): { first: string; more: boolean } {
  const lines = text.trim().split('\n')
  return { first: lines[0].trim(), more: lines.slice(1).some((l) => l.trim() !== '') }
}

// The agent tools a team made over MCP records as its Lead's model (api/routes/mcp.py AGENT_TOOLS), and the Codex and
// Gemini default models (cli/src/harnesses): product names, not translated.
const TOOL_NAMES: Record<string, string> = { claude: 'Claude Code', codex: 'Codex', gemini: 'Gemini CLI' }

// "claude-sonnet-5-5" -> "Sonnet 5.5", "codex" -> "Codex"; any other id stays as it is.
function prettyModel(id: string): string {
  const m = id.match(/^claude-([a-z]+)-(\d+)-(\d+)$/)
  return m ? `${m[1][0].toUpperCase()}${m[1].slice(1)} ${m[2]}.${m[3]}` : (TOOL_NAMES[id] ?? id)
}

export function modelName(id: string | null | undefined, models: TeamModel[] | undefined, proposal: TeamProposal | null | undefined): string | null {
  if (!id) return null
  const known = models?.find((m) => m.id === id)?.name ?? proposal?.workers.find((w) => w.model === id && w.model_name)?.model_name
  return known ?? prettyModel(id)
}

export interface ProposalRow {
  label: string
  model: string | null // null: no model named, so no model chip
  first: string
  full: string
  more: boolean
  job?: string // its job title, when it has one
}

// `members`: once the proposal has started, a row shows the job its member has now (the owner may have changed it).
export function proposalRows(p: TeamProposal, members?: TeamMember[]): ProposalRow[] {
  return p.workers.map((w) => {
    const { first, more } = firstLine(w.task)
    const started = p.status === 'accepted' ? members?.find((m) => m.label === w.label) : undefined
    const job = (started ? started.job : w.job) || undefined
    return { label: w.label, model: w.model_name || (w.model ? prettyModel(w.model) : null), first, full: w.task.trim(), more, ...(job ? { job } : {}) }
  })
}

// null: no button (a replaced proposal shows "Replaced" instead).
export function proposalButton(status: string, pressing: boolean): { text: string; disabled: boolean } | null {
  if (status === 'replaced') return null
  if (status === 'accepted') return { text: 'Started', disabled: true }
  return pressing ? { text: 'Starting…', disabled: true } : { text: 'Start workers', disabled: false }
}

const LIVE = ['running', 'user_control']
const STARTING = ['queued', 'pending', 'starting', 'provisioning']

export function memberState(m: TeamMember): 'Working' | 'Thinking' | 'Waiting' | 'Idle' | 'Starting' | 'Stopped' | 'Reconnecting' {
  if (LIVE.includes(m.status)) {
    // The agent's internet dropped and the launcher waits to start it again (ws-l): shown as Reconnecting…
    if (m.agent?.state === 'reconnecting') return 'Reconnecting'
    if (m.password) return 'Waiting' // stopped for a password: its last call may still count as work
    if (m.activity === 'busy') return 'Working'
    if (m.activity === 'thinking') return 'Thinking'
    return m.activity === 'waiting' ? 'Waiting' : 'Idle'
  }
  return STARTING.includes(m.status) ? 'Starting' : 'Stopped'
}

// "Pause recording and enter password" on the big computer (components/team/PasswordPause.tsx). `pressed` is the press
// the feed does not show yet. offer: the button. pausing: the recording may still run. ready: it has stopped, type now.
// resuming: Password entered was pressed. off: no button (not running, or controlled without a pause).
export type PasswordStep = 'off' | 'offer' | 'pausing' | 'ready' | 'resuming'
export type PasswordPress = 'pause' | 'back' | null

export function passwordStep(m: TeamMember, pressed: PasswordPress): PasswordStep {
  if (m.status === 'running') return pressed === 'pause' ? 'pausing' : 'offer'
  if (m.status !== 'user_control') return 'off'
  if (m.password === 'pausing') return 'pausing'
  if (m.password !== 'ready') return 'off'
  return pressed === 'back' ? 'resuming' : 'ready'
}

// "Log in to a website" on the big computer (components/team/LoginWindow.tsx), read the same way. offer: the button.
// opening: the private window is not there yet, so the screen is still the agent's. ready: the private window is up.
// closing: Done or Cancel was pressed. off: no button (not running, or the owner paused the recording).
export type LoginStep = 'off' | 'offer' | 'opening' | 'ready' | 'closing'
export type LoginPress = 'open' | 'done' | 'cancel' | null

export function loginStep(m: TeamMember, pressed: LoginPress): LoginStep {
  if (!LIVE.includes(m.status)) return 'off'
  if (m.login?.state === 'ready') return pressed === 'done' || pressed === 'cancel' ? 'closing' : 'ready'
  if (m.status !== 'running') return 'off'
  return pressed === 'open' ? 'opening' : 'offer'
}

// Whether the big screen takes the owner's mouse and keys. Never while the recording may still run after the press.
export function ownerCanType(step: PasswordStep): boolean {
  return step === 'offer' || step === 'ready'
}

// Failed reads of the team in a row after which the page says it is reconnecting (one miss is a blip).
export const OFFLINE_AFTER = 2

// The line the team page shows while it cannot read the team (the network dropped), or null.
export function offlineLine(misses: number): string | null {
  return misses >= OFFLINE_AFTER ? 'Reconnecting…' : null
}

// The reason an agent could not start ('' when none was given), or null when it did not fail.
export function agentProblem(m: TeamMember): string | null {
  return m.agent?.state === 'failed' ? (m.agent.detail ?? '') : null
}

export interface FileNode {
  name: string
  path: string
  dir: boolean
  size: number // a folder: every file below it
  files: number // a folder: how many files are below it
  mtime: string | null
  children: FileNode[]
}

// The shared folder (/home/agent/team live, team/... in the saved outputs) as a tree.
export function filesTree(entries: SharedEntry[]): FileNode[] {
  return buildTree(entries, (p) => p.replace(/^\/home\/agent\/team(\/|$)/, '').replace(/^team(\/|$)/, ''))
}

// `rel` gives the part of a path the tree shows; the rest stays in front of each node's path.
function buildTree(entries: SharedEntry[], rel: (p: string) => string): FileNode[] {
  const root: FileNode = { name: '', path: '', dir: true, size: 0, files: 0, mtime: null, children: [] }
  const prefix = (p: string) => p.slice(0, p.length - rel(p).length)
  for (const e of entries) {
    const parts = rel(e.path).split('/').filter(Boolean)
    if (parts.length === 0) continue
    let at = root
    let path = prefix(e.path).replace(/\/$/, '')
    parts.forEach((name, i) => {
      path = path ? `${path}/${name}` : name
      const last = i === parts.length - 1
      let node = at.children.find((c) => c.name === name)
      if (!node) {
        node = { name, path, dir: !last || e.dir, size: 0, files: 0, mtime: null, children: [] }
        at.children.push(node)
      }
      if (last) {
        node.dir = e.dir
        node.mtime = e.mtime
        if (!e.dir) node.size = e.size
      }
      at = node
    })
  }
  const finish = (n: FileNode): void => {
    n.children.forEach(finish)
    n.children.sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name) : a.dir ? -1 : 1))
    if (n.dir) {
      n.size = n.children.reduce((s, c) => s + c.size, 0)
      n.files = n.children.reduce((s, c) => s + (c.dir ? c.files : 1), 0)
    }
  }
  finish(root)
  return root.children
}

export function formatSize(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB']
  let n = bytes
  let u = 0
  while (n >= 1024 && u < units.length - 1) {
    n /= 1024
    u += 1
  }
  const shown = u === 0 || n >= 10 ? String(Math.round(n)) : String(Math.round(n * 10) / 10)
  return `${shown} ${units[u]}`
}

export function newestFirst<T extends { ts: string | null }>(list: T[]): T[] {
  const at = (x: T) => (x.ts ? Date.parse(x.ts) : -Infinity)
  return [...list].sort((a, b) => at(b) - at(a))
}

// The shared folder is the same on every computer: read it through one that runs (the server uses the saved outputs
// once the team has stopped).
export function sharedLabel(members: TeamMember[]): string {
  return members.find((m) => LIVE.includes(m.status))?.label ?? 'Lead'
}

export function downloadPath(team: string, label: string, path: string): string {
  return `/teams/${team}/files/download?${new URLSearchParams({ label, path }).toString()}`
}

// ---- after the team stops (docs/superpowers/plans/ws-g-report.md) ----

const LIVE_STATUSES = ['queued', 'starting', 'running', 'user_control', 'credit_hold', 'saving', 'finishing']

// How often the page asks for the feed: often while the team works, less while computers save their files, and never
// again once everything is saved (nothing changes after that).
export function feedPollMs(feed: TeamFeed): number | null {
  if (feed.stopped_at === null) return 2000
  return feed.members.some((m) => m.saving || LIVE_STATUSES.includes(m.status)) ? 3000 : null
}

export function savingLabels(feed: TeamFeed): string[] {
  return feed.stopped_at === null ? [] : feed.members.filter((m) => m.saving).map((m) => m.label)
}

// ---- a stopped team: what the page says about its files ----

export const ALL_SAVED = 'Every computer has stopped. Its files are saved below and in Files.'
export const LOST_NOT_SAVED = 'These computers stopped suddenly, so their files were not saved here: {names}.'
export const LOST_FROM_COPY =
  'These computers stopped suddenly: {names}. Their files below are the copy from the last Save files now, made {time}.'

// The computers that ended without a clean stop and whose own last files are not what is saved: nothing of them is
// saved, or only an older copy.
export function lostLabels(members: TeamMember[]): string[] {
  return members.filter((m) => m.lost?.state === 'none' || m.lost?.state === 'copy').map((m) => m.label)
}

// What a stopped team's page says about its files, one line each. It says "saved" only when that is so: a computer
// that stopped suddenly (the PC or Docker was closed) saved nothing then. Its files are saved from its kept folder
// when there is one (then they are saved like any other), or its last Save files now copy stands for them, and the
// page says which copy and from when (the oldest one, when several computers have one). `when`: how a time is shown.
export function stoppedLines(
  members: TeamMember[], when: (iso: string) => string = shortWhen,
): { key: string; vars?: Record<string, string> }[] {
  const none = members.filter((m) => m.lost?.state === 'none')
  const copy = members.filter((m) => m.lost?.state === 'copy')
  if (none.length === 0 && copy.length === 0) return [{ key: ALL_SAVED }]
  const lines: { key: string; vars?: Record<string, string> }[] = []
  if (none.length > 0) lines.push({ key: LOST_NOT_SAVED, vars: { names: none.map((m) => m.label).join(', ') } })
  if (copy.length > 0) {
    const times = copy.map((m) => m.lost?.ts).filter((ts): ts is string => typeof ts === 'string').sort()
    lines.push({
      key: LOST_FROM_COPY,
      vars: { names: copy.map((m) => m.label).join(', '), time: times.length > 0 ? when(times[0]) : '?' },
    })
  }
  return lines
}

// Whether anything is saved to download as one zip: "Download everything" shows only then.
export function anySaved(members: TeamMember[]): boolean {
  return members.some((m) => (m.files?.count ?? 0) > 0)
}

export function sameJson(a: unknown, b: unknown): boolean {
  return a !== null && a !== undefined && JSON.stringify(a) === JSON.stringify(b)
}

// As the server's api.teams.hidden_file: lock files, Blender and editor backups, swap files and Python caches.
export function hiddenFile(path: string): boolean {
  const parts = path.split('/')
  const name = parts[parts.length - 1]
  return (
    name.startsWith('.~lock') ||
    /(#|~|\.swp|\.pyc)$/.test(name) ||
    name === '.DS_Store' ||
    /\.blend\d+$/.test(name) ||
    parts.slice(0, -1).includes('__pycache__')
  )
}

// A computer's saved files as a tree of folders (paths as saved, e.g. team/renders/f1.png).
export function outputTree(files: OutputFile[], showHidden: boolean): FileNode[] {
  const shown = files.filter((f) => showHidden || !f.hidden)
  return buildTree(
    shown.map((f) => ({ path: f.path, size: f.size, mtime: null, dir: false })),
    (p) => p,
  )
}

export const ROWS_STEP = 100

export function shownRows<T>(list: T[], limit: number): { rows: T[]; more: number } {
  return { rows: list.slice(0, limit), more: Math.max(list.length - limit, 0) }
}

export function zipScope(label: string, folder?: string): string {
  return folder ? `${label}/${folder}` : label
}

export function totalUnread(counts: Record<string, number>): number {
  return Object.values(counts).reduce((s, n) => s + n, 0)
}
