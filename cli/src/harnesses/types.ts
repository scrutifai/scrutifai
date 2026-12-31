// The harness table: each agent tool the launcher can run (v2 D13), with how to find it, its models, and the exact
// command for one team member.
import { createHash } from 'node:crypto';
import type { Ctx } from '../env.ts';

export interface Model { id: string; name: string; harness: string }

/** One team member's agent: who it is and the folders it may use. */
export interface MemberSetup {
  label: string;
  runId: string;
  mcpUrl: string;
  token: string;
  model: string;
  /** Private folder (~/.scrutifai/teams/<id>) for files with the token. The agent may not read it. */
  privDir: string;
  /** The agent's working folder: it may read it. */
  workDir: string;
  /** The only folder on this computer the agent may write. */
  outDir: string;
  /** Folders the agent may never read or write (the CLI's own config with the token). */
  denyDirs: string[];
  /** The team's Subagents switch: the agent may start up to MAX_HELPERS subagents of its own (Claude Code only). */
  subagents?: boolean;
}

export interface LaunchPlan {
  file: string;
  args: string[];
  env: Record<string, string>;
  cwd: string;
  /** Folders that are the agent's own and are emptied before every start, so nothing a member wrote there (a config
   *  file the tool would read) is there at the next start. Each must be inside ~/.scrutifai/teams. */
  freshDirs?: string[];
  /** The folder where the limit hook keeps one file per running subagent (helper-hook.ts), when the member may start
   *  subagents. The launcher removes the file of a subagent that ended without its stop hook. */
  helperSlots?: string;
  /** Files to write before the start (MCP config, settings). */
  files: { path: string; content: string }[];
  /** Where this agent's model calls go, when the tool alone does not say (opencode: the provider or a local address). */
  probeUrl?: string;
}

export interface Harness {
  id: string;
  name: string;
  /** The command's full path, or null when the tool is not installed. */
  detect(ctx: Ctx): string | null;
  models(ctx: Ctx): Model[];
  plan(ctx: Ctx, exe: string, m: MemberSetup): LaunchPlan;
}

/** The MCP server name every member's agent sees; the team prompts name it too. */
export const TEAM_SERVER = 'scrutifai-team';
export const MEMBER_HEADER = 'X-ScrutifAI-Member';
/** A member's subagents (docs/superpowers/specs/2026-12-30-subagents-design.md): their own MCP entry, whose header
 *  tells ScrutifAI the call comes from a subagent (commands and files only), their one type, and how many at a time. */
export const HELPER_SERVER = 'scrutifai-helper';
export const HELPER_HEADER = 'X-ScrutifAI-Helper';
export const HELPER_TYPE = 'helper';
export const MAX_HELPERS = 2;

/** A Claude Code permission rule for everything under a folder, in the form rules use: C:\a b -> //c/a b/**,
 *  /home/u -> //home/u/** (port of Get-PathRule in scripts/team-lib.ps1, plus POSIX paths). */
export function pathRule(tool: string, path: string, platform: NodeJS.Platform = process.platform): string {
  let p = path.replace(/[\\/]+$/, '').replace(/\\/g, '/');
  const drive = /^([A-Za-z]):(.*)$/.exec(p);
  if (drive) p = '//' + drive[1].toLowerCase() + drive[2];
  else if (platform !== 'win32' && p.startsWith('/') && !p.startsWith('//')) p = '/' + p;
  return `${tool}(${p}/**)`;
}

/** The labels ScrutifAI gives: Lead, W1, L1, L1·W2, and in the experimental third level L1·G2, L1·G2·W3 (api/teams.py). */
const GIVEN_LABEL = /^(Lead|W\d{1,4}|L\d{1,4}(·G\d{1,4})?(·W\d{1,4})?)$/;
/** A member's file name part: Lead -> lead, L1·W2 -> l1-w2, L1·G2·W3 -> l1-g2-w3. Each member's own within a team: any other label
 *  (W1 and w1, W 1 and W-1, a label with no ASCII letter) folds to a name another label can fold to as well, and a
 *  Gemini member's start empties the folder named after it. Such a label gets a part made from its exact text. */
export const memberKey = (label: string): string => {
  const plain = label.toLowerCase().replace(/[^a-z0-9]+/g, '-');
  if (GIVEN_LABEL.test(label)) return plain;
  const own = createHash('sha256').update(label, 'utf8').digest('hex').slice(0, 16);
  return `${plain.replace(/^-+|-+$/g, '').slice(0, 40)}-${own}`.replace(/-+/g, '-');
};
