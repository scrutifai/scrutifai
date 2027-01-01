// The team launcher (v2 D12-D16) in Node: makes the team, starts the Lead's agent on this computer, then watches the
// team and starts an agent for every new worker computer. Agents run only here, with the user's own tools and logins
// (anti-goal A7: the server never starts agents).
//
// Files: ~/.scrutifai/teams/<id>/ holds what carries the token (MCP configs) plus prompts, launch lines and pids.json;
// the agents may not read it. ./.scrutifai/team-<id>/ holds the agents' logs and out/, the one folder they may write.
// A team started from the app (`hosted`) has no folder of the user's to work in: its logs are in
// ~/.scrutifai/teams/<id>/logs, and its out/ is ~/scrutifai-teams/team-<id>/out, outside the folder closed to agents.
//
// Stopping. pids.json lists the agents, and the launcher's own process when it is a `team` command in a window of
// its own. A launcher that runs inside the helper (`hosted`) is never listed: `stop` ends what is listed, and the
// helper is `scrutifai up` itself. `stop` and `down` leave the file `stop-asked` in the team's folder before they end
// its agents: a launcher that still runs then ends for that team, and says nothing went wrong with the agents.
// Each entry of pids.json says when ScrutifAI started that program. `stop` and `down` end a number only while the
// program that has it now was started then (procs.ts): a file outlives a crash and a restart, and the system gives
// the numbers of ended programs to new ones. `scrutifai up` and the program that runs the stop are never ended.
import { spawnSync, type ChildProcess } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, extname, join, parse, resolve } from 'node:path';
import { apiClient, ApiError, type Api } from './api.ts';
import { activePlace, loadConfig, mcpUrl, noSignIn, placeOfApi, saveTeamPlace, scrutifaiDir, signInAdvice, teamPlace, upLock, type PlaceName } from './config.ts';
import { shellArg } from './connect/targets.ts';
import { childEnv, system32, type Ctx } from './env.ts';
import { ensurePinnedTools } from './agents/tools.ts';
import { isModelId, isTeamId } from './agents/validate.ts';
import { sameStart, SELF_STARTED, startTimes } from './procs.ts';
import { detectHarnesses, HARNESSES, memberKey, modelsOf, spawnAgent, writePlanFiles, type Found, type LaunchPlan, type MemberSetup, type Model } from './harnesses/index.ts';
import { buildPrompt, DEEP_LEAD, groupLeadsNote, helpersNote, leadOf, noTaskYet, startingNote, withFiles } from './prompts.ts';
import { HelperLog, forReport } from './agents/helper-log.ts';
import { againPlan, CONTINUE_NOTE, CONTINUE_RESUME, saveMember, type AgentsAgain } from './continue.ts';
import {
  backoffMs, classifyExit, CrashCounter, DEFAULT_POLICY, lastError, logToRead, probeUrl, probeUrlOf, RESTART_NOTE, RESUME_PROMPT,
  resumeArgs, sessionIdOf, wait, WAKE_NOTE, WAKE_PROMPT, type ExitVerdict, type ReconnectPolicy,
} from './reconnect.ts';

const ENDED = new Set(['failed', 'done', 'rating_pending', 'stopped', 'cancelled']);
/** How often at most the launcher tells ScrutifAI an agent's log moved (it is thinking, not idle). */
export const THINKING_REPORT_MS = 20_000;

interface Member {
  label: string; role: string; run_id: string; status: string;
  model?: string | null; task?: string | null; agent?: { state: string; detail: string | null } | null;
  /** When its oldest message was sent that its agent has not had. Absent from an older server. */
  unread_since?: string | null;
  /** The owner's files on its computer, in the server's words for its agent (which files, and where). */
  files_note?: string | null;
}
interface Feed {
  id: string; name: string; stopped_at: string | null; watch_url?: string; url?: string; task?: string | null;
  models?: Model[]; members: Member[]; layout_text?: string | null; setup?: { auto_start: boolean } | null;
  layout?: { group_leads?: number } | null;
  /** The owner's Subagents switch: a Claude Code member that starts now may start up to 2 subagents of its own. */
  subagents?: boolean;
}

/** The team shape the owner asks for: sub-Leads, workers per sub-Lead, the Lead's own workers, one GPU worker. The
 *  experimental third level (ScrutifAI on your own PC only): group Leads per sub-Lead, and workers per group Lead. */
export interface Layout {
  sub_leads: number; workers_each: number; lead_workers: number; gpu?: boolean; group_leads?: number; group_workers?: number;
}

/** `--layout 3x3` (3 sub-Leads with 3 workers each), `2x2+1` (and 1 worker of the Lead's own), `0x0+3`. Experimental:
 *  `2x1x2x3` (each of the 2 sub-Leads also has 2 group Leads with 3 workers each), `3x3x3x3+3` (the full 52). */
export function parseLayout(text: string): Layout {
  const m = text.trim().match(/^([0-3])x([0-3])(?:x([0-3])x([0-3]))?(?:\+([0-3]))?$/i);
  if (!m) {
    throw new Error('--layout is <sub-Leads>x<workers each>[+<Lead\'s own workers>], each 0 to 3, like 3x3 or 2x2+1. '
      + 'Experimental, on your own PC: <sub-Leads>x<workers each>x<group Leads each>x<workers per group Lead>, like 2x1x2x3');
  }
  const layout: Layout = { sub_leads: Number(m[1]), workers_each: Number(m[2]), lead_workers: Number(m[5] ?? 0) };
  const groupLeads = Number(m[3] ?? 0);
  const groupWorkers = Number(m[4] ?? 0);
  if (groupLeads && !layout.sub_leads) throw new Error('--layout: group Leads need at least 1 sub-Lead, like 1x0x2x2');
  if (groupWorkers && !groupLeads) throw new Error('--layout: workers of a group Lead need at least 1 group Lead, like 1x0x2x2');
  return groupLeads ? { ...layout, group_leads: groupLeads, group_workers: groupWorkers } : layout;
}

/** Where a team runs: a ScrutifAI server's addresses and the token its agents use (contract C4's place). */
export interface Conn { api: string; web: string; token: string }
/** The tool and model the owner chose for one member (the app's Start a team form). */
export interface MemberChoice { label: string; tool: string; model: string }

export interface TeamOpts {
  task?: string; name?: string; workers?: number; attach?: string; noAgents?: boolean; model?: string; gpu?: boolean;
  layout?: Layout;
  /** The place to run on, instead of the saved sign-in (~/.scrutifai/config.json). */
  conn?: Conn;
  /** The tool and model of named members (Lead, W1, ...). Members not named here get theirs as before. */
  members?: MemberChoice[];
  /** Called once the team exists, before its agents start. */
  onCreated?: (team: { id: string; watchUrl: string }) => void;
  /** With `attach`: the team was stopped and started again (team saving). Every member's agent is started again,
   *  the Lead's too: resumed where its tool can, else fresh with a note of what happened (continue.ts). */
  continued?: boolean;
  /** With `continued`: called once, when the agents were started again. */
  onAgents?: (agents: AgentsAgain) => void;
  /** False: do not open the watch link in the browser (the app that asked is already open). */
  open?: boolean;
  /** The launcher runs inside the helper (the app's Start a team form), not in a window of its own: its process is
   *  never saved as something `stop` may end, and its logs go to ScrutifAI's own folder, not the folder ScrutifAI
   *  was started in. */
  hosted?: boolean;
  /** With a layout: proposals that fit it start without a press (default true; --no-auto-start). */
  autoStart?: boolean;
  /** The team's Subagents switch is on from the start (--subagents): the Lead starts before the owner sees the page. */
  subagents?: boolean;
  /** Paths in the owner's Files that the Lead's computer starts with (the app's Start a team form). */
  files?: string[];
  pollMs?: number; startTimeoutMs?: number; signal?: AbortSignal;
  /** Recovery from internet drops (reconnect.ts): timings, and the network probe (tests pass fakes). */
  reconnect?: Partial<ReconnectPolicy>; probe?: (url: string) => Promise<boolean>;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export function isAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
}

