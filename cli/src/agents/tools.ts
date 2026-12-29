// The agent tools the app can install and connect (spec A1-A4), and the helper kinds `install_agent` and `agent_status`.
//
// A tool is installed the first time its kind of agent is picked, with `npm install --prefix ~/.scrutifai/agents`, at
// an exact version (pins.ts). Only that copy is ever run, for all four tools, also when the user has the tool on PATH
// (store.ts toolBin). A subscription tool then runs its own sign-in in a window on the PC: the sign-in lives in the
// user's home folder, so one the user already did with their own copy counts. An API key or a local model's address
// is saved in keys.json (store.ts) for opencode.
//
// Checked on 2026-12-22 from a scratch install of the pinned versions (no sign-in, no model call):
//   `claude auth login` and `claude auth status` exist. With an empty config folder `claude auth status` prints
//   {"loggedIn": false, ...} and exits 1. With a signed-in config it exits 0.
//   `codex login` and `codex login status` exist. With an empty CODEX_HOME `codex login status` prints "Not logged in"
//   and exits 1. Exit 0 when signed in is from Codex's docs: no account was signed in to here.
//   Gemini CLI has no sign-in command: the whole tool starts and shows its own list of sign-in methods, with "Sign in
//   with Google" first and marked. Run here in a real window with a throwaway home (fix round 7, X2): the window's
//   tool has a terminal on its input and output. With the method already chosen in its settings and no sign-in yet,
//   0.74.1 tries to sign in before its screen is up and shows "Failed to sign in ... run Gemini CLI in an interactive
//   terminal" above the same list. So ScrutifAI does not write Gemini's settings: the user presses Enter on the
//   list, and Gemini CLI saves the choice itself (read in its program, not run: that needs a key press).
// Credential files, from each tool's docs: ~/.claude/.credentials.json (CLAUDE_CONFIG_DIR), $CODEX_HOME/auth.json,
// ~/.gemini/oauth_creds.json. A sign-in counts as done when the file is there or the tool's status command exits 0.
// Gemini CLI has no status command, so its file is the whole check. Read in the program of 0.74.1: a Google sign-in
// is kept in <home>/.gemini/oauth_creds.json and read from there at every start, where <home> is GEMINI_CLI_HOME
// when that is set, else the user's home folder (`Storage.getOAuthCredsPath`, `fetchCachedCredentialsList`).
import { mkdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { childEnv, type Ctx } from '../env.ts';
import { detectHarnesses } from '../harnesses/index.ts';
import { needsKey, providerOf as providerDef } from '../harnesses/opencode.ts';
import { wait } from '../reconnect.ts';
import { writeNodeGuard } from '../shortcut.ts';
import { PINS } from './pins.ts';
import { agentsDir, markInstalled, readKeys, saveProvider, toolBin, toolFiles, unmarkInstalled } from './store.ts';
import type { HelperCall, KindResult } from './types.ts';
import { checkPayload, isApiKey, isBaseUrl, isModelId, isRegion, SAY, TOOL_IDS } from './validate.ts';

export type ToolId = (typeof TOOL_IDS)[number];
const pkgOf = (id: ToolId) => `${PINS[id].name}@${PINS[id].version}`;

export interface AgentTool {
  id: ToolId;
  /** The tool's own name. */
  name: string;
  /** What the app calls it on the Connect page. */
  label: string;
  /** The npm package with its exact version. */
  pkg: string;
  /** A subscription tool: whose account it signs in to, the sign-in command's arguments, the command that exits 0
   *  when signed in (when the tool has one), and the file a finished sign-in leaves behind. */
  account?: string;
  login?: string[];
  status?: string[];
  cred?: (ctx: Ctx) => string;
  /** What that file must hold to count as a sign-in, for a tool whose file is the only sign of one. */
  credHolds?: (content: unknown) => boolean;
  /** Plain lines the sign-in window says before the tool starts. */
  say?: string[];
  /** What to do in the window, said on the Connect page while the window is open (a tool that clears its window
   *  takes `say` away with it). Default: "Sign in to <account> there". */
  steps?: string;
}

export const AGENT_TOOLS: Record<ToolId, AgentTool> = {
  claude: { id: 'claude', name: 'Claude Code', label: 'Claude', pkg: pkgOf('claude'), account: 'Claude',
    login: ['auth', 'login'], status: ['auth', 'status'],
    cred: (ctx) => join(ctx.env.CLAUDE_CONFIG_DIR || join(ctx.home, '.claude'), '.credentials.json') },
  codex: { id: 'codex', name: 'Codex', label: 'ChatGPT', pkg: pkgOf('codex'), account: 'ChatGPT',
    login: ['login'], status: ['login', 'status'],
    cred: (ctx) => join(ctx.env.CODEX_HOME || join(ctx.home, '.codex'), 'auth.json') },
  // Gemini CLI has no sign-in command: the whole tool starts. `--skip-trust` is its own option (0.74.1 --help: "Trust
  // the current workspace for this session"): read in its program, it sets GEMINI_CLI_TRUST_WORKSPACE for that one
  // start and the answer comes from there before any file is read, so nothing is written to the user's list of
  // trusted folders. Run here up to its list of sign-in methods: no trust question came. Gemini CLI clears the
  // window and sets the window's title itself when its screen comes up, so the steps are said on the page (`steps`).
  gemini: { id: 'gemini', name: 'Gemini CLI', label: 'Gemini', pkg: pkgOf('gemini'), account: 'Google',
    login: ['--skip-trust'], cred: (ctx) => join(geminiHome(ctx), '.gemini', 'oauth_creds.json'), credHolds: geminiTokens,
    say: [
      'Gemini CLI starts now in an empty folder that ScrutifAI made. None of your files are in it.',
      'Press Enter on Sign in with Google. Press Enter again when it asks to open your browser.',
      'These steps stay on the Connect page. ScrutifAI closes this window when you are signed in.',
    ],
    steps: 'In it, press Enter on "Sign in with Google". A line there may say that the sign-in failed or that no method is selected: press Enter anyway. '
      + 'Press Enter again when it asks to open your browser, then pick your Google account. If it asks to trust the folder, say yes.' },
  opencode: { id: 'opencode', name: 'opencode', label: 'API key or local model', pkg: pkgOf('opencode') },
};

/** The home folder Gemini CLI uses: GEMINI_CLI_HOME when set, as in its own program. */
function geminiHome(ctx: Ctx): string { return ctx.env.GEMINI_CLI_HOME || ctx.home; }

/** Gemini CLI 0.74.1 writes the token set of its Google client into oauth_creds.json (read in its program:
 *  `cacheCredentials(tokens)`: access_token, refresh_token, scope, token_type, id_token, expiry_date), and on a start
 *  it hands the parsed file to that client, which needs one of the two tokens. Whether Google still takes the token
 *  is not known without asking Google, and this check asks nobody. */
function geminiTokens(v: unknown): boolean {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  return [o.refresh_token, o.access_token].some((t) => typeof t === 'string' && t.length > 0);
}

export const INSTALL_TIMEOUT_MS = 15 * 60_000;
const STATUS_TIMEOUT_MS = 20_000;

/** A subscription tool's credential file is there: a file, not a folder of that name, and for a tool with `credHolds`
 *  one that holds a sign-in (fix round 8, H-5). With `since`, it must also have been written at or after that moment
 *  (a sign-in done again). Only a file is read. Nothing is started. */
const CRED_MAX_BYTES = 1024 * 1024;
export function signedIn(ctx: Ctx, tool: AgentTool, since?: number): boolean {
  if (!tool.cred) return false;
  try {
    const file = tool.cred(ctx);
    const st = statSync(file);
    if (!st.isFile() || (since !== undefined && st.mtimeMs < since)) return false;
    if (!tool.credHolds) return true;
    return st.size > 0 && st.size <= CRED_MAX_BYTES && tool.credHolds(JSON.parse(readFileSync(file, 'utf8')));
  } catch { return false; }
}

/** The tool's own status command says it is signed in (exit 0). False when the tool has no such command. */
async function statusSaysSignedIn(ctx: Ctx, tool: AgentTool, exe: string): Promise<boolean> {
  if (!tool.status) return false;
  try {
    // In ScrutifAI's own folder for this sign-in, not the folder ScrutifAI was started in: a tool reads settings from
    // the folder it starts in (fix round 6, V-4).
    const dir = signInDir(ctx, tool.id);
    mkdirSync(dir, { recursive: true });
    return (await ctx.run(exe, tool.status, { timeoutMs: STATUS_TIMEOUT_MS, cwd: dir })).code === 0;
  } catch { return false; }
}

/** Signed in: the credential file, else the tool's own word for it (a sign-in kept somewhere else, like a keyring). */
export async function isSignedIn(ctx: Ctx, tool: AgentTool, exe: string): Promise<boolean> {
  return signedIn(ctx, tool) || statusSaysSignedIn(ctx, tool, exe);
}

const isFake = (ctx: Ctx, id: string) => detectHarnesses(ctx).some((f) => f.fake && f.harness.id === id);

// Two installs into one folder at once would clash: they run one after the other.
let installing: Promise<unknown> = Promise.resolve();
let inLine = 0;

/** The tool's command, installing the tool first when ScrutifAI has no copy of its own at the pinned version (a copy
 *  on PATH does not count). The install is stopped when it takes too long. `say` gets the lines for the user. */
const START_CHECK_MS = 60_000;
/** Codex's home for the one start that proves a new install runs. Every start of Codex, `--version` too, makes a temp
 *  folder in its home (<home>/tmp/arg0-...), and it takes that home from CODEX_HOME or from Windows itself, not from
 *  USERPROFILE or HOME. So this one start gets a home of ScrutifAI's own, and the user's ~/.codex is left alone. The
 *  sign-in check and a team's agents use the user's real Codex home: this folder is never theirs. */
export function codexCheckHome(ctx: Ctx): string { return join(agentsDir(ctx), 'start-check', 'codex'); }
/** The folder the start check runs in: ScrutifAI's own, and empty at every check. Never the folder ScrutifAI was
 *  started in, where a tool would read someone else's settings files (fix round 6, V-4). */
export function startCheckDir(ctx: Ctx): string { return join(agentsDir(ctx), 'start-check', 'cwd'); }

/** Start a newly installed tool once: its package's own `bin` entry with `--version`, through ctx.run (the real
 *  program, an argument list, no shell, without the install's token), with a time limit. True when it ended with 0.
 *  npm exits 0 when an optional package did not download, and a tool's program can be in one (Codex's is).
 *  Measured on the pinned versions (2026-12-22): each of the four prints its version and ends with 0, makes no network
 *  request, and writes at most its own settings folders. */
async function startsOnce(ctx: Ctx, id: ToolId, file: string, limit: number, signal?: AbortSignal): Promise<boolean> {
  let env: NodeJS.ProcessEnv | undefined;
  if (id === 'codex') {
    const home = codexCheckHome(ctx);
    mkdirSync(home, { recursive: true }); // Codex refuses a CODEX_HOME that is not there
    const own: NodeJS.ProcessEnv = { ...childEnv(ctx.env) };
    for (const key of Object.keys(own)) if (key.toUpperCase() === 'CODEX_HOME') delete own[key];
    own.CODEX_HOME = home;
    env = own;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<'late'>((r) => { timer = setTimeout(() => r('late'), limit + 2000); });
  try {
    const cwd = startCheckDir(ctx);
    rmSync(cwd, { recursive: true, force: true });
    mkdirSync(cwd, { recursive: true });
    const r = await Promise.race([ctx.run(file, ['--version'], env ? { timeoutMs: limit, signal, env, cwd } : { timeoutMs: limit, signal, cwd }), late]);
    return r !== 'late' && r.code === 0 && !r.timedOut;
  } catch { return false; } finally { clearTimeout(timer); }
}

/** Is there a folder at this path? Any error counts as "not there". */
function folderThere(path: string): boolean {
  try { return statSync(path).isDirectory(); } catch { return false; }
}

/** A `node_modules\.bin` folder in a folder above `dir` that is not inside the user's home folder, or null. On
 *  Windows npm puts each of them on the PATH of a package's install script, before the PC's own folders, and any
 *  signed-in user can make one in C:\ or C:\Users. A program in it would run in place of a real one that the
 *  script starts by name. (The home folder and the folders inside it are the user's own to write.)
 *
 *  Two walks. The path as it is written, and the real path: npm follows a junction or a link in the path and
 *  builds the PATH from the real folder upward, so a `.scrutifai` that is a junction to another drive has other
 *  folders above it. `there` is for tests. */
export function binAbove(ctx: Ctx, dir: string, there: (bin: string) => boolean = folderThere): string | null {
  const real = (p: string): string | null => { try { return realpathSync.native(p); } catch { return null; } };
  const under = (p: string, top: string) => {
    const a = p.toLowerCase();
    const b = top.toLowerCase();
    return a === b || a.startsWith(b.endsWith(sep) ? b : b + sep);
  };
  const above = (from: string): string[] => {
    const out: string[] = [];
    for (let d = dirname(from); ; d = dirname(d)) { out.push(d); if (dirname(d) === d) return out; }
  };
  const home = resolve(ctx.home);
  const written = above(resolve(dir));
  const walks: { folders: string[]; own: (d: string) => boolean }[] = [{ folders: written, own: (d) => under(d, home) }];
  const realDir = real(dir);
  if (realDir !== null) {
    // The user's own folders by their real places: the real home folder with what is inside it, and the real
    // place of each folder of the written path that is inside the home folder.
    const realHome = real(home);
    const ownPlaces = written.filter((d) => under(d, home)).map(real).filter((d): d is string => d !== null).map((d) => d.toLowerCase());
    walks.push({ folders: above(realDir), own: (d) => (realHome !== null && under(d, realHome)) || ownPlaces.includes(d.toLowerCase()) });
  }
  for (const walk of walks) {
    for (const d of walk.folders) {
      if (walk.own(d)) continue;
      const bin = join(d, 'node_modules', '.bin');
      if (there(bin)) return bin;
    }
  }
  return null;
}

export async function installTool(ctx: Ctx, tool: AgentTool,
  o: { say: (line: string) => Promise<void> | void; timeoutMs?: number; startCheckMs?: number; signal?: AbortSignal }): Promise<string> {
  const closed = () => new Error('ScrutifAI was closed before the install finished. Start it again and press Connect.');
  const have = toolBin(ctx, tool.id);
  if (have) return have;
  const npm = ctx.which('npm');
  if (!npm) throw new Error('ScrutifAI could not find npm on this PC. It comes with Node.js. Install Node.js, start ScrutifAI again, then try again.');
  if (inLine > 0) await o.say(`Waiting for another install to finish. ${tool.name} is next.`);
  inLine++;
  const run = installing.then(async () => {
    const again = toolBin(ctx, tool.id); // an install that was waiting in line may have brought it
    if (again) return again;
    if (o.signal?.aborted) throw closed();
    await o.say(`Installing ${tool.name}. This can take a few minutes.`);
    const dir = agentsDir(ctx);
    mkdirSync(dir, { recursive: true });
    const limit = o.timeoutMs ?? INSTALL_TIMEOUT_MS;
    // npm gives a package's install script a PATH that begins with the node_modules\.bin of this folder and then of
    // every folder above it, up to C:\node_modules\.bin, which any signed-in user of a Windows PC can make. A script
    // that runs `node` by name takes the first one it finds. This file makes the first one ScrutifAI's own: it
    // starts the Node npm itself runs with (shortcut.ts NODE_GUARD). Written before every install (ZF-1).
    if (ctx.platform === 'win32') {
      try { writeNodeGuard(dir); } catch { throw new Error(`ScrutifAI could not write to its tools folder (${dir}). Check that the folder is yours to write, then try again.`); }
      // That file answers only `node` started through cmd.exe. Any other name a script starts (git, tar, a node.exe
      // started without a shell) is still looked for in the folders above first. So when one of those folders is
      // there, outside the home folder, nothing is installed. This narrows the hole and does not close it: a folder
      // made after this look, while npm runs, is not seen (late review L1).
      const planted = binAbove(ctx, dir);
      if (planted) throw new Error(`To install ${tool.name}, first remove the folder ${planted}: a program in it could run in place of a real one during the install.`);
    }
    // Until npm has run to the end, nothing in the folder counts as this tool (store.ts markInstalled).
    unmarkInstalled(ctx, tool.id);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<'late'>((r) => { timer = setTimeout(() => r('late'), limit + 2000); });
    // ctx.run stops the command when the time is up. The race ends the wait even if it could not.
    // npm 11 warns about install scripts it did not run and still exits 0: the tools work without them.
    // ScrutifAI closing (Ctrl+C in its window) stops the install: the next start installs again.
    // --save-exact: the folder's package.json then names the same exact version as its lock file, not a `^` range.
    // Started in that same folder (V-4): no file of the folder ScrutifAI was started in is npm's to read.
    const r = await Promise.race([ctx.run(npm, ['install', '--prefix', dir, '--no-fund', '--no-audit', '--save-exact', tool.pkg], { timeoutMs: limit, signal: o.signal, cwd: dir }), late]);
    clearTimeout(timer);
    if (o.signal?.aborted) throw closed();
    if (r === 'late' || r.timedOut) {
      throw new Error(`Installing ${tool.name} took too long and was stopped. Check your internet connection and try again.`);
    }
    const files = r.code === 0 ? toolFiles(ctx, tool.id) : null;
    if (files) {
      if (!(await startsOnce(ctx, tool.id, files, o.startCheckMs ?? START_CHECK_MS, o.signal))) {
        if (o.signal?.aborted) throw closed();
        throw new Error(`${tool.name} was installed but it does not start on this PC. Part of it may not have downloaded. Check your internet connection and try again.`);
      }
      if (o.signal?.aborted) throw closed();
      markInstalled(ctx, tool.id);
    }
    const exe = r.code === 0 ? toolBin(ctx, tool.id) : null;
    if (r.code === 0 && !exe) {
      // npm said it worked but the tool's program is not there. Claude Code and opencode get theirs from an install
      // script, which an npm setting on this PC can switch off.
      throw new Error(`${tool.name} was downloaded but its program is missing. If npm on this PC is set to skip install scripts (ignore-scripts), switch that off and try again.`);
    }
    if (r.code !== 0 || !exe) {
      const last = r.stderr.trim().split('\n').pop()?.trim().slice(0, 200);
      throw new Error(`${tool.name} could not be installed. Check your internet connection and try again.${last ? ` (${last})` : ''}`);
    }
    return exe;
  }).finally(() => { inLine--; });
  installing = run.catch(() => undefined);
  return run;
}

const ensureInstalled = (call: HelperCall, tool: AgentTool) =>
  installTool(call.ctx, tool, { say: call.progress, timeoutMs: call.deps.installTimeoutMs, startCheckMs: call.deps.startCheckMs, signal: call.signal });

/** For the `team` and `worker` commands: a tool the user has on PATH is one they use, so ScrutifAI's own pinned copy
 *  of it is installed the first time (only that copy is ever run). A failed install is said and the others go on. */
export async function ensurePinnedTools(ctx: Ctx): Promise<void> {
  if (ctx.env.SCRUTIFAI_FAKE_HARNESS) return;
  for (const id of ['claude', 'codex', 'gemini'] as const) {
    if (toolBin(ctx, id) || !ctx.which(id)) continue;
    const tool = AGENT_TOOLS[id];
    ctx.out(`ScrutifAI runs its own copy of ${tool.name} (version ${PINS[id].version}), with your sign-in.`);
    try { await installTool(ctx, tool, { say: (l) => { ctx.out(l); } }); } catch (e) { ctx.out((e as Error).message); }
  }
}

/** The folder a tool's sign-in starts in: ScrutifAI's own, with nothing in it. Never the folder ScrutifAI was started
 *  in (Gemini's sign-in is the whole Gemini CLI, which reads the folder it starts in and asks to trust it). */
export function signInDir(ctx: Ctx, id: ToolId): string { return join(agentsDir(ctx), 'sign-in', id); }

const SIGNED_IN_GRACE_MS = 4000;

/** The sign-in that is waited for now, per tool of an install. A newer one for the same tool ends the earlier wait:
 *  its window is closed for the new one (terminal.ts), so nobody can finish it. */
const WAITING = new Map<string, AbortController>();

/** Start the tool's own sign-in and wait until it is done, at most deps.loginTimeoutMs. `again`: the user pressed
 *  "Connect again", so a sign-in that is already there is done once more (a saved one can be old or cancelled).
 *  The window ScrutifAI opened for it is closed when the wait is over, however it ends (terminal.ts). */
async function signIn(call: HelperCall, tool: AgentTool, exe: string, again: boolean): Promise<KindResult> {
  const { ctx, deps } = call;
  const ready = { message: `${tool.label} is ready.`, result: { tool: tool.id } };
  if (!again && await isSignedIn(ctx, tool, exe)) return ready;
  // Done again: the credential file must be written anew (file times can be coarser than the clock: a second of
  // slack). A tool that keeps no file is asked by its status command.
  const since = again ? Date.now() - 1000 : undefined;
  const hadFile = signedIn(ctx, tool);
  const dir = signInDir(ctx, tool.id);
  mkdirSync(dir, { recursive: true });
  // An earlier sign-in to the same account that is still waited for ends now, before its window is closed.
  const mine = new AbortController();
  WAITING.get(dir)?.abort();
  WAITING.set(dir, mine);
  const stop = call.signal ? AbortSignal.any([call.signal, mine.signal]) : mine.signal;
  const opened = await deps.openTerminal(ctx, `Sign in to ${tool.account}`, exe, tool.login ?? [], { cwd: dir, lines: tool.say });
  const win = opened && typeof opened === 'object' ? opened : undefined;
  const where = win ? win.where : opened;
  let done = false;
  try {
    await call.progress(tool.steps
      ? `${where === 'here' ? `Sign in to ${tool.account} in ScrutifAI's window on this PC.` : 'A window opened on this PC.'} ${tool.steps} Then come back here.`
      : where === 'here'
        ? `Sign in to ${tool.account} in ScrutifAI's window on this PC, then come back here.`
        : `A window opened on this PC. Sign in to ${tool.account} there, then come back here.`);
    const end = Date.now() + deps.loginTimeoutMs;
    for (let n = 0; ; n++) {
      // The status command starts the tool, so it is asked on every fifth look only.
      if (signedIn(ctx, tool, since) || n % 5 === 4 && !(again && hadFile) && await statusSaysSignedIn(ctx, tool, exe)) {
        done = true;
        return ready;
      }
      if (call.signal?.aborted) throw new Error('ScrutifAI was closed before the sign-in finished. Start it again and press Connect.');
      if (mine.signal.aborted) throw new Error(`This sign-in to ${tool.account} was replaced by a newer one. Use the newer window.`);
      if (Date.now() > end) throw new Error(`The sign-in to ${tool.account} was not finished. Press Connect to try again.`);
      await wait(deps.loginPollMs, stop);
    }
  } finally {
    if (WAITING.get(dir) === mine) WAITING.delete(dir);
    // Done: the answer does not wait. The tool gets a moment to finish its files and its last page in the browser,
    // then its window goes (at once when ScrutifAI closes: helper.ts closeSignInWindows). Not done: the window goes
    // now, so it holds nothing a next try needs.
    if (win && done) void wait(deps.signInGraceMs ?? SIGNED_IN_GRACE_MS, call.signal).then(() => win.close()).catch(() => undefined);
    else if (win) await win.close().catch(() => undefined);
  }
}

const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '');

/** The provider, model, key, address and region of an opencode request, checked. Throws what the page should say. */
function providerOf(ctx: Ctx, payload: Record<string, unknown>) {
  const id = text(payload.provider);
  const def = providerDef(id);
  if (!def) throw new Error(SAY.provider);
  const model = text(payload.model);
  if (!model) throw new Error('Type the model\'s name, as the provider writes it, with no spaces.');
  // The team's model id is provider/model, at most 80 characters (api/routes/teams.py ModelIn).
  if (!isModelId(model) || !isModelId(`${id}/${model}`)) throw new Error(SAY.model);
  const apiKey = text(payload.apiKey);
  if (apiKey && !isApiKey(apiKey)) throw new Error(SAY.apiKey);
  const baseUrl = text(payload.baseUrl).replace(/\/+$/, '');
  const region = text(payload.region).toLowerCase();
  if (region && !isRegion(region)) throw new Error(SAY.region);
  const saved = readKeys(ctx)[id];
  if (needsKey(def) && !apiKey && !saved?.apiKey) throw new Error(`Type your ${def.name} API key.`);
  if (baseUrl && !isBaseUrl(baseUrl) || !def.builtin && !def.baseUrl && !baseUrl && !saved?.baseUrl) throw new Error(SAY.baseUrl);
  // An address is only taken for a provider whose address is typed, a region only for one that has regions.
  return { id, def, model, apiKey: apiKey || undefined, baseUrl: needsKey(def) ? undefined : baseUrl || undefined,
    region: def.region ? region || undefined : undefined };
}

const PROVIDER_ASK_MS = 10_000;

/** Ask a provider with one fixed address (Scaleway) if it takes the key and has the model, before "is ready" is said:
 *  a client's team died at its first message because a typed name was not one of Scaleway's (2026-12-29). Returns the
 *  provider's models, or null when it gave no usable answer (down, or reached only through a proxy opencode knows).
 *  Throws what the page should say when the key or the name is wrong. */
async function askProvider(fetchFn: typeof fetch, name: string, baseUrl: string, apiKey: string, model: string): Promise<string[] | null> {
  let known: string[];
  try {
    const res = await fetchFn(`${baseUrl}/models`, { signal: AbortSignal.timeout(PROVIDER_ASK_MS), redirect: 'error',
      headers: { accept: 'application/json', authorization: `Bearer ${apiKey}` } });
    if (res.status === 401 || res.status === 403) known = [];
    else {
      const body = res.ok ? await res.json() as { data?: unknown } : null;
      if (!Array.isArray(body?.data)) return null;
      known = body.data.map((m) => (m as { id?: unknown } | null)?.id).filter(isModelId);
      if (!known.length) return null;
    }
  } catch { return null; }
  if (!known.length) throw new Error(`${name} did not accept that key. Check that you pasted the secret key, and that it may use ${name}'s AI models. If the key is for one project only, choose Another provider and type that project's address: ${baseUrl.replace(/\/v1$/, '/<project id>/v1')}`);
  if (known.includes(model)) return known;
  const words = model.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2);
  const hits = (id: string) => words.filter((w) => id.toLowerCase().includes(w)).length;
  const best = Math.max(...known.map(hits));
  throw new Error(`${name} has no model called ${model}. ${best
    ? `Did you mean one of these? ${known.filter((id) => hits(id) === best).join(', ')}` : `Its models: ${known.join(', ')}`}`);
}

