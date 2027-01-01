// Team prompts: scripts/team-prompts/{rules,lead,sublead,worker}.md, copied into the package's prompts/ at build time.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PROMPTS_DIR } from './paths.ts';

export type PromptVars = Record<'LABEL' | 'RUN_ID' | 'TEAM_NAME' | 'TEAM_ID' | 'TEAM_LIST' | 'TEAM_URL' | 'WORKERS' | 'BRIEF' | 'TASK' | 'MODELS', string>
  & Partial<Record<'CHANNEL' | 'LAYOUT' | 'LEADER' | 'STARTING' | 'DEEP' | 'GROUPS' | 'ROLE' | 'BOSS' | 'BOSS_LABEL' | 'UP_CHANNEL' | 'PEERS' | 'HELPERS', string>>;

/** Rule 7 of the team's rules, for a member that has the `helper` subagent type (the team's Subagents switch is on
 *  and it runs Claude Code: harnesses/claude.ts). Nothing for any other member. */
export function helpersNote(on: boolean): string {
  if (!on) return '';
  return '7. You may start up to 2 subagents at a time with the Agent tool, type `helper`. A subagent works on your computer: it\n'
    + '   runs commands and works with files, in the same folders as you. It cannot use the screen, the chat or the team\n'
    + '   tools, and it cannot start subagents. Give each a short description of what it does: the owner sees it on your\n'
    + '   computer\'s card. Use them for parts that need no screen, and keep the screen work and all messages yourself.\n';
}

/** A brief or a task, then the server's line about the owner's files on the member's computer (which files, and
 *  where), when it has any. The first prompt says it, as a later upload's note says it. */
export function withFiles(text: string, note?: string | null): string {
  return note ? `${text}\n\n${note}` : text;
}

export const AUTO_OFF = 'Auto start is off: workers start only when the owner presses **Start workers** on the team page.';

/** The task of a worker that started with the team (chosen on the start form): the Lead has not given it one yet. It
 *  gets the owner's brief as background only, or it would start on the whole job by itself, next to the Lead. */
export function noTaskYet(brief: string): string {
  return 'The Lead has not given you a task yet. Do not start any work. Call wait_for_message again and again until the Lead '
    + 'sends your task, then do it. For background only, this is what the owner asked the team:\n\n' + brief;
}

/** How workers start (2026-12-21-team-autostart-design.md): by themselves when they fit the owner's set-up, or by a press. */
export function startingNote(setup: { auto_start: boolean } | null | undefined, layoutText?: string | null): string {
  if (!setup?.auto_start) return AUTO_OFF;
  return `Auto start is on: the owner set the team up once${layoutText ? ` (${layoutText})` : ''}. A proposal that fits `
    + 'that set-up (shape, seats, models, one GPU) starts by itself at once, and propose_workers says which workers '
    + 'started. A proposal that does not fit gets an automatic reply saying what would fit: propose again. team_status '
    + 'shows the room left.';
}

/** The Lead a member answers to, by its label: L1·G2·W3 → L1·G2, L1·G2 → L1, L1·W1 → L1. null for the main Lead, its
 *  own workers (W1) and the sub-Leads (L1), who answer to the main Lead. Mirrors api/teams.py lead_of. */
export function leadOf(label: string): string | null {
  const i = label.lastIndexOf('·');
  return i < 0 ? null : label.slice(0, i);
}

/** What people call a Lead below the main one: a sub-Lead (L1), or a group Lead of the experimental third level (L1·G1). */
export function leadName(label: string): string { return label.includes('·') ? 'group Lead' : 'sub-Lead'; }

/** A worker in a group (L1·W1, or L1·G1·W1 under a group Lead): who leads it and where it talks (L13). */
export function groupNote(label: string): string {
  const m = label.match(/^(L\d+(?:·G\d+)?)·W\d+$/);
  if (!m) return '';
  return `\n\n# Your group\n\nYou are in group ${m[1]}: your Lead is the ${leadName(m[1])} ${m[1]}, not the main Lead. Your channel is #${m[1]}: `
    + `team_post and team_pins use it. Send your results to ${m[1]} (team_send to ${m[1]}) and follow ${m[1]}'s assignments; `
    + `where this prompt says "the Lead", it means ${m[1]}.\n`;
}