export function killTree(pid: number): void {
  if (!isAlive(pid)) return;
  if (process.platform === 'win32') {
    // By its full path: Windows looks for a bare `taskkill` in the folder ScrutifAI was started in first.
    spawnSync(system32('taskkill.exe'), ['/T', '/F', '/PID', String(pid)], { stdio: 'ignore', windowsHide: true, env: childEnv(process.env) });
  } else {
    try { process.kill(-pid, 'SIGTERM'); } catch { try { process.kill(pid, 'SIGTERM'); } catch { /* gone */ } }
  }
}

function requireToken(ctx: Ctx, conn?: Conn): { api: Api; token: string; cfg: Conn | ReturnType<typeof loadConfig> } {
  if (conn) return { api: apiClient(conn.api, conn.token), token: conn.token, cfg: conn };
  const cfg = loadConfig(ctx);
  if (!cfg.token) throw new Error(noSignIn(activePlace(ctx)));
  return { api: apiClient(cfg.api, cfg.token, signInAdvice(activePlace(ctx))), token: cfg.token, cfg };
}

const BAD_TEAM_ID = 'ScrutifAI gave this team an id that cannot be used on this PC. Nothing was started here.';

function teamDirs(ctx: Ctx, teamId: string, hosted = false) {
  // The id becomes a folder name: only the shape ScrutifAI gives (O-5). Checked here, before any path is made.
  if (!isTeamId(teamId)) throw new Error('That is not a team id. A team id looks like 123e4567-e89b-12d3-a456-426614174000.');
  const priv = join(scrutifaiDir(ctx), 'teams', teamId);
  // Started from the app: the folder ScrutifAI was started in is not the team's. The logs are kept with the team's
  // private files. The folder the agents work in and write to cannot be there (~/.scrutifai is closed to them, and
  // for Claude Code a closed folder wins over an open one inside it): it is the team's own folder in the home folder.
  if (hosted) {
    const own = join(ctx.home, 'scrutifai-teams', `team-${teamId}`);
    return { priv, logs: join(priv, 'logs'), out: join(own, 'out'), work: own };
  }
  // The agents may read their working folder. Run from the home folder or a drive root, that would be everything (and
  // ~/.scrutifai is closed to them), so the team gets its own folder ~/scrutifai-teams/team-<id> and works in it.
  const broad = resolve(ctx.cwd) === resolve(ctx.home) || resolve(ctx.cwd) === parse(resolve(ctx.cwd)).root;
  const logs = broad ? join(ctx.home, 'scrutifai-teams', `team-${teamId}`) : join(ctx.cwd, '.scrutifai', `team-${teamId}`);
  return { priv, logs, out: join(logs, 'out'), work: broad ? logs : ctx.cwd };
}

/** What it takes to start a member's agent again after a drop. */
interface AgentSpec {
  member: Member; harness: string; plan: LaunchPlan; fake: boolean; prompt: string; promptFile: string; log: string; err: string;
}
/** A run of drops: since when, and the relaunches in it. Ends once a relaunched agent stays up for stableMs. */
interface Trouble { since: number; relaunches: number; crashes: CrashCounter }
interface AgentEntry {
  child: ChildProcess; pid: number; exited: number | null; reported: boolean; log: string; logSize: number; lastBeat: number;
  spec?: AgentSpec; startedAt: number; recovering: boolean; trouble?: Trouble;
  /** Its running subagents, read from its log from `helperAt` on (the log's size when this agent started: the log
   *  is added to, never emptied). `helpersSaid`: ScrutifAI may still show some, so an empty list is said once. */
  helpers: HelperLog; helperAt: number; helpersSaid: boolean;
  /** It ended by itself with no error (it stopped waiting for messages): a new message starts it again. */
  ended?: boolean;
  /** It was started for a message: `since` names the message, `tries` counts the starts for it. */
  woken?: { since: string; tries: number };
}

/** The most of a log read in one go for its subagent lines: the rest is read at the next look. */
const HELPER_READ_MAX = 8 * 1024 * 1024;

function readBytes(file: string, from: number, to: number): Buffer {
  const buf = Buffer.alloc(to - from);
  const fd = openSync(file, 'r');
  try { return buf.subarray(0, readSync(fd, buf, 0, buf.length, from)); } finally { closeSync(fd); }
}

/** An answer from ScrutifAI's API that is a real 401 or 404 (JSON from the API, not a captive portal's page). */
const isGone = (e: unknown) => e instanceof ApiError && (e.status === 404 || e.status === 401) && !!e.body && typeof e.body === 'object';
/** A team feed, not some other page that answered (a captive portal during a Wi-Fi drop). */
const isFeed = (f: unknown): f is Feed => !!f && typeof f === 'object' && Array.isArray((f as Feed).members);

/** One program this PC runs for a team. `at`: when ScrutifAI started it (ms since 1970), written down right after
 *  the start. A number alone says nothing later: the system gives the numbers of ended programs to new ones (H-1). */
interface PidEntry { label: string; pid: number; at?: number; log?: string }
function readPids(file: string): PidEntry[] {
  try {
    const v: unknown = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : [];
    if (!Array.isArray(v)) return [];
    return v.filter((p) => p && typeof p.label === 'string' && Number.isInteger(p.pid) && p.pid > 0).map((p) => {
      const e: PidEntry = { label: p.label, pid: p.pid };
      if (Number.isInteger(p.at) && p.at > 0) e.at = p.at; // a file from an older version has none
      if (typeof p.log === 'string') e.log = p.log;
      return e;
    });
  } catch { return []; }
}

/** `stop` and `down` leave this file in a team's private folder before they end its agents. */
const STOP_ASKED = 'stop-asked';

/** The process of `scrutifai up`, when its window is open (0: none). `stop` must never end it. */
function upPid(ctx: Ctx): number {
  try { const pid = Number(readFileSync(upLock(ctx), 'utf8').trim()); return Number.isInteger(pid) && pid > 0 ? pid : 0; } catch { return 0; }
}

function joinLine(file: string, args: string[]): string {
  return [basename(file, extname(file)), ...args].map(shellArg).join(' ');
}

export const MAX_TEAM_MODELS = 20;