/** Helper kind `install_agent` {tool: claude|codex|gemini, again?} or {tool: opencode, provider, model, apiKey?,
 *  baseUrl?, region?}. */
export async function installAgent(payload: Record<string, unknown>, call: HelperCall): Promise<KindResult> {
  checkPayload(payload);
  const id = text(payload.tool);
  if (!Object.hasOwn(AGENT_TOOLS, id)) throw new Error(SAY.tool);
  const tool = AGENT_TOOLS[id as ToolId];
  const { ctx } = call;
  if (tool.id !== 'opencode') {
    if (isFake(ctx, tool.id)) return { message: `${tool.label} is ready.`, result: { tool: tool.id } };
    return signIn(call, tool, await ensureInstalled(call, tool), payload.again === true);
  }
  const p = providerOf(ctx, payload); // before the install: a missing key is said at once
  const check = Boolean(p.def.keyOnly) && !isFake(ctx, tool.id);
  const known = check ? await askProvider(call.deps.fetch, p.def.name, p.def.baseUrl!, (p.apiKey ?? readKeys(ctx)[p.id]?.apiKey)!, p.model) : null;
  if (!isFake(ctx, tool.id)) await ensureInstalled(call, tool);
  const saved = await saveProvider(ctx, p.id, { apiKey: p.apiKey, baseUrl: p.baseUrl, region: p.region, model: p.model, defaultBaseUrl: p.def.baseUrl,
    known: known ?? undefined });
  return {
    message: check && !known ? `${p.model} (${p.def.name}) is saved. ScrutifAI could not ask ${p.def.name} if the key and the model name are right.`
      : `${p.model} (${p.def.name}) is ready.${saved.keyDropped ? ' The address changed, so the key saved for the old address was removed.' : ''}`,
    result: { tool: 'opencode', model: `${p.id}/${p.model}` },
  };
}

export interface AgentState {
  tool: ToolId; name: string; kind: 'subscription' | 'key'; installed: boolean; ready: boolean;
  models: { id: string; name: string }[];
}

/** Helper kind `agent_status`: the agents on this PC. Ready means a team member can run with it now. Never a key. */
export async function agentStatus(ctx: Ctx): Promise<{ agents: AgentState[] }> {
  const found = detectHarnesses(ctx);
  return { agents: await Promise.all(TOOL_IDS.map(async (id) => {
    const tool = AGENT_TOOLS[id];
    const f = found.find((x) => x.harness.id === id);
    const models = f ? f.harness.models(ctx).map((m) => ({ id: m.id, name: m.name })) : [];
    const ready = Boolean(f) && (id === 'opencode' ? models.length > 0 : f!.fake || await isSignedIn(ctx, tool, f!.exe));
    return { tool: id, name: tool.label, kind: id === 'opencode' ? 'key' as const : 'subscription' as const, installed: Boolean(f), ready,
      models: ready ? models : [] };
  })) };
}