/** The main Lead's extra lines in a team with the experimental third level. */
export const DEEP_LEAD = 'The owner chose the experimental bigger team: each sub-Lead may also propose up to 3 group Leads '
  + '(L1·G1, L1·G2, L1·G3) for its group, each with up to 3 workers of its own. A group Lead reports to its sub-Lead, and '
  + 'the sub-Lead to you. Say in each sub-Lead\'s brief how many group Leads and workers its group should have.\n';

/** A sub-Lead's extra section in a team with the experimental third level. Nothing for a group Lead: it leads workers only. */
export function groupLeadsNote(label: string): string {
  if (leadOf(label)) return '';
  return `\n# Group Leads (experimental)\n\nThe owner chose a bigger team. When your group's work splits into separate streams, you may propose\n`
    + 'group Leads instead of, or as well as, workers: an entry with `role: "lead"` and its group\'s full brief as `task`.\n'
    + `Each group Lead (${label}·G1, ${label}·G2, ${label}·G3) proposes its own workers (up to 3 each), which start as yours do, leads them\n`
    + `in its own channel (#${label}·G1, ...) and reports to you. You have at most 3 group Leads and 3 workers of your own. A group\n`
    + `Lead has no Leads below it. Read a group Lead's channel with team_status (\`channel: "#${label}·G1"\`), and pin and post\n`
    + 'there with `channel`.\n';
}

/** How a Lead below the main one is told who it is: a sub-Lead under the main Lead, or a group Lead under its sub-Lead. */
function subleadVars(label: string): Partial<PromptVars> {
  const boss = leadOf(label);
  if (!boss) {
    return { ROLE: 'sub-Lead', BOSS: 'the main Lead', BOSS_LABEL: 'Lead', UP_CHANNEL: '#team', PEERS: 'the other sub-Leads' };
  }
  return { ROLE: 'group Lead', BOSS: `the sub-Lead ${boss}`, BOSS_LABEL: boss, UP_CHANNEL: `#${boss}`, PEERS: `${boss}'s other group Leads and workers` };
}

export function buildPrompt(role: 'lead' | 'sublead' | 'worker', vars: PromptVars, dir = PROMPTS_DIR): string {
  let rules = readFileSync(join(dir, 'rules.md'), 'utf8');
  // Rule 7 follows the six rules of rules.md. It is added here and not as a placeholder in that file, which
  // scripts/team.ps1 reads too.
  if (vars.HELPERS) rules = rules.replace(/\s*$/, '\n') + vars.HELPERS;
  let text = readFileSync(join(dir, `${role}.md`), 'utf8');
  if (role === 'worker' && !text.includes('{{TASK}}')) text += '\n\n# Your task\n\n{{TASK}}\n';
  if (role === 'worker') text += groupNote(vars.LABEL);
  if (role === 'lead' && !text.includes('{{MODELS}}') && vars.MODELS) {
    text += '\n\n# Models connected on the owner\'s computer (use these ids in propose_workers)\n\n{{MODELS}}\n';
  }
  let out = rules + '\n' + text;
  // One pass, so a value that contains "{{...}}" (the owner's brief, a task) is never expanded again.
  const all: PromptVars = {
    CHANNEL: '#team', LAYOUT: '', LEADER: 'Lead', STARTING: AUTO_OFF, DEEP: '', GROUPS: '',
    ...(role === 'sublead' ? subleadVars(vars.LABEL) : {}), ...vars,
  };
  out = out.replace(/\{\{([A-Z_]+)\}\}/g, (whole, k: string) => (k in all ? (all[k as keyof PromptVars] ?? '') : whole));
  return out;
}