/** A named model on this computer: its exact id, its exact name ("Sonnet 5.5"), or a family word of letters only
 *  ("sonnet", "codex") that fits exactly one connected model's id. Names are not searched for words: "Codex (default
 *  model)" must not answer to "default" or "model". A word with digits ("gpt-5") must match exactly, since "gpt-5" is
 *  not "gpt-5-codex". Undefined when nothing fits, or more than one does. */
export function resolveModel(name: string, models: Model[]): Model | undefined {
  const n = name.trim().toLowerCase();
  const exact = models.find((m) => m.id.toLowerCase() === n) ?? models.find((m) => m.name.toLowerCase() === n);
  if (exact || !/^[a-z]+$/.test(n)) return exact;
  const word = new RegExp(`(^|[^a-z])${n}([^a-z]|$)`);
  const hits = models.filter((m) => word.test(m.id.toLowerCase()));
  return hits.length === 1 ? hits[0] : undefined;
}

const modelList = (models: Model[]) => models.map((m) => `- ${m.id} (${m.name}, runs with ${m.harness})`).join('\n');

class Launcher {
  readonly agents = new Map<string, AgentEntry>();
  readonly handled = new Set<string>();
  /** Recoveries under way (tests wait for them). */
  readonly recoveries = new Set<Promise<void>>();
  private readonly stopping = new AbortController();
  private readonly policy: ReconnectPolicy;
  private readonly probe: (url: string) => Promise<boolean>;
  private readonly dirs: ReturnType<typeof teamDirs>;
  private readonly pidFile: string;
  private readonly ctx: Ctx;
  private readonly api: Api;
  private readonly token: string;
  private readonly mcp: string;
  private readonly found: Found[];
  private readonly models: Model[];
  private readonly noAgents: boolean;
  private readonly hosted: boolean;
  private readonly leadModel?: string;
  private readonly choices: Map<string, MemberChoice>;

  constructor(ctx: Ctx, api: Api, token: string, mcp: string, teamId: string, found: Found[], models: Model[],
    o: { noAgents: boolean; leadModel?: string; members?: MemberChoice[]; reconnect?: Partial<ReconnectPolicy>;
      probe?: (url: string) => Promise<boolean>; hosted?: boolean; apiUrl: string }) {
    this.ctx = ctx; this.api = api; this.token = token; this.mcp = mcp; this.found = found; this.models = models;
    this.noAgents = o.noAgents; this.leadModel = o.leadModel; this.hosted = Boolean(o.hosted);
    this.choices = new Map((o.members ?? []).map((c) => [c.label, c]));
    this.policy = { ...DEFAULT_POLICY, ...(o.reconnect ?? {}) };
    this.probe = o.probe ?? ((url) => probeUrl(url));
    this.dirs = teamDirs(ctx, teamId, this.hosted);
    this.pidFile = join(this.dirs.priv, 'pids.json');
    mkdirSync(this.dirs.priv, { recursive: true });
    mkdirSync(this.dirs.out, { recursive: true });
    // A stop asked for before this launcher started was for the one before it.
    try { unlinkSync(join(this.dirs.priv, STOP_ASKED)); } catch { /* none */ }
    // stop, worker and --attach find the team's place without --place, and `down` knows this PC's own teams by it.
    // A team at another address than the place's own (SCRUTIFAI_API) gets no mark.
    saveTeamPlace(ctx, teamId, placeOfApi(ctx, o.apiUrl));
  }

  private report(teamId: string, label: string, state: 'started' | 'failed' | 'reconnecting', detail: string | null,
    model?: Model): Promise<void> {
    return this.api.post(`/teams/${teamId}/agents`, { label, state, detail, ...(model ? { model } : {}) }).then(
      () => undefined,
      (e) => { this.ctx.out(`  (could not tell ScrutifAI about ${label}'s agent: ${(e as Error).message})`); },
    );
  }

  /** `stop` or `down` ran for this team on this PC, in another window: its agents are ended, and it is over here. */
  stopAsked(): boolean { return existsSync(join(this.dirs.priv, STOP_ASKED)); }

  private savePids(): void {
    // Inside the helper this process is `scrutifai up` (or `scrutifai helper`) itself: never one for `stop` to end.
    const list: PidEntry[] = this.hosted ? [] : [{ label: 'launcher', pid: process.pid, at: SELF_STARTED }];
    for (const [label, a] of this.agents) {
      if (a.exited === null) list.push({ label, pid: a.pid, at: a.startedAt, log: join(this.dirs.logs, `${memberKey(label)}.jsonl`) });
    }
    writeFileSync(this.pidFile, JSON.stringify(list, null, 2) + '\n', 'utf8');
  }

  /** Pick the model and tool for a member. The owner's choice for it wins (the app's form). Else Lead: --model, else
   *  the first connected model. Worker: its model, as resolveModel finds it here, or the reason it cannot run (never
   *  another model in its place). A worker with no model runs workerDefault. */
  private choose(m: Member, feed: Feed): { model: string; entry?: Model; found?: Found; why?: string } {
    const chosen = this.choices.get(m.label);
    if (chosen) {
      const found = this.found.find((f) => f.harness.id === chosen.tool);
      const name = HARNESSES.find((h) => h.id === chosen.tool)?.name ?? chosen.tool;
      return found ? { model: chosen.model, found } : { model: chosen.model, why: `${name} is not installed on the launcher's computer` };
    }
    if (!this.models.length) return { model: '', why: 'no agent tool (Claude Code, Codex, Gemini CLI) is installed on the launcher\'s computer' };
    let entry: Model | undefined;
    if (m.role === 'lead') {
      const id = this.leadModel ?? this.models[0].id;
      entry = this.models.find((x) => x.id === id);
      if (!entry) return { model: id, why: `the model ${id} is not connected on the launcher's computer` };
    } else if (m.model) {
      entry = resolveModel(m.model, this.models);
      if (!entry) {
        return { model: m.model, why: `the model ${m.model} is not connected on the launcher's computer (connected: ${this.models.map((x) => x.id).join(', ')})` };
      }
    } else {
      const d = this.workerDefault(feed);
      if (!d.entry) return { model: '', why: d.why };
      entry = d.entry;
    }
    const found = this.found.find((f) => f.harness.id === entry.harness);
    if (!found) return { model: entry.id, why: `${entry.harness} is not installed on the launcher's computer` };
    return { model: entry.id, entry, found };
  }

  /** A worker with no model: --model; else the Lead's model when it is connected here (a team the CLI made); else the
   *  first model of the Lead's agent tool (a team made over MCP records the caller's tool, claude, codex or gemini, as
   *  the Lead's model); else the one agent tool installed here. With several tools and no hint it says so, rather than
   *  pick one by the order the tools are listed in. */
  private workerDefault(feed: Feed): { entry?: Model; why: string } {
    const ids = this.models.map((x) => x.id).join(', ');
    if (this.leadModel) return { entry: this.models.find((x) => x.id === this.leadModel), why: `the model ${this.leadModel} is not connected here` };
    const hint = feed.members.find((x) => x.role === 'lead')?.model;
    if (hint) {
      const own = this.models.find((x) => x.id === hint);
      if (own) return { entry: own, why: '' };
      const harness = HARNESSES.find((h) => h.id === hint);
      if (harness) {
        const first = this.models.find((x) => x.harness === hint);
        return first ? { entry: first, why: '' }
          : { why: `the worker names no model and the Lead runs ${harness.name}, which is not installed on the launcher's computer (connected: ${ids})` };
      }
    }
    const tools = new Set(this.models.map((x) => x.harness));
    if (tools.size === 1) return { entry: this.models[0], why: '' };
    return { why: `the worker names no model and the team does not say which agent tool its Lead runs: start the launcher with --model <id> (connected: ${ids})` };
  }

