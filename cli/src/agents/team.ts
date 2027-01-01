// Helper kind `start_team` {task, members: [{label, tool, model}], name?, place?, layout?, subagents?, files?}: the app's Start a team form.
// `subagents` (true or false) is the form's Subagents switch: the team has it on from the start.
// `files` are paths in the owner's Files on this PC's server, which the page sent there before it asked: the Lead's
// computer starts with them in /home/agent/files. Only for a team on this PC: the servers do not have those files.
// `layout` is the form's experimental bigger team (sub-Leads, group Leads and their workers): the Lead proposes that
// shape and each proposal that fits starts by itself, as with `team --layout`.
// The team is made and its agents started on this PC by the launcher (launcher.ts), each member with the tool and
// model the owner chose, so one team can mix Claude Code, Codex, Gemini CLI and opencode. The request ends as soon as
// the team exists (the app then shows the team page); the launcher keeps running inside the helper until the team
// stops or ScrutifAI is closed.
//
// place "local" (the default) is this PC's own server: the agents sign in with a `scr_` token the server gives the
// helper for the asker (POST /local/helper/{id}/token), kept in ~/.scrutifai/agents/agent-token.json, readable only by
// the user. place "cloud" is ScrutifAI's servers: the sign-in the More computers page made (the cloud place of
// ~/.scrutifai/config.json). The launcher runs with that place as its own, so the team is saved as a local or a cloud
// team (config.ts saveTeamPlace) and `scrutifai stop <id>` reaches the right one.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { apiClient, ApiError } from '../api.ts';
import { loadConfig, withPlace } from '../config.ts';
import type { Ctx } from '../env.ts';
import { detectHarnesses, type Found } from '../harnesses/index.ts';
import type { Conn, MemberChoice } from '../launcher.ts';
import { agentsDir, writePrivate } from './store.ts';
import { AGENT_TOOLS, isSignedIn, type ToolId } from './tools.ts';
import type { HelperCall, KindResult } from './types.ts';
import { checkPayload, filesOf, isModelId, isTeamName, LABELS, layoutOf, SAY } from './validate.ts';

/** Launchers that keep running after their request ended. The helper waits for them when it stops. */
export const TEAMS_RUNNING = new Set<Promise<unknown>>();

export function agentTokenPath(ctx: Ctx): string { return join(agentsDir(ctx), 'agent-token.json'); }

function savedToken(ctx: Ctx, api: string): string | null {
  try {
    if (!existsSync(agentTokenPath(ctx))) return null;
    const v = JSON.parse(readFileSync(agentTokenPath(ctx), 'utf8'));
    return v && v.api === api && typeof v.token === 'string' && v.token ? v.token : null;
  } catch { return null; }
}

// Two team starts at once must not each ask for a token: the second waits and uses the first one's.
let minting: Promise<unknown> = Promise.resolve();

/** This PC's server and the agents' token for it: the kept one, or (none kept, or `not` is the kept one that the
 *  server refused) a new one from the server. */
export async function localConn(call: HelperCall, not?: string): Promise<{ conn: Conn; minted: boolean }> {
  const run = minting.then(async () => {
    // The API serves /mcp itself, so the agents use the API's address for everything.
    const kept = savedToken(call.ctx, call.api);
    if (kept && kept !== not) return { conn: { api: call.api, web: call.api, token: kept }, minted: false };
    const r = await apiClient(call.api, call.token).post<{ token: string }>(`/local/helper/${call.id}/token`);
    await writePrivate(call.ctx, agentTokenPath(call.ctx), JSON.stringify({ api: call.api, token: r.token }, null, 2) + '\n');
    return { conn: { api: call.api, web: call.api, token: r.token }, minted: true };
  });
  minting = run.catch(() => undefined);
  return run;
}

/** What the page should say for an error from the server or the launcher. */
export function plain(e: unknown): string {
  if (e instanceof ApiError) {
    if (e.status === 0) return 'ScrutifAI on this PC did not answer. Check that it is running, then try again.';
    if (e.status === 401) return 'The sign-in for the agents on this PC ended. Try again.';
    const detail = e.body && typeof e.body === 'object' ? (e.body as Record<string, unknown>).detail : null;
    if (typeof detail === 'string' && detail) return detail;
    // A refusal with no plain words of its own (a list of field errors): never shown raw.
    if (e.status === 422) return 'ScrutifAI on this PC could not take the team\'s details. Try again.';
  }
  return (e as Error)?.message || 'The team could not start.';
}

