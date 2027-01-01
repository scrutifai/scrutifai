// The host helper (contract C3). `scrutifai up` keeps running after the services start and runs `runHelper`: it does
// on the PC what the server in Docker cannot. The web app asks the server (POST /local/requests), the helper claims
// the request (POST /local/helper/claim, every 2 s), runs the handler of its kind and reports the end
// (POST /local/helper/{id}/done). The server side is api/routes/local.py.
//
// Kinds: `install_agent`, `agent_status`, `list_local_models` (agents/tools.ts, agents/local-models.ts) and
// `start_team` (agents/team.ts), `continue_team` (agents/continue-team.ts) and `forget_team`
// (agents/forget-team.ts). Another module adds its own with `registerKind`: `cloud_login` (helper_cloud.ts),
// `connect_status` and `connect_tool` (helper_connect.ts), `open_folder` (helper_folder.ts).
//
// Safety. A request's payload comes from a web page, so every request is checked with `checkPayload`
// (agents/validate.ts) before the handler of its kind runs: a tool, model, provider, address or name that is not plain
// is refused with a plain message. The helper only ever talks to an address on this PC (`isLoopback`): the local
// token must never leave it. No request waits for ever: while a request is worked on the helper tells the server every
// 20 s (POST /local/helper/{id}/beat), and the server fails a running request whose helper went silent.
//
// This PC's own sign-in. `scrutifai up` saves the local place with no `scr_` token, so the `team`, `worker` and `stop`
// commands could not reach this PC. At its start the helper asks the server for one (POST /local/helper/token, the
// local owner's, made for this PC) and saves it in the local place of ~/.scrutifai/config.json: no step for the user.
// A saved token that still works is kept. The token is never printed.
//
// Ctrl+C (the signal) ends the loop at once. An install or a sign-in wait that is under way stops on the same signal
// and its request ends with a plain message; the helper waits for that, 10 s at most.
import { apiClient, ApiError } from './api.ts';
import { listLocalModels } from './agents/local-models.ts';
import { continueTeamKind } from './agents/continue-team.ts';
import { forgetTeamKind } from './agents/forget-team.ts';
import { startTeam, TEAMS_RUNNING } from './agents/team.ts';
import { closeLeftWindows, closeSignInWindows, openTerminal } from './agents/terminal.ts';
import { agentStatus, installAgent } from './agents/tools.ts';
import type { HelperCall, HelperDeps, KindHandler, KindResult } from './agents/types.ts';
import { checkPayload } from './agents/validate.ts';
import { getPlace, savePlace } from './config.ts';
import type { Ctx } from './env.ts';
import { runTeam } from './launcher.ts';
import { wait } from './reconnect.ts';

export type { HelperCall, HelperDeps, KindHandler, KindResult };

export interface HelperOpts {
  /** The local server's address and SCRUTIFAI_LOCAL_TOKEN. */
  api: string;
  token: string;
  signal?: AbortSignal;
  /** Keep this PC's own sign-in for the command line in the saved local place. Only `scrutifai up` sets it, after it
   *  has saved that place. Without it (`scrutifai helper --api`) the helper itself never reads or writes the settings
   *  file, at its start or while it waits: its token stays in memory for its own run. Two requests the owner makes
   *  in the app still use the file, with or without this, and both are wanted: `start_team` on ScrutifAI's servers
   *  reads the cloud place (agents/team.ts), and `cloud_login` saves the cloud place (login.ts). */
  keepSignIn?: boolean;
  /** How often to ask for the next request (default 2 s). */
  pollMs?: number;
  /** Stand-ins for what touches the PC (tests). */
  deps?: Partial<HelperDeps>;
}

const UNKNOWN_KIND = 'This version of ScrutifAI on your PC cannot do that. Update ScrutifAI and try again.';
const KINDS = new Map<string, KindHandler>();

/** Add (or replace) the handler of a kind of request. */
export function registerKind(kind: string, handler: KindHandler): void {
  KINDS.set(kind, handler);
}

registerKind('install_agent', installAgent);
registerKind('agent_status', async (_payload, call) => ({ result: await agentStatus(call.ctx) }));
registerKind('list_local_models', listLocalModels);
registerKind('start_team', startTeam);
registerKind('continue_team', continueTeamKind); // team saving: the team page's Start again
registerKind('forget_team', forgetTeamKind); // team saving: a deleted team's private folder leaves this PC

const DEFAULT_DEPS: HelperDeps = {
  fetch: (...a) => fetch(...a), openTerminal, runTeam, loginTimeoutMs: 10 * 60_000, loginPollMs: 2000,
};

interface Claimed { id: string; kind: string; payload: Record<string, unknown> }
interface Report { ok: boolean; message: string; result?: unknown }