  /** Start a member's agent. `again`: its team was stopped and started again, so it resumes its session where its
   *  tool can. Says how it went: `resumed`, `fresh` (a new session), or `none` (not started; the reason was said). */
  async start(feed: Feed, m: Member, watchUrl: string, again = false): Promise<'resumed' | 'fresh' | 'none'> {
    this.handled.add(m.label);
    const key = memberKey(m.label);
    let pick = this.choose(m, feed);
    // The model becomes an argument of the tool: a name that is not plain never starts an agent, whoever asked.
    if (pick.found && !isModelId(pick.model)) pick = { model: pick.model, why: 'that model name cannot be used' };
    if (!pick.found) {
      this.ctx.out(`${m.label}: agent not started: ${pick.why}`);
      if (!this.noAgents) await this.report(feed.id, m.label, 'failed', pick.why ?? 'unknown');
      return 'none';
    }
    const setup: MemberSetup = {
      label: m.label, runId: m.run_id, mcpUrl: this.mcp, token: this.token, model: pick.model,
      privDir: this.dirs.priv, workDir: this.dirs.work, outDir: this.dirs.out, denyDirs: [scrutifaiDir(this.ctx)],
      subagents: feed.subagents === true,
    };
    let plan: LaunchPlan;
    try {
      plan = pick.found.harness.plan(this.ctx, pick.found.exe, setup);
    } catch (e) {
      // The tool cannot be set up for this member (opencode: a provider nobody connected).
      const why = (e as Error).message;
      this.ctx.out(`${m.label}: agent not started: ${why}`);
      if (!this.noAgents) await this.report(feed.id, m.label, 'failed', why);
      return 'none';
    }
    const workers = feed.members.filter((x) => x.role === 'worker').map((x) => x.label);
    const brief = feed.task ?? '';
    const role = m.role === 'lead' ? 'lead' : m.role === 'sublead' ? 'sublead' : 'worker';
    // A Lead below the main Lead talks in its own channel; a worker in its Lead's.
    const group = role === 'sublead' ? m.label : leadOf(m.label);
    const deep = Boolean(feed.layout?.group_leads);
    const prompt = buildPrompt(role, {
      LABEL: m.label, RUN_ID: m.run_id, TEAM_NAME: feed.name, TEAM_ID: feed.id,
      TEAM_LIST: feed.members.map((x) => `- ${x.label} (${x.role}), run ${x.run_id}`).join('\n'),
      TEAM_URL: watchUrl, WORKERS: workers.length ? workers.join(', ') : 'none',
      // The owner's files on this member's computer are named after its brief or task, in its first prompt.
      BRIEF: role === 'lead' ? withFiles(brief, m.files_note) : brief,
      TASK: withFiles(m.task ?? (role === 'worker' ? noTaskYet(brief) : brief), role === 'lead' ? null : m.files_note), MODELS: modelList(this.models),
      CHANNEL: group ? `#${group}` : '#team', LEADER: group ?? 'Lead',
      DEEP: deep ? DEEP_LEAD : '', GROUPS: deep && role === 'sublead' ? groupLeadsNote(m.label) : '',
      STARTING: startingNote(feed.setup, feed.layout_text),
      // Only where the member really has the helper type: a Claude Code agent, and not with the owner's own switch.
      HELPERS: helpersNote(setup.subagents === true && pick.found.harness.id === 'claude' && this.ctx.env.SCRUTIFAI_CLAUDE_MULTIAGENT !== '1'),
      LAYOUT: feed.layout_text ? `The owner asked for this layout: ${feed.layout_text}. Propose exactly that, and more only when the owner asks for more.`
        : 'The owner named no layout: choose the shape the work needs (most work needs no sub-Leads).',
    });
    writePlanFiles(plan);
    const promptFile = join(this.dirs.priv, `prompt-${key}.md`);
    writeFileSync(promptFile, prompt, 'utf8');
    mkdirSync(this.dirs.logs, { recursive: true });
    const log = join(this.dirs.logs, `${key}.jsonl`);
    const err = join(this.dirs.logs, `${key}.err.log`);
    const envPart = Object.keys(plan.env).map((k) => `${k}=<set> `).join('');
    writeFileSync(join(this.dirs.priv, `launch-${key}.txt`),
      `${envPart}${joinLine(plan.file, plan.args)} < "${promptFile}" > "${log}" 2> "${err}"   (working folder: ${plan.cwd})\n`, 'utf8');
    if (this.noAgents) {
      this.ctx.out(`${m.label}  computer ${m.run_id}  (agent not started: --no-agents)`);
      return 'none';
    }
    const spec: AgentSpec = { member: m, harness: pick.found.harness.id, plan, fake: pick.found.fake, prompt, promptFile, log, err };
    // Written down for a later start again of the team (continue.ts): the tool and model this member runs.
    saveMember(this.dirs.priv, { hosted: this.hosted, cwd: this.ctx.cwd }, m.label, spec.harness, pick.model);
    // Started again after the team was stopped: the same command with the tool's resume option and one line, or (no
    // session to resume) the whole prompt again and a note of what happened. The log goes on in the same file.
    const back = again ? againPlan(spec.harness, plan.args, log) : null;
    let firstWords = promptFile;
    if (back) {
      firstWords = join(this.dirs.priv, `continue-${key}.md`);
      writeFileSync(firstWords, back.session ? CONTINUE_RESUME : prompt + CONTINUE_NOTE, 'utf8');
    }
    let entry: AgentEntry;
    try {
      entry = this.spawn(spec, back?.args ?? plan.args, firstWords);
    } catch (e) {
      const why = `${pick.found.harness.name} could not start: ${(e as Error).message}`;
      this.ctx.out(`${m.label}: ${why}`);
      await this.report(feed.id, m.label, 'failed', why);
      return 'none';
    }
    this.ctx.out(`${m.label}  ${pick.found.harness.name} (${pick.model})  pid ${entry.pid}  log ${log}`);
    if (back) {
      this.ctx.out(back.session ? `${m.label}'s agent resumed (session ${back.session}).`
        : `${m.label}'s agent started with its prompt and a note (no session to resume).`);
    }
    await this.report(feed.id, m.label, 'started', null, pick.entry); // the model it really runs: its tag shows it
    return back?.session ? 'resumed' : 'fresh';
  }

  /** The members this PC still runs an agent for, by the team's own file: a launcher from before the stop that has
   *  not ended yet. Read before this launcher writes the file. */
  stillRunning(): string[] {
    return readPids(this.pidFile).filter((p) => p.label !== 'launcher' && isAlive(p.pid)).map((p) => p.label);
  }

