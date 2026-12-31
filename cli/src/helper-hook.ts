// The hook a Claude Code team member runs when the team's Subagents switch is on (harnesses/claude.ts): it holds the
// limit of 2 subagents at a time, and lets only the `helper` type start. Claude Code runs it as
// `node helper-hook.js <folder>` with the hook's input as JSON on stdin (events PreToolUse for the Agent tool,
// SubagentStart and SubagentStop). The folder holds one empty file per running subagent, named by its id.
// It imports nothing of the CLI: it runs on its own, from the package or from the source.
import { mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Owner 2026-12-31: 2, not 3. A computer runs 2 commands at a time, so a third subagent's commands were refused. */
export const MAX_RUNNING = 2;
/** A slot this old is from a subagent that ended without its stop event: it no longer counts. */
export const STALE_MS = 2 * 60 * 60 * 1000;
export const SAY_TYPE = 'Only subagents of type helper may be started in this team.';
export const SAY_LIMIT = '2 subagents are running already, which is the most. Wait until one has finished.';

const ID = /^[A-Za-z0-9_-]{1,80}$/;

function running(dir: string, now: number): number {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return 0; // no subagent has started yet
    throw e;
  }
  let n = 0;
  for (const name of names) {
    try {
      if (now - statSync(join(dir, name)).mtimeMs < STALE_MS) n++;
    } catch { /* it ended this moment */ }
  }
  return n;
}

/** What to do with one hook input: a refusal with its reason, or null to let it through. Keeps the slots in `dir`. */
export function decide(input: unknown, dir: string, now = Date.now()): { deny: string } | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const i = input as Record<string, unknown>;
  const event = i.hook_event_name;
  if (event === 'SubagentStart' || event === 'SubagentStop') {
    const id = i.agent_id;
    if (typeof id !== 'string' || !ID.test(id)) return null;
    if (event === 'SubagentStart') {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, id), '');
    } else {
      rmSync(join(dir, id), { force: true });
    }
    return null;
  }
  if (event !== 'PreToolUse' || i.tool_name !== 'Agent') return null;
  const asked = i.tool_input && typeof i.tool_input === 'object' ? (i.tool_input as Record<string, unknown>).subagent_type : undefined;
  if (asked !== 'helper') return { deny: SAY_TYPE };
  if (running(dir, now) >= MAX_RUNNING) return { deny: SAY_LIMIT };
  return null;
}

function main(): void {
  const dir = process.argv[2];
  let input: unknown = null;
  try {
    input = JSON.parse(readFileSync(0, 'utf8'));
  } catch { /* not a hook input: let it through */ }
  try {
    const out = dir ? decide(input, dir) : null;
    if (out) {
      process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: out.deny } }));
    }
  } catch (e) {
    const i = input as Record<string, unknown> | null;
    // The limit cannot be checked: an Agent call is refused (exit code 2), any other event goes on.
    if (i && typeof i === 'object' && i.hook_event_name === 'PreToolUse' && i.tool_name === 'Agent') {
      process.stderr.write(`The subagent limit could not be checked: ${(e as Error).message}\n`);
      process.exit(2);
    }
  }
}

const same = (a: string, b: string): boolean => {
  try { return realpathSync(a).toLowerCase() === realpathSync(b).toLowerCase(); } catch { return false; }
};
if (process.argv[1] && same(process.argv[1], fileURLToPath(import.meta.url))) main();