const HEARTBEAT_MS = 20_000;
/** The server takes a result of at most 64 000 characters (api/routes/local.py RESULT_MAX). */
export const RESULT_MAX = 60_000;
const TOO_BIG = 'The answer from this PC was too long to show. Try again.';
const NOT_TAKEN = 'ScrutifAI could not take the answer from this PC. Try again.';

/** An address on this PC. The helper sends the install's local token with every call, so it talks to nothing else. */
export function isLoopback(api: string): boolean {
  try {
    const u = new URL(api);
    return (u.protocol === 'http:' || u.protocol === 'https:') && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname);
  } catch { return false; }
}

const NO_TEAM = '00000000-0000-0000-0000-000000000000';

/** Two addresses of the same ScrutifAI on this PC (127.0.0.1 and localhost are one PC). */
export function samePc(a: string, b: string): boolean {
  if (!isLoopback(a) || !isLoopback(b)) return false;
  const [x, y] = [new URL(a), new URL(b)];
  return x.protocol === y.protocol && x.port === y.port;
}

/** This PC's own sign-in for the command line: kept when it still works, otherwise made by the server and saved in
 *  the local place `scrutifai up` saved. The helper never makes a place: a saved local place becomes the place every
 *  later command uses. Returns false when the server could not be asked yet (the caller tries again later). */
async function ensureLocalToken(ctx: Ctx, opts: HelperOpts): Promise<boolean> {
  if (!opts.keepSignIn) return true;
  let place: ReturnType<typeof getPlace>;
  try { place = getPlace(ctx, 'local'); } catch { return true; } // a settings file that cannot be read is left alone
  // No saved place for this PC, or the saved one is another ScrutifAI on this PC (another port): not this helper's to change.
  if (!place || !samePc(place.api, opts.api)) return true;
  if (place.token) {
    // Does the saved token still work? Asked with a team nobody has: 404 with a live token, 401 without.
    try { await apiClient(opts.api, place.token).get(`/teams/${NO_TEAM}`); return true; } catch (e) {
      const status = e instanceof ApiError ? e.status : 0;
      if (status === 404) return true;
      if (status !== 401) return false;
    }
  }
  try {
    const r = await apiClient(opts.api, opts.token).post<{ token?: unknown }>('/local/helper/token');
    if (typeof r?.token === 'string' && r.token) {
      savePlace(ctx, 'local', { api: place.api, web: place.web, token: r.token });
    }
    return true;
  } catch (e) {
    const status = e instanceof ApiError ? e.status : 0;
    if (status === 0 || status >= 500) return false;
    // 404: a server from before this route. 401: the claim loop says it. Anything else: the server's own reason.
    if (status !== 404 && status !== 401) {
      const detail = e instanceof ApiError && e.body && typeof e.body === 'object' ? (e.body as Record<string, unknown>).detail : null;
      ctx.out(`This PC could not get its own sign-in for the team, worker and stop commands.${typeof detail === 'string' ? ` ${detail}` : ''}`);
    }
    return true;
  }
}

/** An API key typed in the app never leaves the PC again: take it out of anything the helper says. */
function hide<T>(value: T, payload: Record<string, unknown>): T {
  const key = typeof payload.apiKey === 'string' ? payload.apiKey.trim() : '';
  if (key.length < 4) return value;
  const scrub = (v: unknown): unknown => {
    if (typeof v === 'string') return v.split(key).join('***');
    if (Array.isArray(v)) return v.map(scrub);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, scrub(x)]));
    return v;
  };
  return scrub(value) as T;
}

function reportOf(out: KindResult): Report {
  if (typeof out === 'string') return { ok: true, message: out };
  if (!out) return { ok: true, message: '' };
  return { ok: out.ok !== false, message: out.message ?? '', ...(out.result !== undefined ? { result: out.result } : {}) };
}