  /** Follow each running agent's log: when it grew (any event, thinking included), tell ScrutifAI at most every
   *  THINKING_REPORT_MS, so the team page shows Thinking instead of Idle between tool calls. The log also says which
   *  subagents the agent runs (agents/helper-log.ts): the list goes along when it changed, and with every report
   *  while one runs, since ScrutifAI forgets a list it has not heard of for 90 seconds. */
  async heartbeat(teamId: string, now = Date.now()): Promise<void> {
    for (const [label, a] of this.agents) {
      const said = (list: { n: number; text: string }[], thinking = true) => {
        const helpers = forReport(list);
        a.helpersSaid = helpers.length > 0;
        return this.api.post(`/teams/${teamId}/agents`, { label, state: 'started', ...(thinking ? { activity: 'thinking' } : {}), helpers }).catch(() => undefined);
      };
      if (a.exited !== null) { // an agent that ended runs no subagents
        a.helpers.clear();
        // Ended by itself: clear its list once, and do not call it Thinking. Stopped with an error: checkExits said
        // failed or reconnecting, and ScrutifAI clears the list with that. A "started" here would hide the failure.
        if (a.helpersSaid && a.exited === 0) await said([], false);
        a.helpersSaid = false;
        continue;
      }
      let size = a.logSize;
      try { size = statSync(a.log).size; } catch { continue; }
      let changed = false;
      if (size < a.helperAt) { // the log was replaced by a shorter one
        changed = a.helpers.clear();
        a.helperAt = 0;
      }
      if (size > a.helperAt) {
        const to = Math.min(size, a.helperAt + HELPER_READ_MAX);
        try {
          changed = a.helpers.pushBytes(readBytes(a.log, a.helperAt, to)) || changed;
          a.helperAt = to;
        } catch { /* read at the next look */ }
      }
      // A subagent that was stopped runs no stop hook: its place file would count against the limit of 3 for two
      // hours. The log says it ended, so its place is freed here. For one that ended by itself the file is gone.
      const slots = a.spec?.plan.helperSlots;
      for (const id of a.helpers.ended()) {
        if (!slots) break;
        try { rmSync(join(slots, id), { force: true }); } catch { /* the hook forgets it after two hours */ }
      }
      const helpers = a.helpers.list();
      const grew = size > a.logSize;
      if (grew) a.logSize = size;
      const due = now - a.lastBeat >= THINKING_REPORT_MS;
      if (changed || (helpers.length ? due : a.helpersSaid)) {
        a.lastBeat = now;
        await said(helpers);
      } else if (grew && due) {
        a.lastBeat = now;
        await this.api.post(`/teams/${teamId}/agents`, { label, state: 'started', activity: 'thinking' }).catch(() => undefined);
      }
    }
  }

  /** Agents that ended while the team still runs: say so once (A4: an agent should never end on its own). One that
   *  ended with no error is started again when a message comes for it (`wakeEnded`). */
  async checkExits(teamId: string): Promise<void> {
    let changed = false;
    for (const [label, a] of this.agents) {
      if (a.exited === null || a.reported) continue;
      a.reported = true;
      changed = true;
      const err = join(this.dirs.logs, `${memberKey(label)}.err.log`);
      const verdict = a.spec ? classifyExit(a.exited, a.log, err) : null;
      if (verdict?.drop && !this.stopping.signal.aborted) {
        this.track(this.recover(teamId, label, a, verdict));
        continue;
      }
      if (a.exited !== 0) {
        // Say the error itself: a tool such as Claude Code writes it in its own log and leaves the error log empty.
        const why = lastError(a.log, err);
        const stopped = `agent stopped (exit code ${a.exited})${why ? `: ${why}` : ''}`;
        this.ctx.out(`${label}'s ${stopped}`);
        this.ctx.out(`Its log: ${logToRead(a.log, err)}`);
        await this.report(teamId, label, 'failed', `the ${stopped}`.slice(0, 500));
      } else {
        a.ended = true;
        this.ctx.out(`${label}'s agent ended.`);
      }
    }
    if (changed) this.savePids();
  }

  /** Agents that ended by themselves and have a message they never had: start them again, with their history. Models
   *  stop calling wait_for_message after a few empty waits, whatever their prompt says (2026-12-30), and what a
   *  teammate or the owner writes later would never be read. Only while the member's computer runs and the owner does
   *  not have it (a password pause: its calls are refused). An agent that ends each time without reading the message
   *  is started crashLimit times for it, ever slower, then reported `failed`. */
  async wakeEnded(feed: Feed): Promise<void> {
    if (this.stopAsked()) return; // the agents were ended on purpose
    for (const m of feed.members) {
      const a = this.agents.get(m.label);
      if (!a?.ended || !a.spec || !m.unread_since || m.status !== 'running') continue;
      const tries = a.woken?.since === m.unread_since ? a.woken.tries : 0;
      let why = '';
      if (tries >= this.policy.crashLimit) {
        why = `it ended ${tries} times without reading its new messages`;
      } else {
        if (tries && Date.now() - a.startedAt < backoffMs(tries - 1, this.policy)) continue;
        try {
          const session = this.relaunch(a.spec, 'wake', WAKE_PROMPT, WAKE_NOTE);
          this.agents.get(m.label)!.woken = { since: m.unread_since, tries: tries + 1 };
          this.ctx.out(`A message came for ${m.label}: its agent ${session ? `resumed (session ${session})` : 'started again with its prompt (no session to resume)'}.`);
          await this.report(feed.id, m.label, 'started', null);
          continue;
        } catch (e) {
          why = `it could not start again: ${(e as Error).message}`;
        }
      }
      a.ended = false; // said once, and not tried again
      this.ctx.out(`${m.label}'s agent stopped: ${why}.`);
      this.ctx.out(`Its log: ${logToRead(a.log, a.spec.err)}`);
      await this.report(feed.id, m.label, 'failed', `the agent stopped: ${why}`.slice(0, 500));
    }
  }

  /** Start a member's agent again: with its session and `prompt`, or, with no session to resume, its whole prompt and
   *  `note`. Returns the session, or null. Throws when it cannot start. */
  private relaunch(spec: AgentSpec, kind: 'reconnect' | 'wake', prompt: string, note: string, trouble?: Trouble): string | null {
    const session = sessionIdOf(spec.log);
    const resumed = session ? resumeArgs(spec.harness, spec.plan.args, session) : null;
    const name = kind === 'wake' ? 'wake' : resumed ? 'resume' : 'restart';
    const promptFile = join(this.dirs.priv, `${name}-${memberKey(spec.member.label)}.md`);
    writeFileSync(promptFile, resumed ? prompt : spec.prompt + note, 'utf8');
    this.spawn(spec, resumed ?? spec.plan.args, promptFile, trouble);
    return resumed ? session : null;
  }

