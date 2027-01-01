// The host helper's handler shape (contract C3, cli/src/helper.ts).
import type { Ctx } from '../env.ts';
import type { TeamOpts } from '../launcher.ts';
import type { SignInWindow } from './terminal.ts';

/** What touches the PC or the network, so tests can stand in for it. */
export interface HelperDeps {
  fetch: typeof fetch;
  /** Run a command the user must see (a tool's own sign-in) in a new window on the PC, or `here`, in ScrutifAI's own
   *  window, when the PC has none to open. `cwd`: the folder it starts in. `lines`: what the window says first. The
   *  real one (agents/terminal.ts) answers with the window, which the sign-in closes when it is over. */
  openTerminal: (ctx: Ctx, title: string, file: string, args: string[], opts?: { cwd?: string; lines?: string[] }) =>
    'window' | 'here' | void | SignInWindow | Promise<'window' | 'here' | void | SignInWindow>;
  runTeam: (ctx: Ctx, opts: TeamOpts) => Promise<number>;
  /** How long a sign-in may take, and how often the helper looks whether it is done. */
  loginTimeoutMs: number;
  loginPollMs: number;
  /** How long a sign-in window stays open after the sign-in was seen as done, so the tool can finish what it was
   *  writing and show its last page in the browser (default 4 s). */
  signInGraceMs?: number;
  /** The launcher's poll interval (tests pass a small one). */
  teamPollMs?: number;
  /** How long an install may take (default 15 minutes). */
  installTimeoutMs?: number;
  /** The time limit of the one start (--version) that proves a new install runs (default 60 s). */
  startCheckMs?: number;
  /** How often the helper tells the server it is still working on a request (default 20 s). */
  heartbeatMs?: number;
}

/** One claimed request, as its handler sees it. */
export interface HelperCall {
  ctx: Ctx;
  /** The request's id. */
  id: string;
  /** The local server's address and SCRUTIFAI_LOCAL_TOKEN. */
  api: string;
  token: string;
  signal?: AbortSignal;
  /** Show a line in the web app while the request runs. Never throws. */
  progress: (message: string) => Promise<void>;
  deps: HelperDeps;
}

/** A returned string is the final message. A thrown Error fails the request with its message. `gone`: the request
 *  has ended on the server already (its asker stopped it), so the helper does not report an end for it. */
export type KindResult = void | string | { ok?: boolean; message?: string; result?: unknown; gone?: boolean };
export type KindHandler = (payload: Record<string, unknown>, call: HelperCall) => Promise<KindResult>;