/** Lead first, then W1 to W3, each with the tool and model chosen for it. Throws what the page should say. */
function membersOf(ctx: Ctx, raw: unknown, found: Found[]): MemberChoice[] {
  const list = Array.isArray(raw) ? raw : [];
  if (!list.length) throw new Error('Choose an agent for the Lead first.');
  if (list.length > LABELS.length) throw new Error('A team starts with at most 3 workers. The Lead can ask for more later.');
  return list.map((m, i) => {
    const v = m && typeof m === 'object' ? m as Record<string, unknown> : {};
    if (v.label !== undefined && v.label !== LABELS[i]) throw new Error(SAY.label);
    const tool = typeof v.tool === 'string' ? v.tool : '';
    if (!Object.hasOwn(AGENT_TOOLS, tool)) throw new Error(SAY.tool);
    const name = AGENT_TOOLS[tool as ToolId].label;
    const f = found.find((x) => x.harness.id === tool);
    if (!f) throw new Error(`${name} is not connected on this PC yet. Connect it on the Connect page first.`);
    const models = f.harness.models(ctx);
    const model = (typeof v.model === 'string' && v.model.trim()) || models[0]?.id;
    if (!model) throw new Error(`${name} has no model yet. Add one on the Connect page first.`);
    // The model goes into the tool's arguments: it must be a plain name, and one this tool has on this PC.
    if (!isModelId(model)) throw new Error(SAY.model);
    if (!models.some((x) => x.id === model)) throw new Error(`${name} does not have the model ${model} on this PC. Choose a model from the list.`);
    return { label: LABELS[i], tool, model };
  });
}

/** Every subscription tool the team uses is signed in, or this throws what the page should say. A tool that is
 *  installed but not signed in would start, ask its own sign-in question on the input that carries the team's prompt,
 *  and end with nothing the user can read (Gemini CLI: "exit code 130"). The check is the Connect page's own
 *  (tools.ts isSignedIn): the tool's sign-in file, else its status command. Each tool is asked once. */
async function requireSignedIn(ctx: Ctx, members: MemberChoice[], found: Found[]): Promise<void> {
  for (const id of new Set(members.map((m) => m.tool))) {
    const tool = AGENT_TOOLS[id as ToolId];
    const f = found.find((x) => x.harness.id === id);
    if (!tool.account || !f || f.fake) continue; // opencode has no sign-in: its key or address is its model
    if (!(await isSignedIn(ctx, tool, f.exe))) {
      throw new Error(`${tool.label} is not signed in on this PC yet. Sign in to ${tool.account} on the Connect page first.`);
    }
  }
}

export async function startTeam(payload: Record<string, unknown>, call: HelperCall): Promise<KindResult> {
  const { ctx, deps } = call;
  checkPayload(payload);
  // The task is free text. It only travels to the server in a JSON body and to each agent in its prompt file.
  const task = typeof payload.task === 'string' ? payload.task.trim() : '';
  if (!task) throw new Error(SAY.task);
  const found = detectHarnesses(ctx);
  const members = membersOf(ctx, payload.members, found);
  const place = payload.place ?? 'local';
  if (place !== 'local' && place !== 'cloud') throw new Error(SAY.place);
  const name = typeof payload.name === 'string' && payload.name.trim() ? payload.name.trim() : undefined;
  if (name !== undefined && !isTeamName(name)) throw new Error(SAY.name);
  const shape = layoutOf(payload.layout);
  const layout = shape && { sub_leads: 0, workers_each: 0, lead_workers: 0, ...shape };
  const files = filesOf(payload.files);
  if (files.length && place !== 'local') throw new Error(SAY.filesPlace);
  await requireSignedIn(ctx, members, found);

  let conn: Conn;
  let minted = true; // true: there is no kept token to replace
  // The launcher's own place for this team, whatever place the command line has in use.
  const teamCtx = withPlace(ctx, place);
  if (place === 'cloud') {
    const cfg = loadConfig(ctx, 'cloud');
    if (!cfg.token) throw new Error('This PC is not connected to ScrutifAI\'s servers yet. Connect it on the More computers page, then try again.');
    conn = { api: cfg.api, web: cfg.web, token: cfg.token };
  } else {
    ({ conn, minted } = await localConn(call));
  }

  /** Start the launcher. Resolves when the team exists; the launcher then runs on in the background. */
  const start = (c: Conn) => new Promise<{ id: string; watchUrl: string }>((resolve, reject) => {
    let made: { id: string; watchUrl: string } | undefined;
    const run = deps.runTeam(teamCtx, {
      task, name, workers: members.length - 1, model: members[0].model, members, conn: c, open: false, hosted: true, signal: call.signal,
      ...(layout ? { layout } : {}),
      ...(payload.subagents === true ? { subagents: true } : {}),
      ...(files.length ? { files } : {}),
      pollMs: deps.teamPollMs, onCreated: (t) => { made = t; resolve(t); },
    }).then(
      () => { if (!made) reject(new Error('The team could not start.')); },
      async (e) => {
        if (!made) return reject(e);
        // The team exists but its launcher stopped (the Lead's computer did not start, the server went away).
        ctx.out(`Team ${made.id}: ${plain(e)}`);
        await apiClient(c.api, c.token).post(`/teams/${made.id}/agents`, { label: 'Lead', state: 'failed', detail: plain(e).slice(0, 500) })
          .catch(() => undefined);
      },
    );
    TEAMS_RUNNING.add(run);
    void run.finally(() => TEAMS_RUNNING.delete(run));
  });

  let made: { id: string; watchUrl: string };
  try {
    made = await start(conn);
  } catch (e) {
    // A kept token the owner revoked (or that ran out): get a new one once.
    if (place !== 'local' || minted || !(e instanceof ApiError) || e.status !== 401) throw new Error(plain(e));
    try {
      made = await start((await localConn(call, conn.token)).conn);
    } catch (again) { throw new Error(plain(again)); }
  }
  return { message: 'Your team is starting.', result: { team_id: made.id, watch_url: made.watchUrl } };
}