  /** Start (or start again) an agent process and follow it. Throws when it cannot start. */
  private spawn(spec: AgentSpec, args: string[], promptFile: string, trouble?: Trouble): AgentEntry {
    let helperAt = 0; // what the log holds before this start is not this agent's
    try { helperAt = statSync(spec.log).size; } catch { /* no log yet */ }
    const child = spawnAgent(this.ctx, { ...spec.plan, args }, spec.fake, { prompt: promptFile, log: spec.log, err: spec.err });
    const entry: AgentEntry = { child, pid: child.pid ?? -1, exited: null, reported: false, log: spec.log, logSize: 0, lastBeat: 0,
      spec, startedAt: Date.now(), recovering: false, trouble,
      helpers: new HelperLog(), helperAt, helpersSaid: this.agents.get(spec.member.label)?.helpersSaid ?? false };
    child.on('error', () => { entry.exited = -1; });
    child.on('exit', (code) => { entry.exited = code ?? -1; });
    this.agents.set(spec.member.label, entry);
    this.savePids();
    return entry;
  }

  private track(p: Promise<void>): void {
    this.recoveries.add(p);
    void p.finally(() => this.recoveries.delete(p));
  }

  /** An agent lost its connection: report `reconnecting`, wait for the network with backoff, then start it again with
   *  its resume option (or its prompt and a restart note). Gives up, as `failed`, after offlineGiveUpMs without a
   *  stable agent, or after crashLimit relaunches in crashWindowMs with no network problem behind them. Never throws. */
  async recover(teamId: string, label: string, a: AgentEntry, v: ExitVerdict): Promise<void> {
    const spec = a.spec!;
    const p = this.policy;
    const signal = this.stopping.signal;
    a.recovering = true;
    try {
      const now = Date.now();
      let trouble = a.trouble;
      if (!trouble || now - a.startedAt >= p.stableMs) trouble = { since: now, relaunches: 0, crashes: new CrashCounter(p.crashLimit, p.crashWindowMs) };
      this.ctx.out(`${label}'s agent lost its connection (${v.reason}). Reconnecting…`);
      await this.report(teamId, label, 'reconnecting', `connection lost: ${v.reason}`.slice(0, 500));
      const giveUp = async (why: string) => {
        this.ctx.out(`${label}'s agent stopped (exit code ${a.exited}) and could not reconnect: ${why}.`);
        this.ctx.out(`Its log: ${logToRead(spec.log, spec.err)}`);
        await this.report(teamId, label, 'failed', `the agent stopped (exit code ${a.exited}) and could not reconnect: ${why}`);
      };
      const url = spec.plan.probeUrl ?? probeUrlOf(spec.harness, this.ctx.env);
      let netProblem = v.netError;
      let feed: Feed | null = null;
      for (let n = 0; ; n++) {
        if (signal.aborted) return;
        if (Date.now() - trouble.since >= p.offlineGiveUpMs) {
          return await giveUp(`no working connection for ${Math.round(p.offlineGiveUpMs / 60_000)} minutes`);
        }
        if (await this.probe(url)) {
          try {
            const f = await this.api.get(`/teams/${teamId}`);
            if (isFeed(f)) { feed = f; break; }
          } catch (e) {
            if (isGone(e)) return; // the team is gone or the sign-in ended: the main loop ends the launcher
          }
        }
        netProblem = true;
        await wait(backoffMs(n, p), signal);
      }
      const me = feed.members.find((x) => x.label === label);
      if (feed.stopped_at || !me || me.status !== 'running' && me.status !== 'user_control') {
        this.ctx.out(`${label}'s agent is not started again: its computer is ${feed.stopped_at ? 'stopped' : me?.status ?? 'gone'}.`);
        return;
      }
      if (!netProblem && trouble.crashes.add(Date.now())) {
        return await giveUp(`it stopped ${p.crashLimit} times in ${Math.round(p.crashWindowMs / 60_000)} minutes with the network working`);
      }
      if (trouble.relaunches > 0) await wait(backoffMs(trouble.relaunches - 1, p), signal); // a relaunch loop slows down
      if (signal.aborted || this.stopAsked()) return;
      trouble.relaunches++;
      let session: string | null;
      try {
        session = this.relaunch(spec, 'reconnect', RESUME_PROMPT, RESTART_NOTE, trouble);
      } catch (e) {
        return await giveUp(`it could not start again: ${(e as Error).message}`);
      }
      this.ctx.out(`${label}'s agent ${session ? `resumed (session ${session})` : 'restarted with its prompt (no session to resume)'}.`);
      await this.report(teamId, label, 'started', null);
    } catch (e) {
      this.ctx.out(`(reconnecting ${label}'s agent failed: ${(e as Error).message})`);
    } finally {
      a.recovering = false;
    }
  }

  stopAll(): void {
    this.stopping.abort();
    for (const a of this.agents.values()) if (a.exited === null) killTree(a.pid);
    for (const a of this.agents.values()) a.reported = true;
    writeFileSync(this.pidFile, '[]\n', 'utf8');
  }
}

async function waitRunning(api: Api, teamId: string, labels: (f: Feed) => Member[], timeoutMs: number, pollMs: number): Promise<Feed> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    let feed: Feed;
    try {
      const f = await api.get(`/teams/${teamId}`);
      if (!isFeed(f)) throw new ApiError(0, 'the answer was not a team', f);
      feed = f;
    } catch (e) {
      // A drop while the computers start: try again until the timeout, as for a computer that is slow to start.
      if (isGone(e) || Date.now() > end) throw e;
      await sleep(pollMs);
      continue;
    }
    const want = labels(feed);
    const dead = want.filter((m) => ENDED.has(m.status));
    if (dead.length) throw new Error(`a computer did not start: ${dead.map((m) => `${m.label} ${m.status}`).join(', ')}`);
    if (want.every((m) => m.status === 'running')) return feed;
    if (Date.now() > end) {
      throw new Error(`not running after ${Math.round(timeoutMs / 1000)} s: ${want.filter((m) => m.status !== 'running').map((m) => `${m.label} ${m.status}`).join(', ')}. Stop it with: npx scrutifai stop ${teamId}`);
    }
    await sleep(pollMs);
  }
}