async function handle(ctx: Ctx, opts: HelperOpts, deps: HelperDeps, req: Claimed): Promise<void> {
  const api = apiClient(opts.api, opts.token);
  const payload = req.payload && typeof req.payload === 'object' ? req.payload : {};
  const call: HelperCall = {
    ctx, id: req.id, api: opts.api, token: opts.token, signal: opts.signal, deps,
    progress: (message) => api.post(`/local/helper/${req.id}/progress`, { message: hide(message, payload).slice(0, 2000) })
      .then(() => undefined, () => undefined),
  };
  const handler = KINDS.get(req.kind);
  // "Still working", so the server does not fail a long sign-in or install as a helper that went away.
  const beat = setInterval(() => { void api.post(`/local/helper/${req.id}/beat`).catch(() => undefined); }, deps.heartbeatMs ?? HEARTBEAT_MS);
  let report: Report;
  let gone = false; // the asker ended the request itself (the page's Stop): there is no end to report
  try {
    if (!handler) report = { ok: false, message: UNKNOWN_KIND };
    else {
      try {
        checkPayload(payload); // before anything else, for every kind
        const out = await handler(payload, call);
        report = reportOf(out);
        gone = Boolean(out) && typeof out === 'object' && out.gone === true;
      } catch (e) {
        report = { ok: false, message: (e as Error)?.message || 'Something went wrong on this PC. Try again.' };
      }
    }
  } finally { clearInterval(beat); }
  report = hide(report, payload);
  report.message = report.message.slice(0, 2000);
  if (report.result !== undefined && JSON.stringify(report.result).length > RESULT_MAX) report = { ok: false, message: TOO_BIG };
  if (report.message) ctx.out(report.message);
  if (gone) return;
  // The end must reach the server, or the page waits for nothing: a few tries through a short drop.
  for (let n = 0; n < 5; n++) {
    try { await api.post(`/local/helper/${req.id}/done`, report); return; } catch (e) {
      const status = e instanceof ApiError ? e.status : 0;
      if (status === 404 || status === 409) {
        // The request is gone or already ended (the app stopped waiting for it).
        ctx.out('The app stopped waiting for this before it was done. Press the button in the app again.');
        return;
      }
      if (status !== 0 && status < 500) {
        // The server refused the answer itself: send a plain failure in its place, so the page does not wait.
        if (report.result === undefined && report.message === NOT_TAKEN) break;
        report = { ok: false, message: NOT_TAKEN };
        continue;
      }
      await wait(500 * 2 ** n, opts.signal);
      if (opts.signal?.aborted) return;
    }
  }
  ctx.out('ScrutifAI on this PC did not take the answer to a request. The app will say that it failed. Try again there.');
}

/** Run until the signal aborts: claim the app's requests and do them. Requests run side by side, so a sign-in that
 *  waits for the user never holds up a team start. */
export async function runHelper(ctx: Ctx, opts: HelperOpts): Promise<void> {
  if (!isLoopback(opts.api)) throw new Error('The helper only talks to ScrutifAI on this PC. Give an address like http://127.0.0.1:8000.');
  const api = apiClient(opts.api, opts.token);
  const deps: HelperDeps = { ...DEFAULT_DEPS, ...(opts.deps ?? {}) };
  const pollMs = opts.pollMs ?? 2000;
  const working = new Set<Promise<void>>();
  let trouble: 'none' | 'away' | 'refused' = 'none';
  // Ctrl+C never waits for a call to the server that is under way (a server that went away can take long to fail).
  const gone = new Promise<'gone'>((r) => {
    if (opts.signal?.aborted) r('gone'); else opts.signal?.addEventListener('abort', () => r('gone'), { once: true });
  });
  const signIn = () => Promise.race([ensureLocalToken(ctx, opts).catch(() => true), gone]).then((v) => v === true);
  // A sign-in window that an earlier ScrutifAI left open (it was closed the hard way) is closed now.
  const tidy = closeLeftWindows(ctx).catch(() => undefined);
  let signedIn = opts.signal?.aborted ? true : await signIn();
  while (!opts.signal?.aborted) {
    let req: Claimed | null = null;
    try {
      const got = await Promise.race([api.post<Claimed | null>('/local/helper/claim'), gone]);
      if (got === 'gone') break;
      if (trouble !== 'none') ctx.out('ScrutifAI on this PC answers again.');
      // The server was away when the helper started: it answers now.
      if (!signedIn) signedIn = await signIn();
      trouble = 'none';
      if (got && typeof got === 'object' && typeof got.id === 'string' && typeof got.kind === 'string') req = got;
    } catch (e) {
      const refused = e instanceof ApiError && e.status !== 0;
      if (refused && trouble !== 'refused') {
        ctx.out('ScrutifAI on this PC did not accept this window. Close it and start ScrutifAI again.');
      } else if (!refused && trouble !== 'away') {
        ctx.out('Cannot reach ScrutifAI on this PC. Trying again until it answers.');
      }
      trouble = refused ? 'refused' : 'away';
    }
    if (req) {
      const p = handle(ctx, opts, deps, req).catch(() => undefined);
      working.add(p);
      void p.finally(() => working.delete(p));
      continue; // another request may be waiting
    }
    await wait(pollMs, opts.signal);
  }
  // Closing: the launchers stop their agents on the same signal. Give them and the open requests a moment.
  // A sign-in window that is still open (the sign-in was just done) is closed with them.
  const settled = new AbortController();
  const windows = Promise.allSettled([...working, tidy]).then(() => closeSignInWindows());
  await Promise.race([Promise.allSettled([...working, ...TEAMS_RUNNING, windows]).then(() => settled.abort()), wait(10_000, settled.signal)]);
}