export async function runTeam(ctx: Ctx, opts: TeamOpts): Promise<number> {
  const { api, token, cfg } = requireToken(ctx, opts.conn);
  const pollMs = opts.pollMs ?? 3000;
  // From the app the members' tools are installed already (install_agent). From the command line: on first use.
  if (!opts.members && !opts.noAgents) await ensurePinnedTools(ctx);
  const found = detectHarnesses(ctx);
  const models = modelsOf(ctx, found);
  // A model the owner chose by hand is one of the team's models too (the server checks the Lead's against the list).
  for (const c of opts.members ?? []) {
    if (isModelId(c.model) && !models.some((m) => m.id === c.model)) models.push({ id: c.model, name: c.model.slice(0, 80), harness: c.tool });
  }
  if (!found.length && !opts.noAgents) {
    throw new Error('no agent tool found on this computer. Install Claude Code, Codex or Gemini CLI, then try again.');
  }
  if (opts.model && !models.some((m) => m.id === opts.model)) {
    throw new Error(`the model ${opts.model} is not connected here. Connected: ${models.map((m) => m.id).join(', ') || 'none'}`);
  }
  // A team holds at most MAX_TEAM_MODELS models (api/routes/teams.py). The ones this team's members run with come
  // first, so a long list of connected models never stops a team from starting.
  const wanted = [opts.model, ...(opts.members ?? []).map((c) => c.model)];
  const rank = (m: Model) => { const i = wanted.indexOf(m.id); return i < 0 ? wanted.length : i; };
  const teamModels = [...models].sort((a, b) => rank(a) - rank(b)).slice(0, MAX_TEAM_MODELS);
  models.length = 0;
  models.push(...teamModels);

  let teamId: string;
  let watchUrl: string;
  if (opts.attach) {
    const feed: Feed = await api.get(`/teams/${opts.attach}`);
    teamId = feed.id;
    watchUrl = feed.watch_url ?? feed.url ?? `${cfg.web}/teams/${teamId}`;
  } else {
    const task = (opts.task ?? '').trim();
    if (!task) throw new Error('give the task: npx scrutifai team "what the team should do"');
    const name = (opts.name ?? task.split('\n')[0]).trim().slice(0, 60) || 'Team';
    const leadModel = opts.model ?? models[0]?.id; // the model the Lead's agent runs with (shown on its tag)
    const created = await api.post('/teams', { name, workers: opts.workers ?? 0, models, task, ...(leadModel ? { lead_model: leadModel } : {}),
      ...(opts.gpu ? { gpu: true } : {}),
      ...(opts.subagents ? { subagents: true } : {}),
      ...(opts.files?.length ? { files: opts.files } : {}),
      ...(opts.layout ? { layout: { ...opts.layout, gpu: Boolean(opts.gpu) }, auto_start: opts.autoStart !== false } : {}) });
    teamId = created.id;
    if (opts.layout) {
      ctx.out(opts.autoStart !== false
        ? 'Auto start is on: each proposal that fits the layout starts by itself. Turn it off in Set-up on the team page.'
        : 'Auto start is off: press Start workers on the team page for each proposal.');
    }
    watchUrl = created.watch_url ?? created.url ?? `${cfg.web}/teams/${teamId}`;
  }
  // The id is the server's. It is checked before anything is said, opened, written or started with it.
  if (!isTeamId(teamId)) throw new Error(BAD_TEAM_ID);
  ctx.out(`Watch your team: ${watchUrl}`);
  if (opts.open !== false) ctx.openUrl(watchUrl);
  ctx.out(`Team id: ${teamId}`);
  opts.onCreated?.({ id: teamId, watchUrl });

  const launcher = new Launcher(ctx, api, token, mcpUrl(cfg.web), teamId, found, models,
    { noAgents: Boolean(opts.noAgents), leadModel: opts.model, members: opts.members, reconnect: opts.reconnect, probe: opts.probe,
      hosted: opts.hosted, apiUrl: cfg.api });
  const startTimeout = opts.startTimeoutMs ?? 150_000;

  if (opts.noAgents) {
    ctx.out('Waiting for the computers to start…');
    const feed = await waitRunning(api, teamId, (f) => f.members, startTimeout, Math.min(pollMs, 2000));
    for (const m of feed.members) await launcher.start(feed, m, watchUrl);
    ctx.out(`Configs and launch lines: ${teamDirs(ctx, teamId, opts.hosted).priv}`);
    ctx.out(`Stop it: npx scrutifai stop ${teamId}`);
    return 0;
  }

  if (opts.attach && opts.continued) {
    // The team was stopped and started again: every computer that comes back gets its agent back, the Lead's too.
    const running = launcher.stillRunning();
    ctx.out('Waiting for the computers to start…');
    const feed = await waitRunning(api, teamId, (f) => f.members.filter((m) => !ENDED.has(m.status)), startTimeout, Math.min(pollMs, 2000));
    const agents: AgentsAgain = { resumed: [], fresh: [], failed: [] };
    for (const m of feed.members.filter((x) => x.status === 'running')) {
      if (running.includes(m.label)) { launcher.handled.add(m.label); continue; } // never two agents for one member
      const how = await launcher.start(feed, m, watchUrl, true);
      (how === 'resumed' ? agents.resumed : how === 'fresh' ? agents.fresh : agents.failed).push(m.label);
    }
    if (running.length) agents.running = running;
    opts.onAgents?.(agents);
    if (running.length) {
      // Their own launcher still runs and keeps them: a second one would end them when it ends.
      ctx.out(`The agents of ${running.join(', ')} still run on this PC. Nothing was started twice.`);
      if (!agents.resumed.length && !agents.fresh.length) return 0;
    }
  } else if (!opts.attach) {
    ctx.out('Waiting for the Lead\'s computer to start…');
    const feed = await waitRunning(api, teamId, (f) => f.members.filter((m) => m.role === 'lead'), startTimeout, Math.min(pollMs, 2000));
    for (const m of feed.members.filter((x) => x.role === 'lead')) await launcher.start(feed, m, watchUrl);
  }
  ctx.out(`The launcher keeps running and starts each worker's agent when its computer starts (Start workers, or auto start). Stop: npx scrutifai stop ${teamId}`);

  let stopReason = 'Team stopped.';
  let code = 0;
  // A drop must never end the launcher (its agents are killed when it ends): every failed read is retried, one line
  // says the connection is lost and one says it is back. Only three real 401/404 answers in a row end it.
  let unreadable = 0;
  let gone = 0;
  try {
    for (;;) {
      if (opts.signal?.aborted) {
        // Inside `scrutifai up` this is Ctrl+C in its window: `up` goes on to stop the computers and save their files
        // itself, so the computers do not keep running there (proof 4, P2).
        stopReason = upPid(ctx) === process.pid ? 'Agents stopped.' : `Agents stopped. The computers keep running: npx scrutifai stop ${teamId}`;
        code = 130;
        break;
      }
      if (launcher.stopAsked()) break; // before the agents' exits are looked at: they were ended on purpose
      await launcher.checkExits(teamId); // also while the team cannot be read: an agent that lost its connection
      let feed: Feed;
      try {
        const f = await api.get(`/teams/${teamId}`);
        if (!isFeed(f)) throw new ApiError(0, 'the answer was not a team (a Wi-Fi sign-in page?)', f);
        feed = f;
      } catch (e) {
        gone = isGone(e) ? gone + 1 : 0;
        if (gone >= 3) { stopReason = (e as Error).message; code = 1; break; }
        if (unreadable++ === 0) ctx.out(`(could not read the team, trying again until it answers: ${(e as Error).message})`);
        await sleep(pollMs);
        continue;
      }
      if (unreadable) ctx.out(`(the team answers again after ${unreadable} failed reads)`);
      unreadable = 0;
      gone = 0;
      if (feed.stopped_at || (feed.members.length && feed.members.every((m) => ENDED.has(m.status)))) break;
      await launcher.heartbeat(teamId);
      await launcher.wakeEnded(feed);
      for (const m of feed.members) {
        if (launcher.handled.has(m.label) || m.status !== 'running') continue;
        // The Lead is started once, above, or is the caller. `--attach` with `--model` also starts a Lead whose agent is gone.
        if (m.role === 'lead' && !(opts.attach && opts.model)) { launcher.handled.add(m.label); continue; }
        if (opts.attach && (m.agent?.state === 'started' || m.agent?.state === 'reconnecting')) { launcher.handled.add(m.label); continue; }
        await launcher.start(feed, m, watchUrl);
      }
      await sleep(pollMs);
    }
  } finally {
    launcher.stopAll();
  }
  ctx.out(stopReason);
  return code;
}

/** `scrutifai worker --team <id> --label W1`: start one member's agent here and wait for it. */
export async function runWorker(ctx: Ctx, o: { team: string; label: string; model?: string }): Promise<number> {
  const { api, token, cfg } = requireToken(ctx);
  await ensurePinnedTools(ctx);
  const found = detectHarnesses(ctx);
  const models = modelsOf(ctx, found);
  const feed: Feed = await api.get(`/teams/${o.team}`);
  const m = feed.members.find((x) => x.label.toLowerCase() === o.label.toLowerCase());
  if (!m) throw new Error(`no member ${o.label} in team ${o.team}. Members: ${feed.members.map((x) => x.label).join(', ')}`);
  if (m.status !== 'running') throw new Error(`${m.label}'s computer is ${m.status}, not running`);
  if (!isTeamId(feed.id)) throw new Error(BAD_TEAM_ID);
  const watchUrl = feed.watch_url ?? feed.url ?? `${cfg.web}/teams/${feed.id}`;
  const launcher = new Launcher(ctx, api, token, mcpUrl(cfg.web), feed.id, found, models, { noAgents: false, leadModel: o.model, apiUrl: cfg.api });
  await launcher.start(feed, o.model ? { ...m, model: o.model } : m, watchUrl);
  const a = launcher.agents.get(m.label);
  if (!a) return 1;
  const code = await new Promise<number>((r) => {
    if (a.exited !== null) r(a.exited);
    else a.child.once('exit', (c) => r(c ?? -1));
  });
  ctx.out(`${m.label}'s agent ended (exit code ${code}).`);
  return code;
}

/** What a test may put in the place of the real thing. */
export interface EndOptions { kill?: (pid: number) => void; endWaitMs?: number }

const byHand = (pid: number, hard: boolean) => (process.platform === 'win32' ? `taskkill /PID ${pid} /T /F` : `kill ${hard ? '-9 ' : ''}${pid}`);
/** Where a person sees what program a number is, before ending it by hand. */
const lookFirst = (pid: number) => (process.platform === 'win32' ? `Task Manager, Details, PID ${pid}` : `ps -p ${pid}`);
const what = (p: PidEntry) => (p.label === 'launcher' ? 'launcher' : `${p.label} agent`);

/** End what this PC runs for a team: its agents, and (`launchers`) the `team` command that started them when that
 *  runs in a window of its own. A launcher that is left running is told by the stop-asked file and ends for this
 *  team by itself.
 *  What is never ended (H-1): this program and `scrutifai up`, whatever label the file gives their number. A number
 *  whose program was not started when the file says (another program has the number now: it is forgotten). A number
 *  with no start time in the file, or whose start the system does not tell (it is left alone and kept, and
 *  `unchecked` says so).
 *  `ended` counts the agents that really ended (H-3). `notEnded`: a line for each one that did not. */
async function endHere(ctx: Ctx, teamId: string, o: { launchers: boolean } & EndOptions): Promise<{ ended: number; unchecked: string[]; notEnded: string[] }> {
  const priv = teamDirs(ctx, teamId).priv;
  const file = join(priv, 'pids.json');
  const pids = readPids(file);
  const out = { ended: 0, unchecked: [] as string[], notEnded: [] as string[] };
  if (!pids.length) return out;
  const up = upPid(ctx);
  const kill = o.kill ?? killTree;
  const kept: PidEntry[] = [];
  const mine: PidEntry[] = []; // still the programs ScrutifAI started
  const live = pids.filter((p) => p.pid !== process.pid && p.pid !== up && isAlive(p.pid));
  const starts = await startTimes(live.filter((p) => p.at !== undefined).map((p) => p.pid), ctx.env);
  for (const p of [...live.filter((x) => x.label === 'launcher'), ...live.filter((x) => x.label !== 'launcher')]) {
    if (p.label === 'launcher' && !o.launchers) { kept.push(p); continue; }
    const born = starts.at.get(p.pid);
    if (p.at === undefined || !starts.asked || (born === undefined && isAlive(p.pid))) {
      kept.push(p);
      out.unchecked.push(`ScrutifAI could not check that process ${p.pid} is still the ${what(p)} of this team, so it was left alone. `
        + `It may still be running. Look what process ${p.pid} is first (${lookFirst(p.pid)}). If it is the ${what(p)}, end it with: ${byHand(p.pid, false)}`);
    } else if (sameStart(p.at, born)) {
      mine.push(p);
    }
  }
  // Before anything is ended, and also when nothing is: a launcher of this team that still runs must know that an
  // agent which ends now, or one it is about to start again, is no longer wanted.
  writeFileSync(join(priv, STOP_ASKED), new Date().toISOString() + '\n', 'utf8');
  if (mine.length) {
    for (const p of mine) kill(p.pid);
    for (const end = Date.now() + (o.endWaitMs ?? 5000); Date.now() < end && mine.some((p) => isAlive(p.pid));) await sleep(50);
    for (const p of mine) {
      if (isAlive(p.pid)) {
        kept.push(p);
        out.notEnded.push(`The ${what(p)} (process ${p.pid}) did not end. You can end it yourself with: ${byHand(p.pid, true)}`);
      } else {
        if (p.label !== 'launcher') out.ended++;
        ctx.out(`stopped the ${what(p)} (pid ${p.pid})`);
      }
    }
  }
  writeFileSync(file, kept.length ? JSON.stringify(kept, null, 2) + '\n' : '[]\n', 'utf8');
  return out;
}

/** `scrutifai down`: the ScrutifAI of a place is stopped, so the agents this PC runs for that place's teams have
 *  nothing left to work on. End them (never a launcher: it ends by itself). `teams`: how many teams had agents that
 *  were ended. `notEnded`: a line for each agent that did not end. */
export async function endAgentsOf(ctx: Ctx, place: PlaceName, o: EndOptions = {}): Promise<{ teams: number; notEnded: string[] }> {
  let names: string[];
  try { names = readdirSync(join(scrutifaiDir(ctx), 'teams')); } catch { return { teams: 0, notEnded: [] }; }
  const out = { teams: 0, notEnded: [] as string[] };
  for (const id of names) {
    if (!isTeamId(id) || teamPlace(ctx, id) !== place) continue;
    const r = await endHere(ctx, id, { ...o, launchers: false });
    if (r.ended > 0) out.teams++;
    out.notEnded.push(...r.notEnded);
  }
  return out;
}

/** `scrutifai stop <team id>`: end the launcher and agents this computer started for the team, then stop the team. */
export async function stopTeam(ctx: Ctx, teamId: string, o: { killLauncher?: boolean } & EndOptions = {}): Promise<void> {
  const { api } = requireToken(ctx);
  const r = await endHere(ctx, teamId, { ...o, launchers: o.killLauncher ?? true });
  for (const line of [...r.unchecked, ...r.notEnded]) ctx.out(line);
  const res = await api.post(`/teams/${teamId}/stop`, {});
  ctx.out(`Team ${teamId} stopped${res?.stopped_at ? ` at ${res.stopped_at}` : ''}. Its files stay on the team page.`);
}
