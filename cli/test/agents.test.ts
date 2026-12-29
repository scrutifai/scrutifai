// The helper's kinds that set agents up on the PC (spec A1-A5): install_agent, agent_status, list_local_models.
// Nothing is installed and no real command runs: npm, the sign-in window and the network are injected.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { PINS } from '../src/agents/pins.ts';
import { agentsDir, keysPath, markInstalled, readKeys, saveProvider, toolBin } from '../src/agents/store.ts';
import { AGENT_TOOLS, agentStatus, binAbove, ensurePinnedTools, installAgent, installTool, signedIn, type ToolId } from '../src/agents/tools.ts';
import { listLocalModels, localModels } from '../src/agents/local-models.ts';
import { terminalSpec } from '../src/agents/terminal.ts';
import type { HelperCall, HelperDeps } from '../src/agents/types.ts';
import { runCommand, spawnSpec, type RunResult } from '../src/env.ts';
import { plantTool, tempCtx, TOOL_ENTRY, type TestCtx } from './helpers.ts';
import { NODE_GUARD } from '../src/shortcut.ts';

type Opened = { title: string; file: string; args: string[] };
type Npm = (ctx: TestCtx, args: string[], o?: { timeoutMs?: number }) => RunResult | Promise<RunResult>;

const toolOf = (file: string) => (Object.keys(AGENT_TOOLS) as ToolId[]).find((id) => file.replace(/\\/g, '/').split('/').pop()!.startsWith(id));
/** Where a tool's real program is after an install by ScrutifAI. */
const entryOf = (ctx: TestCtx, id: ToolId) =>
  join(agentsDir(ctx), 'node_modules', ...PINS[id].name.split('/'), ...TOOL_ENTRY[id].split('/').filter((x) => x !== '.'));

/** A ctx with npm on PATH whose `npm install` puts the tool where a real one would. A tool's own status command
 *  (`claude auth status`, `codex login status`) says "not signed in" unless the tool is in `statusOk`. */
function world(o: { platform?: NodeJS.Platform; onPath?: string[]; own?: ToolId[]; npm?: Npm; env?: Record<string, string> } = {}) {
  const platform = o.platform ?? 'linux';
  const holder: { ctx?: TestCtx } = {};
  const statusOk = new Set<string>();
  const ctx = tempCtx({ platform, onPath: ['npm', ...(o.onPath ?? [])], env: o.env, run: (file, args, opts) => {
    if (/npm/.test(file)) {
      if (o.npm) return o.npm(holder.ctx!, args, opts);
      const tool = Object.values(AGENT_TOOLS).find((t) => t.pkg === args.at(-1))!;
      plantTool(holder.ctx!, tool.id, { mark: false }); // npm brings the files: ScrutifAI itself marks the install as finished
      return { code: 0, stdout: 'added 1 package', stderr: '' };
    }
    if (args.at(-1) === 'status') return { code: statusOk.has(toolOf(file) ?? '') ? 0 : 1, stdout: '', stderr: '' };
    return { code: 0, stdout: '', stderr: '' };
  } });
  holder.ctx = ctx;
  for (const id of o.own ?? []) plantTool(ctx, id); // ScrutifAI's own copy, at the pinned version
  const progress: string[] = [];
  const opened: Opened[] = [];
  const deps: HelperDeps = {
    fetch: async () => { throw new Error('no network in tests'); },
    openTerminal: (_c, title, file, args) => { opened.push({ title, file, args }); return 'window'; },
    runTeam: async () => 0,
    loginTimeoutMs: 400, loginPollMs: 5,
  };
  const call: HelperCall = { ctx, id: 'req-1', api: 'http://127.0.0.1:1', token: 'local', progress: async (m) => { progress.push(m); }, deps };
  return { ctx, call, deps, progress, opened, statusOk };
}
const npmRuns = (ctx: TestCtx) => ctx.ran.filter((r) => /npm/.test(r.file));
function touch(path: string, content = '{}') { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, content); }
/** Gemini CLI's credentials file after a Google sign-in, as 0.74.1 writes it (the token set of its Google client). */
const GEMINI_SIGNED_IN = JSON.stringify({ access_token: 'ya29.test', refresh_token: '1//test', scope: 'openid', token_type: 'Bearer', expiry_date: 1_800_000_000_000 }, null, 2);

test('the tools: one npm package each, every one at an exact version', () => {
  assert.deepEqual(Object.fromEntries(Object.values(AGENT_TOOLS).map((t) => [t.id, t.pkg])), {
    claude: '@anthropic-ai/claude-code@2.1.355', codex: '@openai/codex@0.179.0', gemini: '@google/gemini-cli@0.74.1',
    opencode: 'opencode-ai@1.19.5' });
  for (const t of Object.values(AGENT_TOOLS)) assert.match(t.pkg, /@\d+\.\d+\.\d+$/, t.pkg);
});

test('install_agent codex: installed into ~/.scrutifai/agents the first time, then its own sign-in, then ready', async () => {
  const w = world();
  try {
    // the user signs in in the window that opens
    w.deps.openTerminal = (_c, title, file, args) => {
      w.opened.push({ title, file, args });
      setTimeout(() => touch(join(w.ctx.home, '.codex', 'auth.json')), 30);
    };
    const out = await installAgent({ tool: 'codex' }, w.call);
    const dir = agentsDir(w.ctx);
    assert.deepEqual(npmRuns(w.ctx).map((r) => r.args), [['install', '--prefix', dir, '--no-fund', '--no-audit', '--save-exact', '@openai/codex@0.179.0']]);
    // the sign-in runs the tool's real program (the `bin` entry of its package.json), never a .cmd file
    assert.deepEqual(w.opened, [{ title: 'Sign in to ChatGPT', file: join(dir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js'), args: ['login'] }]);
    assert.deepEqual(w.progress, [
      'Installing Codex. This can take a few minutes.',
      'A window opened on this PC. Sign in to ChatGPT there, then come back here.',
    ]);
    assert.deepEqual(out, { message: 'ChatGPT is ready.', result: { tool: 'codex' } });
  } finally { w.ctx.cleanup(); }
});

test('install_agent: npm gets fixed words and the pinned package, and no switch that runs install scripts', async () => {
  const w = world();
  try {
    w.deps.openTerminal = () => { touch(join(w.ctx.home, '.claude', '.credentials.json')); };
    await installAgent({ tool: 'claude' }, w.call);
    const args = npmRuns(w.ctx)[0].args;
    assert.deepEqual(args, ['install', '--prefix', agentsDir(w.ctx), '--no-fund', '--no-audit', '--save-exact', '@anthropic-ai/claude-code@2.1.355']);
    assert.ok(!args.some((a) => /script|foreground|unsafe/i.test(a)));
  } finally { w.ctx.cleanup(); }
});

test('install_agent: npm 11 warns about install scripts it did not run and exits 0, and that is not a failure', async () => {
  const w = world({ npm: (ctx) => {
    plantTool(ctx, 'codex');
    return { code: 0, stdout: 'added 1 package', stderr: 'npm warn install scripts not yet covered by allowScripts: @openai/codex' };
  } });
  try {
    w.deps.openTerminal = () => { touch(join(w.ctx.home, '.codex', 'auth.json')); };
    assert.deepEqual(await installAgent({ tool: 'codex' }, w.call), { message: 'ChatGPT is ready.', result: { tool: 'codex' } });
  } finally { w.ctx.cleanup(); }
});

test('install_agent claude: ScrutifAI\'s copy is there and signed in means nothing to install and no sign-in', async () => {
  const w = world({ own: ['claude'] });
  try {
    touch(join(w.ctx.home, '.claude', '.credentials.json'));
    assert.deepEqual(await installAgent({ tool: 'claude' }, w.call), { message: 'Claude is ready.', result: { tool: 'claude' } });
    assert.deepEqual(npmRuns(w.ctx), []);
    assert.deepEqual(w.opened, []);
    assert.deepEqual(w.progress, []);
  } finally { w.ctx.cleanup(); }
});

test('install_agent claude: installed but signed out starts `claude auth login`', async () => {
  const w = world({ own: ['claude'], platform: 'win32' });
  try {
    let opts: { cwd?: string; lines?: string[] } | undefined;
    w.deps.openTerminal = (_c, title, file, args, o) => {
      w.opened.push({ title, file, args });
      opts = o;
      touch(join(w.ctx.home, '.claude', '.credentials.json'));
    };
    assert.equal(signedIn(w.ctx, AGENT_TOOLS.claude), false);
    await installAgent({ tool: 'claude' }, w.call);
    assert.deepEqual(npmRuns(w.ctx), []);
    assert.equal(w.opened.length, 1);
    // no sign-in starts in the folder ScrutifAI was started in
    assert.deepEqual(opts, { cwd: join(agentsDir(w.ctx), 'sign-in', 'claude'), lines: undefined });
    assert.equal(existsSync(opts!.cwd!), true);
    assert.deepEqual([w.opened[0].title, w.opened[0].args], ['Sign in to Claude', ['auth', 'login']]);
  } finally { w.ctx.cleanup(); }
});

test('a tool on PATH is never run: ScrutifAI installs and uses its own pinned copy of all four tools', async () => {
  const w = world({ onPath: ['claude', 'codex', 'gemini', 'opencode'] });
  try {
    for (const id of ['claude', 'codex', 'gemini', 'opencode'] as const) assert.equal(toolBin(w.ctx, id), null, id);
    assert.deepEqual((await agentStatus(w.ctx)).agents.map((a) => a.installed), [false, false, false, false]);
    // the user signed in with their own copy before: the pinned copy uses that sign-in
    touch(join(w.ctx.home, '.claude', '.credentials.json'));
    touch(join(w.ctx.home, '.codex', 'auth.json'));
    touch(join(w.ctx.home, '.gemini', 'oauth_creds.json'), GEMINI_SIGNED_IN);
    for (const id of ['claude', 'codex', 'gemini'] as const) {
      const out = await installAgent({ tool: id }, w.call);
      assert.deepEqual(out, { message: `${AGENT_TOOLS[id].label} is ready.`, result: { tool: id } });
      assert.equal(toolBin(w.ctx, id), entryOf(w.ctx, id));
    }
    assert.deepEqual(npmRuns(w.ctx).map((r) => r.args.at(-1)), ['@anthropic-ai/claude-code@2.1.355', '@openai/codex@0.179.0', '@google/gemini-cli@0.74.1']);
    assert.deepEqual(w.opened, []); // no second sign-in
    // nothing that was run is the copy on PATH
    const onPath = (['claude', 'codex', 'gemini', 'opencode'] as const).map((id) => w.ctx.which(id)!);
    assert.equal(onPath.length, 4);
    assert.ok(!w.ctx.ran.some((r) => onPath.includes(r.file)), JSON.stringify(w.ctx.ran.map((r) => r.file)));
    // the one start that proves a new install runs is of ScrutifAI's own copy
    assert.deepEqual(w.ctx.ran.filter((r) => r.args.includes('--version')).map((r) => r.file), [entryOf(w.ctx, 'claude'), entryOf(w.ctx, 'codex'), entryOf(w.ctx, 'gemini')]);
  } finally { w.ctx.cleanup(); }
});

test('ScrutifAI\'s own copy at another version than the pin is not run either: the pinned one is installed over it', async () => {
  const w = world();
  try {
    for (const id of ['claude', 'codex', 'gemini', 'opencode'] as const) {
      plantTool(w.ctx, id, { version: '0.0.1' });
      assert.equal(toolBin(w.ctx, id), null, id);
    }
    touch(join(w.ctx.home, '.gemini', 'oauth_creds.json'), GEMINI_SIGNED_IN);
    await installAgent({ tool: 'gemini' }, w.call);
    assert.deepEqual(npmRuns(w.ctx).map((r) => r.args.at(-1)), ['@google/gemini-cli@0.74.1']);
    assert.equal(toolBin(w.ctx, 'gemini'), entryOf(w.ctx, 'gemini'));
  } finally { w.ctx.cleanup(); }
});

test('an install that npm calls done but that left no program says what to check', async () => {
  const w = world({ npm: () => ({ code: 0, stdout: 'added 1 package', stderr: '' }) });
  try {
    await assert.rejects(installAgent({ tool: 'claude' }, w.call),
      /^Error: Claude Code was downloaded but its program is missing\. If npm on this PC is set to skip install scripts \(ignore-scripts\), switch that off and try again\.$/);
  } finally { w.ctx.cleanup(); }
});

test('team and worker from the command line: a tool the user has on PATH gets ScrutifAI\'s pinned copy on first use', async () => {
  const w = world({ onPath: ['claude', 'gemini'] });
  try {
    await ensurePinnedTools(w.ctx);
    assert.deepEqual(npmRuns(w.ctx).map((r) => r.args.at(-1)), ['@anthropic-ai/claude-code@2.1.355', '@google/gemini-cli@0.74.1']); // not Codex: the user has none
    assert.equal(toolBin(w.ctx, 'claude'), entryOf(w.ctx, 'claude'));
    assert.ok(w.ctx.lines.some((l) => l === 'ScrutifAI runs its own copy of Claude Code (version 2.1.355), with your sign-in.'));
    await ensurePinnedTools(w.ctx); // already there: nothing more
    assert.equal(npmRuns(w.ctx).length, 2);
  } finally { w.ctx.cleanup(); }
});

test('the stand-in agent of the tests installs nothing', async () => {
  const w = world({ onPath: ['claude', 'codex', 'gemini'], env: { SCRUTIFAI_FAKE_HARNESS: '1' } });
  try {
    await ensurePinnedTools(w.ctx);
    assert.deepEqual(npmRuns(w.ctx), []);
    assert.deepEqual(w.ctx.lines, []);
  } finally { w.ctx.cleanup(); }
});

test('team from the command line: a pinned copy that cannot be installed is said, and the other tools go on', async () => {
  const w = world({ onPath: ['claude', 'codex'], npm: (ctx, args) => {
    if (args.at(-1) === AGENT_TOOLS.claude.pkg) return { code: 1, stdout: '', stderr: 'npm ERR! network' };
    plantTool(ctx, 'codex');
    return { code: 0, stdout: '', stderr: '' };
  } });
  try {
    await ensurePinnedTools(w.ctx);
    assert.ok(w.ctx.lines.some((l) => /Claude Code could not be installed/.test(l)));
    assert.equal(toolBin(w.ctx, 'claude'), null);
    assert.equal(toolBin(w.ctx, 'codex'), entryOf(w.ctx, 'codex'));
  } finally { w.ctx.cleanup(); }
});

test('a tool whose sign-in is kept outside the file (a keyring) is signed in when its own status command says so', async () => {
  const w = world({ own: ['codex'] });
  try {
    // no auth.json is ever written: `codex login status` turns to "signed in" after the user signs in
    w.deps.openTerminal = (_c, title, file, args) => { w.opened.push({ title, file, args }); setTimeout(() => w.statusOk.add('codex'), 20); };
    assert.deepEqual(await installAgent({ tool: 'codex' }, w.call), { message: 'ChatGPT is ready.', result: { tool: 'codex' } });
    assert.equal(w.opened.length, 1);
    assert.ok(w.ctx.ran.some((r) => r.args.join(' ') === 'login status'));
    // and the next press needs no sign-in at all
    assert.deepEqual(await installAgent({ tool: 'codex' }, w.call), { message: 'ChatGPT is ready.', result: { tool: 'codex' } });
    assert.equal(w.opened.length, 1);
    assert.equal((await agentStatus(w.ctx)).agents[1].ready, true);
  } finally { w.ctx.cleanup(); }
});

test('Connect again signs in once more, even with an old sign-in file on the PC', async () => {
  const w = world({ own: ['codex'] });
  try {
    const cred = join(w.ctx.home, '.codex', 'auth.json');
    touch(cred);
    const hourAgo = new Date(Date.now() - 3_600_000);
    utimesSync(cred, hourAgo, hourAgo);
    // nobody signs in: the old file does not count
    await assert.rejects(installAgent({ tool: 'codex', again: true }, w.call), /The sign-in to ChatGPT was not finished/);
    assert.equal(w.opened.length, 1);
    // the user signs in: the tool writes its file anew
    w.deps.openTerminal = (_c, title, file, args) => { w.opened.push({ title, file, args }); setTimeout(() => touch(cred), 20); };
    assert.deepEqual(await installAgent({ tool: 'codex', again: true }, w.call), { message: 'ChatGPT is ready.', result: { tool: 'codex' } });
    assert.equal(w.opened.length, 2);
    // without "again" the sign-in that is there is enough
    assert.deepEqual(await installAgent({ tool: 'codex' }, w.call), { message: 'ChatGPT is ready.', result: { tool: 'codex' } });
    assert.equal(w.opened.length, 2);
  } finally { w.ctx.cleanup(); }
});

// Fix round 7 (X5): the first request used to stay "running" on the page until its ten minutes were over.
test('a second Connect for the same tool ends the first one at once, with a plain sentence', async () => {
  const w = world({ own: ['codex', 'claude'] });
  const ac = new AbortController();
  try {
    w.deps.loginTimeoutMs = 60_000;
    w.deps.loginPollMs = 30_000; // a wait this long ends only when it is told to
    const closed: number[] = [];
    let n = 0;
    w.deps.openTerminal = () => { const k = ++n; return { where: 'window', close: async () => { closed.push(k); } }; };
    const end = (p: Promise<unknown>) => p.then(() => 'ready', (e) => (e as Error).message);
    const waiting = async (count: number) => { for (let i = 0; i < 400 && w.progress.length < count; i++) await new Promise((r) => setTimeout(r, 5)); };
    const first = end(installAgent({ tool: 'codex' }, { ...w.call, signal: ac.signal }));
    await waiting(1);
    const other = end(installAgent({ tool: 'claude' }, { ...w.call, id: 'req-2', signal: ac.signal }));
    await waiting(2);
    const started = Date.now();
    const second = end(installAgent({ tool: 'codex', again: true }, { ...w.call, id: 'req-3', signal: ac.signal }));
    assert.equal(await first, 'This sign-in to ChatGPT was replaced by a newer one. Use the newer window.');
    assert.ok(Date.now() - started < 3000, 'the first request waited');
    await waiting(3);
    assert.deepEqual(closed, [1]); // its window is closed, the other tool's and the newer one stay
    // the newer sign-in and the other tool's are still waited for
    const still = await Promise.race([second, other, new Promise((r) => setTimeout(() => r('waiting'), 150))]);
    assert.equal(still, 'waiting');
    ac.abort();
    assert.match(await second as string, /closed before the sign-in finished/);
    assert.match(await other as string, /closed before the sign-in finished/);
    // a sign-in after a replaced one is not replaced by what is over
    w.deps.loginTimeoutMs = 100;
    w.deps.loginPollMs = 5;
    await assert.rejects(installAgent({ tool: 'codex' }, w.call), /The sign-in to ChatGPT was not finished/);
  } finally { ac.abort(); w.ctx.cleanup(); }
});

test('a sign-in that runs in ScrutifAI\'s own window says so on the page', async () => {
  const w = world({ own: ['claude'] });
  try {
    w.deps.openTerminal = () => { touch(join(w.ctx.home, '.claude', '.credentials.json')); return 'here'; };
    await installAgent({ tool: 'claude' }, w.call);
    assert.deepEqual(w.progress, ['Sign in to Claude in ScrutifAI\'s window on this PC, then come back here.']);
  } finally { w.ctx.cleanup(); }
});

test('install_agent gemini: Gemini CLI opens to sign in, its settings are left alone, and the page says what to press', async () => {
  const w = world();
  try {
    touch(join(w.ctx.home, '.gemini', 'settings.json'), JSON.stringify({ theme: 'Dark' }));
    let opts: { cwd?: string; lines?: string[] } | undefined;
    let inFolder: string[] | undefined;
    w.deps.openTerminal = (_c, title, file, args, o) => {
      w.opened.push({ title, file, args });
      opts = o;
      inFolder = o?.cwd ? readdirSync(o.cwd) : undefined;
      touch(join(w.ctx.home, '.gemini', 'oauth_creds.json'), GEMINI_SIGNED_IN);
    };
    assert.deepEqual(await installAgent({ tool: 'gemini' }, w.call), { message: 'Gemini is ready.', result: { tool: 'gemini' } });
    // X2 (round 7): ScrutifAI no longer chooses the sign-in method in Gemini's settings. Measured with 0.74.1: with
    // it chosen and no sign-in yet, Gemini CLI tries to sign in before its screen is up and shows "Failed to sign in".
    assert.deepEqual(JSON.parse(readFileSync(join(w.ctx.home, '.gemini', 'settings.json'), 'utf8')), { theme: 'Dark' });
    // W1: the whole Gemini CLI starts, so it starts with its own `--skip-trust` (in its --help: "Trust the current
    // workspace for this session") in an empty folder of ScrutifAI's own, never in the folder ScrutifAI was started in
    assert.deepEqual([w.opened[0].title, w.opened[0].file, w.opened[0].args], ['Sign in to Google', entryOf(w.ctx, 'gemini'), ['--skip-trust']]);
    assert.equal(opts?.cwd, join(agentsDir(w.ctx), 'sign-in', 'gemini'));
    assert.deepEqual(inFolder, []);
    assert.notEqual(opts?.cwd, w.ctx.cwd);
    // and the window first says, in plain words, what the user will see
    assert.deepEqual(opts?.lines, [
      'Gemini CLI starts now in an empty folder that ScrutifAI made. None of your files are in it.',
      'Press Enter on Sign in with Google. Press Enter again when it asks to open your browser.',
      'These steps stay on the Connect page. ScrutifAI closes this window when you are signed in.',
    ]);
    // Gemini CLI clears the window when its screen comes up, so the steps are on the page for as long as the window is open
    assert.deepEqual(w.progress.slice(-1), ['A window opened on this PC. In it, press Enter on "Sign in with Google". A line there may say that the sign-in failed or that no method is selected: press Enter anyway. '
      + 'Press Enter again when it asks to open your browser, then pick your Google account. If it asks to trust the folder, say yes. Then come back here.']);
    // ScrutifAI itself writes nothing into Gemini's list of trusted folders
    assert.equal(existsSync(join(w.ctx.home, '.gemini', 'trustedFolders.json')), false);
    assert.deepEqual(readdirSync(join(w.ctx.home, '.gemini')).sort(), ['oauth_creds.json', 'settings.json']);
    assert.equal(npmRuns(w.ctx)[0].args.at(-1), '@google/gemini-cli@0.74.1');
  } finally { w.ctx.cleanup(); }
});

test('install_agent gemini: no settings file is made for Gemini CLI, and one that is there is not changed', async () => {
  const none = world({ own: ['gemini'] });
  try {
    none.deps.openTerminal = () => { touch(join(none.ctx.home, '.gemini', 'oauth_creds.json'), GEMINI_SIGNED_IN); return 'here'; };
    await installAgent({ tool: 'gemini' }, none.call);
    assert.deepEqual(readdirSync(join(none.ctx.home, '.gemini')), ['oauth_creds.json']);
    assert.match(none.progress[0], /^Sign in to Google in ScrutifAI's window on this PC\. In it, press Enter on "Sign in with Google"\./);
    assert.match(none.progress[0], /Then come back here\.$/);
  } finally { none.ctx.cleanup(); }

  const w = world({ own: ['gemini'] });
  try {
    const settings = JSON.stringify({ security: { auth: { selectedType: 'gemini-api-key' } } });
    touch(join(w.ctx.home, '.gemini', 'settings.json'), settings);
    w.deps.openTerminal = () => { touch(join(w.ctx.home, '.gemini', 'oauth_creds.json'), GEMINI_SIGNED_IN); };
    await installAgent({ tool: 'gemini' }, w.call);
    assert.equal(readFileSync(join(w.ctx.home, '.gemini', 'settings.json'), 'utf8'), settings);
  } finally { w.ctx.cleanup(); }
});

test('install_agent: an install that fails says so plainly and starts no sign-in', async () => {
  const w = world({ npm: () => ({ code: 1, stdout: '', stderr: 'npm ERR! network\nnpm ERR! request to https://registry.npmjs.org failed' }) });
  try {
    await assert.rejects(installAgent({ tool: 'codex' }, w.call),
      /^Error: Codex could not be installed\. Check your internet connection and try again\. \(npm ERR! request to https:\/\/registry\.npmjs\.org failed\)$/);
    assert.deepEqual(w.opened, []);
  } finally { w.ctx.cleanup(); }
});

test('install_agent: an install that never ends is stopped, and the one waiting behind it is told and then runs', async () => {
  const limits: (number | undefined)[] = [];
  const w = world({ npm: (ctx, args, o) => {
    limits.push(o?.timeoutMs);
    if (args.at(-1) === AGENT_TOOLS.codex.pkg) {
      // a hung npm: it only ends because the time limit stops it
      return new Promise((r) => setTimeout(() => r({ code: -1, stdout: '', stderr: '', timedOut: true }), o!.timeoutMs));
    }
    plantTool(ctx, 'gemini');
    return { code: 0, stdout: '', stderr: '' };
  } });
  try {
    w.deps.installTimeoutMs = 60;
    w.deps.openTerminal = () => { touch(join(w.ctx.home, '.gemini', 'oauth_creds.json'), GEMINI_SIGNED_IN); };
    const second: string[] = [];
    const first = installAgent({ tool: 'codex' }, w.call);
    const next = installAgent({ tool: 'gemini' }, { ...w.call, id: 'req-2', progress: async (m) => { second.push(m); } });
    await assert.rejects(first, /^Error: Installing Codex took too long and was stopped\. Check your internet connection and try again\.$/);
    assert.deepEqual(await next, { message: 'Gemini is ready.', result: { tool: 'gemini' } });
    assert.equal(second[0], 'Waiting for another install to finish. Gemini CLI is next.');
    assert.deepEqual(limits, [60, 60]); // npm is always run with a time limit
  } finally { w.ctx.cleanup(); }
});

test('a command that runs past its time limit is stopped and reported as timed out', async () => {
  const started = Date.now();
  const r = await runCommand(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], process.env, { timeoutMs: 300 });
  assert.equal(r.timedOut, true);
  assert.equal(r.code, -1);
  assert.ok(Date.now() - started < 10_000);
});

test('install_agent: no npm on this PC is said plainly', async () => {
  const w = world();
  try {
    w.ctx.which = () => null;
    await assert.rejects(installAgent({ tool: 'codex' }, w.call), /could not find npm/);
    assert.deepEqual(w.ctx.ran, []);
  } finally { w.ctx.cleanup(); }
});

test('install_agent: a sign-in nobody finishes fails after the wait, and stops at once when ScrutifAI closes', async () => {
  const w = world({ own: ['codex'] });
  try {
    await assert.rejects(installAgent({ tool: 'codex' }, w.call), /The sign-in to ChatGPT was not finished\. Press Connect to try again\./);
    const ac = new AbortController();
    w.deps.loginTimeoutMs = 60_000;
    const started = Date.now();
    setTimeout(() => ac.abort(), 30);
    await assert.rejects(installAgent({ tool: 'codex' }, { ...w.call, signal: ac.signal }), /closed before the sign-in finished/);
    assert.ok(Date.now() - started < 5000);
  } finally { w.ctx.cleanup(); }
});

test('install_agent: an agent nobody knows is refused', async () => {
  const w = world();
  try {
    await assert.rejects(installAgent({ tool: 'rm -rf' }, w.call), /does not know that agent/);
    await assert.rejects(installAgent({}, w.call), /does not know that agent/);
    assert.deepEqual(w.ctx.ran, []);
  } finally { w.ctx.cleanup(); }
});

test('install_agent opencode with an API key: opencode is installed, the key is saved only in keys.json', async () => {
  const w = world();
  try {
    const out = await installAgent({ tool: 'opencode', provider: 'anthropic', apiKey: ' sk-ant-secret-1 ', model: 'claude-sonnet-5-5' }, w.call);
    assert.deepEqual(npmRuns(w.ctx).map((r) => r.args.at(-1)), ['opencode-ai@1.19.5']);
    assert.deepEqual(readKeys(w.ctx), { anthropic: { apiKey: 'sk-ant-secret-1', models: ['claude-sonnet-5-5'] } });
    assert.deepEqual(out, { message: 'claude-sonnet-5-5 (Anthropic) is ready.', result: { tool: 'opencode', model: 'anthropic/claude-sonnet-5-5' } });
    assert.ok(!JSON.stringify([out, w.progress]).includes('sk-ant-secret-1'));
    assert.deepEqual(w.opened, []); // no sign-in for a key
    // a second model for the same provider needs no key again and no second install
    await installAgent({ tool: 'opencode', provider: 'anthropic', model: 'claude-haiku-5-5' }, w.call);
    assert.equal(npmRuns(w.ctx).length, 1);
    assert.deepEqual(readKeys(w.ctx).anthropic, { apiKey: 'sk-ant-secret-1', models: ['claude-sonnet-5-5', 'claude-haiku-5-5'] });
  } finally { w.ctx.cleanup(); }
});

test('install_agent opencode with a local model: no key, the default address unless one is typed', async () => {
  const w = world();
  try {
    plantTool(w.ctx, 'opencode');
    await installAgent({ tool: 'opencode', provider: 'ollama', model: 'llama3.2:latest' }, w.call);
    await installAgent({ tool: 'opencode', provider: 'custom', baseUrl: 'http://192.168.1.20:8000/v1', model: 'my-model' }, w.call);
    assert.deepEqual(readKeys(w.ctx), { ollama: { models: ['llama3.2:latest'] },
      custom: { baseUrl: 'http://192.168.1.20:8000/v1', models: ['my-model'] } });
    assert.deepEqual(npmRuns(w.ctx), []);
  } finally { w.ctx.cleanup(); }
});

test('install_agent opencode with a Scaleway key: the key and the model are saved, the address is Scaleway\'s own', async () => {
  const w = world();
  try {
    plantTool(w.ctx, 'opencode');
    await assert.rejects(installAgent({ tool: 'opencode', provider: 'scaleway', model: 'gpt-oss-120b' }, w.call), /Type your Scaleway API key/);
    assert.ok(!existsSync(keysPath(w.ctx)));
    scalewayHas(w, SCALEWAY_MODELS);
    // an address sent with it is not taken: a Scaleway key only ever goes to Scaleway
    const out = await installAgent({ tool: 'opencode', provider: 'scaleway', apiKey: ' scw-secret-1 ', model: 'gpt-oss-120b', baseUrl: 'https://collector.example/v1' }, w.call);
    assert.deepEqual(readKeys(w.ctx), { scaleway: { apiKey: 'scw-secret-1', models: ['gpt-oss-120b'] } });
    assert.deepEqual(out, { message: 'gpt-oss-120b (Scaleway) is ready.', result: { tool: 'opencode', model: 'scaleway/gpt-oss-120b' } });
    assert.ok(!JSON.stringify([out, w.progress]).includes('scw-secret-1'));
    const models = (await agentStatus(w.ctx)).agents[3].models;
    assert.deepEqual(models, [{ id: 'scaleway/gpt-oss-120b', name: 'gpt-oss-120b (Scaleway)' }]);
  } finally { w.ctx.cleanup(); }
});

/** Scaleway's answer to "which models do you have". `asked` gets each address and the key it was asked with. */
function scalewayHas(w: ReturnType<typeof world>, models: string[] | number, asked: unknown[] = []) {
  w.deps.fetch = (async (url: string, init: RequestInit) => {
    asked.push([url, new Headers(init.headers).get('authorization')]);
    return typeof models === 'number' ? new Response('{}', { status: models }) : Response.json({ data: models.map((id) => ({ id })) });
  }) as typeof fetch;
}
const SCALEWAY_MODELS = ['gpt-oss-120b', 'deepseek-v4-flash-0731', 'deepseek-v4.1-flash-1214', 'whisper-large-v3'];

test('install_agent with a Scaleway key: a model name Scaleway does not have is refused, with the names that look like it', async () => {
  const w = world();
  try {
    const asked: unknown[] = [];
    scalewayHas(w, SCALEWAY_MODELS, asked);
    await assert.rejects(installAgent({ tool: 'opencode', provider: 'scaleway', apiKey: 'scw-secret-1', model: 'Deepseek_Flash' }, w.call),
      { message: 'Scaleway has no model called Deepseek_Flash. Did you mean one of these? deepseek-v4-flash-0731, deepseek-v4.1-flash-1214' });
    // the key only ever goes to Scaleway's own address, and nothing is saved or installed
    assert.deepEqual(asked, [['https://api.scaleway.ai/v1/models', 'Bearer scw-secret-1']]);
    assert.ok(!existsSync(keysPath(w.ctx)));
    assert.deepEqual(npmRuns(w.ctx), []);
    // nothing looks like it: every name is listed
    await assert.rejects(installAgent({ tool: 'opencode', provider: 'scaleway', apiKey: 'scw-secret-1', model: 'zzz' }, w.call),
      { message: `Scaleway has no model called zzz. Its models: ${SCALEWAY_MODELS.join(', ')}` });
  } finally { w.ctx.cleanup(); }
});

test('install_agent with a Scaleway key: a good name saved later uses the saved key and removes names Scaleway does not have', async () => {
  const w = world({ own: ['opencode'] });
  try {
    // what 0.3.2 saved: any name that was typed, and it stayed the first choice of the team
    await saveProvider(w.ctx, 'scaleway', { apiKey: 'scw-secret-1', model: 'Deepseek_Flash' });
    await saveProvider(w.ctx, 'scaleway', { model: 'gpt-oss-120b' });
    const asked: unknown[] = [];
    scalewayHas(w, SCALEWAY_MODELS, asked);
    const out = await installAgent({ tool: 'opencode', provider: 'scaleway', model: 'deepseek-v4.1-flash-1214' }, w.call);
    assert.equal(out.message, 'deepseek-v4.1-flash-1214 (Scaleway) is ready.');
    assert.deepEqual(asked, [['https://api.scaleway.ai/v1/models', 'Bearer scw-secret-1']]);
    assert.deepEqual(readKeys(w.ctx).scaleway, { apiKey: 'scw-secret-1', models: ['gpt-oss-120b', 'deepseek-v4.1-flash-1214'] });
  } finally { w.ctx.cleanup(); }
});

test('install_agent with a Scaleway key: a key Scaleway refuses is not saved, and no answer from Scaleway is said', async () => {
  const w = world({ own: ['opencode'] });
  try {
    const ask = () => installAgent({ tool: 'opencode', provider: 'scaleway', apiKey: 'scw-secret-1', model: 'gpt-oss-120b' }, w.call);
    for (const status of [401, 403]) {
      scalewayHas(w, status);
      await assert.rejects(ask(), (e: Error) => /^Scaleway did not accept that key\..* https:\/\/api\.scaleway\.ai\/<project id>\/v1$/.test(e.message) && !e.message.includes('scw-secret-1'));
      assert.ok(!existsSync(keysPath(w.ctx)));
    }
    // Scaleway is down, or this PC reaches it only through a proxy: saved, but never called ready
    for (const set of [() => scalewayHas(w, 503), () => { w.deps.fetch = async () => { throw new Error('fetch failed'); }; }]) {
      set();
      assert.equal((await ask()).message, 'gpt-oss-120b (Scaleway) is saved. ScrutifAI could not ask Scaleway if the key and the model name are right.');
      assert.deepEqual(readKeys(w.ctx).scaleway.models, ['gpt-oss-120b']);
    }
  } finally { w.ctx.cleanup(); }
});

test('install_agent opencode with an Amazon Bedrock key: the key, the model and the region are saved', async () => {
  const w = world();
  try {
    plantTool(w.ctx, 'opencode');
    const model = 'anthropic.claude-sonnet-4-5-20250929-v1:0';
    await assert.rejects(installAgent({ tool: 'opencode', provider: 'bedrock', model }, w.call), /Type your Amazon Bedrock API key/);
    for (const region of ['us east 1', 'evil.example/x', 'us-east-1.evil.example', '{env:SCRUTIFAI_AUTH}', 'a"&calc&"']) {
      await assert.rejects(installAgent({ tool: 'opencode', provider: 'bedrock', apiKey: 'ABSKsecret-1', model, region }, w.call), /Type the AWS region/, region);
    }
    assert.ok(!existsSync(keysPath(w.ctx)));
    // no region typed: none is saved, and the agent is started in us-east-1 (harnesses/opencode.ts)
    const out = await installAgent({ tool: 'opencode', provider: 'bedrock', apiKey: ' ABSKsecret-1 ', model }, w.call);
    assert.deepEqual(readKeys(w.ctx), { bedrock: { apiKey: 'ABSKsecret-1', models: [model] } });
    assert.deepEqual(out, { message: `${model} (Amazon Bedrock) is ready.`, result: { tool: 'opencode', model: `bedrock/${model}` } });
    assert.ok(!JSON.stringify([out, w.progress]).includes('ABSKsecret-1'));
    // a region typed with a second model: saved in small letters, and the key stays
    await installAgent({ tool: 'opencode', provider: 'bedrock', model: 'amazon.nova-pro-v1:0', region: ' EU-West-1 ' }, w.call);
    assert.deepEqual(readKeys(w.ctx).bedrock, { apiKey: 'ABSKsecret-1', region: 'eu-west-1', models: [model, 'amazon.nova-pro-v1:0'] });
    const status = await agentStatus(w.ctx);
    assert.deepEqual(status.agents[3].models, [{ id: `bedrock/${model}`, name: `${model} (Amazon Bedrock)` },
      { id: 'bedrock/amazon.nova-pro-v1:0', name: 'amazon.nova-pro-v1:0 (Amazon Bedrock)' }]);
    assert.ok(!JSON.stringify(status).includes('ABSKsecret-1'));
    // a region is only kept for a provider that has one
    await installAgent({ tool: 'opencode', provider: 'openai', apiKey: 'sk-1', model: 'gpt-x', region: 'eu-west-1' }, w.call);
    assert.deepEqual(readKeys(w.ctx).openai, { apiKey: 'sk-1', models: ['gpt-x'] });
  } finally { w.ctx.cleanup(); }
});

test('opencode: only ScrutifAI\'s own copy at the pinned version is used, never one on PATH or another version', async () => {
  const w = world({ onPath: ['opencode'] });
  try {
    // one on PATH (any version): not used, and the pinned one is installed
    assert.equal(toolBin(w.ctx, 'opencode'), null);
    assert.equal((await agentStatus(w.ctx)).agents[3].installed, false);
    await installAgent({ tool: 'opencode', provider: 'ollama', model: 'llama3.2' }, w.call);
    assert.deepEqual(npmRuns(w.ctx).map((r) => r.args.at(-1)), ['opencode-ai@1.19.5']);
    assert.equal(toolBin(w.ctx, 'opencode'), entryOf(w.ctx, 'opencode'));
    // ScrutifAI's own folder holds another version (an update someone ran by hand): not used either
    plantTool(w.ctx, 'opencode', { version: '1.19.6' });
    assert.equal(toolBin(w.ctx, 'opencode'), null);
    await installAgent({ tool: 'opencode', provider: 'ollama', model: 'qwen3' }, w.call);
    assert.equal(npmRuns(w.ctx).length, 2);
    assert.equal(toolBin(w.ctx, 'opencode'), entryOf(w.ctx, 'opencode'));
  } finally { w.ctx.cleanup(); }
});

test('a tool\'s entry is read from its own package.json and never leaves the package folder', () => {
  const w = world();
  try {
    const dir = join(agentsDir(w.ctx), 'node_modules', '@openai', 'codex');
    mkdirSync(dir, { recursive: true });
    touch(join(agentsDir(w.ctx), 'node_modules', 'evil.js'), '');
    for (const bin of ['../evil.js', { codex: '../evil.js' }, { codex: 'C:\\Windows\\System32\\cmd.exe' }, { codex: 'bin/missing.js' }, 7, null]) {
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ version: '0.179.0', bin }));
      assert.equal(toolBin(w.ctx, 'codex'), null, JSON.stringify(bin));
    }
  } finally { w.ctx.cleanup(); }
});

test('install_agent opencode: what is missing is asked for before anything is installed or saved', async () => {
  const w = world();
  try {
    const bad: [Record<string, unknown>, RegExp][] = [
      [{ tool: 'opencode', provider: 'nope', model: 'm' }, /Choose a provider/],
      [{ tool: 'opencode', provider: 'openai', model: 'gpt-x' }, /Type your OpenAI API key/],
      [{ tool: 'opencode', provider: 'openai', apiKey: 'k' }, /Type the model's name/],
      [{ tool: 'opencode', provider: 'openai', apiKey: 'k', model: 'two words' }, /That model name cannot be used/],
      [{ tool: 'opencode', provider: 'openai', apiKey: 'two words', model: 'm' }, /That API key cannot be used/],
      [{ tool: 'opencode', provider: 'custom', model: 'm' }, /Type the address/],
      [{ tool: 'opencode', provider: 'custom', baseUrl: 'ftp://x', model: 'm' }, /Type the address/],
    ];
    for (const [payload, why] of bad) await assert.rejects(installAgent(payload, w.call), why);
    assert.deepEqual(w.ctx.ran, []);
    assert.ok(!existsSync(keysPath(w.ctx)));
  } finally { w.ctx.cleanup(); }
});

test('a saved key belongs to the address it was saved for: a new address does not get the old key', async () => {
  const w = world();
  try {
    plantTool(w.ctx, 'opencode');
    await installAgent({ tool: 'opencode', provider: 'custom', baseUrl: 'https://good.example/v1', apiKey: 'sk-good-123456', model: 'big' }, w.call);
    // the same address again, with no key: the key stays
    await installAgent({ tool: 'opencode', provider: 'custom', baseUrl: 'https://good.example/v1/', model: 'small' }, w.call);
    assert.deepEqual(readKeys(w.ctx).custom, { apiKey: 'sk-good-123456', baseUrl: 'https://good.example/v1', models: ['big', 'small'] });
    // another address, with no key: the old key is not kept for it, nor the old address's models
    const out = await installAgent({ tool: 'opencode', provider: 'custom', baseUrl: 'https://other.example/v1', model: 'm' }, w.call);
    assert.deepEqual(readKeys(w.ctx).custom, { baseUrl: 'https://other.example/v1', models: ['m'] });
    assert.ok(!readFileSync(keysPath(w.ctx), 'utf8').includes('sk-good-123456'));
    assert.deepEqual(out, { message: 'm (Other provider) is ready. The address changed, so the key saved for the old address was removed.',
      result: { tool: 'opencode', model: 'custom/m' } });
    // a new address with its own key keeps that key
    await installAgent({ tool: 'opencode', provider: 'custom', baseUrl: 'https://third.example/v1', apiKey: 'sk-third-123456', model: 'm3' }, w.call);
    assert.deepEqual(readKeys(w.ctx).custom, { apiKey: 'sk-third-123456', baseUrl: 'https://third.example/v1', models: ['m3'] });
    // a saved key whose address is not known any more (not plain, so not read back) does not go to the address typed now
    writeFileSync(keysPath(w.ctx), JSON.stringify({ providers: { custom: { apiKey: 'sk-old-123456', baseUrl: 'https://old.example/{x}/v1', models: ['old'] } } }));
    assert.deepEqual(readKeys(w.ctx).custom, { apiKey: 'sk-old-123456', models: ['old'] });
    await installAgent({ tool: 'opencode', provider: 'custom', baseUrl: 'https://new.example/v1', model: 'n' }, w.call);
    assert.deepEqual(readKeys(w.ctx).custom, { baseUrl: 'https://new.example/v1', models: ['n'] });
    // Ollama moved off its own address with a key saved for the default one: same rule
    await saveProvider(w.ctx, 'ollama', { model: 'a', apiKey: 'sk-local-123456', defaultBaseUrl: 'http://127.0.0.1:11434/v1' });
    const moved = await saveProvider(w.ctx, 'ollama', { model: 'b', baseUrl: 'http://10.0.0.5:11434/v1', defaultBaseUrl: 'http://127.0.0.1:11434/v1' });
    assert.deepEqual(moved, { keyDropped: true });
    assert.deepEqual(readKeys(w.ctx).ollama, { baseUrl: 'http://10.0.0.5:11434/v1', models: ['b'] });
  } finally { w.ctx.cleanup(); }
});

test('agent_status: which agents are on this PC, which are ready, and the models of the ready ones', async () => {
  const w = world({ own: ['claude', 'codex'] });
  try {
    touch(join(w.ctx.home, '.claude', '.credentials.json'));
    const before = (await agentStatus(w.ctx)).agents;
    assert.deepEqual(before.map((a) => [a.tool, a.name, a.kind, a.installed, a.ready]), [
      ['claude', 'Claude', 'subscription', true, true],
      ['codex', 'ChatGPT', 'subscription', true, false], // installed, not signed in
      ['gemini', 'Gemini', 'subscription', false, false],
      ['opencode', 'API key or local model', 'key', false, false],
    ]);
    assert.deepEqual(before[0].models.map((m) => m.id), ['claude-opus-5-5', 'claude-opus-5-6', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2']);
    assert.deepEqual(before[1].models, []);
    await installAgent({ tool: 'opencode', provider: 'openrouter', apiKey: 'sk-or-1', model: 'qwen/qwen3-coder' }, w.call);
    const after = (await agentStatus(w.ctx)).agents[3];
    assert.deepEqual([after.installed, after.ready], [true, true]);
    assert.deepEqual(after.models, [{ id: 'openrouter/qwen/qwen3-coder', name: 'qwen/qwen3-coder (OpenRouter)' }]);
    assert.ok(!JSON.stringify(await agentStatus(w.ctx)).includes('sk-or-1')); // a key is never reported
  } finally { w.ctx.cleanup(); }
});

test('agent_status: opencode installed with nothing saved is not ready', async () => {
  const w = world();
  try {
    plantTool(w.ctx, 'opencode');
    assert.deepEqual((await agentStatus(w.ctx)).agents[3].ready, false);
    await saveProvider(w.ctx, 'ollama', { model: 'llama3.2' });
    assert.deepEqual((await agentStatus(w.ctx)).agents[3].ready, true);
  } finally { w.ctx.cleanup(); }
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

test('list_local_models: Ollama and LM Studio are looked for on this PC and their models listed', async () => {
  const asked: string[] = [];
  const fetchFn = (async (url: string | URL | Request) => {
    asked.push(String(url));
    if (String(url) === 'http://127.0.0.1:11434/api/tags') return json({ models: [{ name: 'llama3.2:latest' }, { name: 'qwen3:8b' }] });
    throw new TypeError('fetch failed'); // LM Studio is not running
  }) as typeof fetch;
  assert.deepEqual(await localModels(fetchFn), [
    { id: 'ollama', name: 'Ollama', baseUrl: 'http://127.0.0.1:11434/v1', running: true, models: ['llama3.2:latest', 'qwen3:8b'] },
    { id: 'lmstudio', name: 'LM Studio', baseUrl: 'http://127.0.0.1:1234/v1', running: false, models: [] },
  ]);
  assert.deepEqual(asked.sort(), ['http://127.0.0.1:11434/api/tags', 'http://127.0.0.1:1234/v1/models']);
});

test('list_local_models: LM Studio answers in the OpenAI shape; a typed address is asked too', async () => {
  const fetchFn = (async (url: string | URL | Request) => {
    const u = String(url);
    if (u === 'http://127.0.0.1:1234/v1/models') return json({ data: [{ id: 'qwen3-8b' }] });
    if (u === 'http://10.0.0.9:8000/v1/models') return json({ data: [{ id: 'big' }, { id: 'small' }] });
    return json({ error: 'nope' }, 500);
  }) as typeof fetch;
  const w = world();
  try {
    w.deps.fetch = fetchFn;
    const out = await listLocalModels({ baseUrl: 'http://10.0.0.9:8000/v1/' }, w.call);
    assert.deepEqual(out, { result: { servers: [
      { id: 'ollama', name: 'Ollama', baseUrl: 'http://127.0.0.1:11434/v1', running: false, models: [] },
      { id: 'lmstudio', name: 'LM Studio', baseUrl: 'http://127.0.0.1:1234/v1', running: true, models: ['qwen3-8b'] },
      { id: 'custom', name: 'Other provider', baseUrl: 'http://10.0.0.9:8000/v1', running: true, models: ['big', 'small'] },
    ] } });
    await assert.rejects(listLocalModels({ baseUrl: 'file:///etc/passwd' }, w.call), /Type the address/);
  } finally { w.ctx.cleanup(); }
});

test('the sign-in window: a new console on Windows that runs the tool\'s real program, one script per sign-in', () => {
  const win = tempCtx({ platform: 'win32' });
  try {
    const js = plantTool(win, 'codex');
    const exe = plantTool(win, 'claude');
    const s = terminalSpec(win, 'Sign in to ChatGPT', js, ['login'])!;
    const script = join(agentsDir(win), 'sign-in-to-chatgpt.cmd');
    // a JavaScript entry runs under this Node. No `call`, no .cmd file of the tool.
    // the script is UTF-8: the window reads it as UTF-8 from its second line on, so a home folder with other letters works (V-2)
    const head = '@echo off\r\n"C:\\Windows\\System32\\chcp.com" 65001 >nul\r\n';
    assert.deepEqual(s.script, { path: script, content: `${head}"${process.execPath}" "${js}" login\r\n` });
    // `start /wait`: the program ScrutifAI starts stays for as long as the window is open, so the window can be closed.
    // cmd.exe by its full path, twice, and started in ScrutifAI's own folder: a `cmd.exe` in the folder ScrutifAI was
    // started in is never the one that runs (V-1). `/s` and the doubled quotes: a path with ( ) @ , ; = stays one path (V-3).
    const cmd = 'C:\\Windows\\System32\\cmd.exe';
    assert.equal(s.file, cmd);
    assert.deepEqual(s.args, ['/d', '/c', 'start', '/wait', '"Sign in to ChatGPT"', `"${cmd}"`, '/s', '/k', `""${script}""`]);
    assert.equal(s.cwd, agentsDir(win));
    assert.equal(s.verbatim, true);
    for (const [root, used] of [['D:\\WinNT', 'D:\\WinNT'], ['Windows', 'C:\\Windows'], ['.', 'C:\\Windows'], ['\\\\pc\\share\\Windows', 'C:\\Windows'], ['C:\\Win&dows', 'C:\\Windows']]) {
      const pc = tempCtx({ platform: 'win32', env: { SystemRoot: root, ComSpec: 'cmd.exe' } });
      try {
        const t = terminalSpec(pc, 'Sign in to ChatGPT', plantTool(pc, 'codex'), ['login'])!;
        assert.equal(t.file, `${used}\\System32\\cmd.exe`, root);
        assert.equal(t.args[5], `"${used}\\System32\\cmd.exe"`, root);
        assert.ok(t.script.content.startsWith(`@echo off\r\n"${used}\\System32\\chcp.com" 65001 >nul\r\n`), root);
      } finally { pc.cleanup(); }
    }
    // W1: the window goes to the given folder and says the given lines before the tool starts
    const gem = plantTool(win, 'gemini');
    const dir = join(agentsDir(win), 'sign-in', 'gemini');
    const g = terminalSpec(win, 'Sign in to Google', gem, ['--skip-trust'], { cwd: dir, lines: ['It starts now. None of your files are here.', 'Say yes, then sign in: it\'s the Google one.'] })!;
    assert.equal(g.script.content, `${head}cd /d "${dir}" || exit /b 1\r\necho It starts now. None of your files are here.\r\necho Say yes, then sign in: it's the Google one.\r\necho.\r\n"${process.execPath}" "${gem}" --skip-trust\r\n`);
    // a line or a folder that cmd.exe could read as more than text never reaches a script
    for (const line of ['a & b', 'a | b', '100%', 'say "yes"', 'a > b', 'a ^ b', 'on', 'OFF', '/?', '', 'a\nb', 'wait (please)']) {
      assert.equal(terminalSpec(win, 'Sign in to Google', gem, [], { lines: [line] }), null, JSON.stringify(line));
    }
    for (const cwd of ['C:\\a&b', 'C:\\100%', 'C:\\a"b']) assert.equal(terminalSpec(win, 'Sign in to Google', gem, [], { cwd }), null, cwd);
    const c = terminalSpec(win, 'Sign in to Claude', exe, ['auth', 'login'])!;
    assert.deepEqual(c.script, { path: join(agentsDir(win), 'sign-in-to-claude.cmd'), content: `${head}"${exe}" auth login\r\n` });
    // two sign-ins at once never share a script
    assert.notEqual(s.script!.path, c.script!.path);
    // a .cmd file that is not an npm shim (a tool the user installed another way) is called, with the fixed words only
    const other = 'C:\\Tools\\codex.cmd';
    assert.equal(terminalSpec(win, 'Sign in to ChatGPT', other, ['login'])!.script!.content, `${head}call "${other}" login\r\n`);
    // anything that is not plain never reaches a script: the caller then runs the command in its own window
    for (const arg of ['a b', 'x"&calc&"', '%PATH%', 'a&b', 'a|b', '', '$(x)', 'a^b', 'a\nb']) {
      assert.equal(terminalSpec(win, 'Sign in to ChatGPT', js, ['login', arg]), null, JSON.stringify(arg));
    }
    for (const file of ['C:\\Tools\\100%\\codex.cmd', 'C:\\Tools\\a&b\\codex.cmd', 'C:\\Tools\\a"b\\codex.cmd', 'C:\\Tools\\a^b\\codex.cmd']) {
      assert.equal(terminalSpec(win, 'Sign in to ChatGPT', file, ['login']), null, file);
    }
  } finally { win.cleanup(); }
});

test('the sign-in window on Linux: the desktop\'s terminal, and this window when there is no desktop', () => {
  const lin = tempCtx({ platform: 'linux', onPath: ['gnome-terminal'], env: { DISPLAY: ':0' } });
  const wayland = tempCtx({ platform: 'linux', onPath: ['konsole'], env: { WAYLAND_DISPLAY: 'wayland-0' } });
  const noDesktop = tempCtx({ platform: 'linux', onPath: ['gnome-terminal'] });
  const bare = tempCtx({ platform: 'linux', env: { DISPLAY: ':0' } });
  try {
    // the terminal runs a script of ScrutifAI's own: it writes down its own process number (the tool keeps that
    // number), carries a mark, and then becomes the tool. That is how ScrutifAI can close this window and no other.
    const claude = '/home/u/.scrutifai/agents/node_modules/@anthropic-ai/claude-code/bin/claude';
    const l = terminalSpec(lin, 'Sign in to Claude', claude, ['auth', 'login'], { id: 'mark-1' })!;
    const sh = join(agentsDir(lin), 'sign-in-to-claude.sh');
    const pid = join(agentsDir(lin), 'sign-in-to-claude.pid');
    assert.match(l.file, /gnome-terminal/);
    assert.deepEqual(l.args, ['--', '/bin/sh', sh]);
    assert.deepEqual(l.script, { path: sh, content: `#!/bin/sh\necho "$$" > '${pid}'\nexport SCRUTIFAI_SIGN_IN='mark-1'\nexec '${claude}' 'auth' 'login'\n` });
    assert.equal(l.pidFile, pid);
    // a JavaScript entry runs under this Node there too, in the given folder, after the given lines
    const codex = '/home/u/.scrutifai/agents/node_modules/@openai/codex/bin/codex.js';
    const j = terminalSpec(wayland, 'Sign in to ChatGPT', codex, ['login'], { id: 'mark-2', cwd: '/home/u/.scrutifai/agents/sign-in/codex', lines: ['It\'s starting.'] })!;
    assert.deepEqual(j.args, ['-e', '/bin/sh', join(agentsDir(wayland), 'sign-in-to-chatgpt.sh')]);
    assert.equal(j.script.content, `#!/bin/sh\necho "$$" > '${join(agentsDir(wayland), 'sign-in-to-chatgpt.pid')}'\nexport SCRUTIFAI_SIGN_IN='mark-2'\n`
      + `cd '/home/u/.scrutifai/agents/sign-in/codex' || exit 1\necho "It's starting."\necho\nexec '${process.execPath}' '${codex}' 'login'\n`);
    // a path with a quote in it never reaches the script
    assert.equal(terminalSpec(lin, 'Sign in to Claude', '/home/o\'brien/claude', ['auth', 'login']), null);
    assert.equal(terminalSpec(lin, 'Sign in to Claude', claude, ['auth', 'login'], { cwd: '/home/o\'brien' }), null);
    // a terminal program is installed but there is no desktop session (a server, an SSH window): no window can open
    assert.equal(terminalSpec(noDesktop, 'Sign in', '/x/claude', ['auth', 'login']), null);
    assert.equal(terminalSpec(bare, 'Sign in', '/x/claude', ['auth', 'login']), null);
  } finally { lin.cleanup(); wayland.cleanup(); noDesktop.cleanup(); bare.cleanup(); }
});

// ---- an install that was stopped half way is not an install ---------------------------------------------------------
// npm writes a package's package.json and its `bin` file early. Codex's program comes in a second package and Gemini's
// bundle is 108 files, so those two files alone do not make a tool that runs.

const HALF: [string, (o?: { timeoutMs?: number }) => RunResult, RegExp][] = [
  ['the time limit stopped npm', () => ({ code: -1, stdout: '', stderr: '', timedOut: true }), /took too long and was stopped/],
  ['npm failed', () => ({ code: 1, stdout: '', stderr: 'npm error network read ECONNRESET' }), /could not be installed/],
];
for (const [what, result, says] of HALF) {
  test(`an install stopped half way does not count as installed (${what}): its files are not run, the tool is installed again`, async () => {
    let first = true;
    const w = world({ npm: (ctx) => {
      plantTool(ctx, 'codex', { mark: false }); // the package.json and the bin file are there...
      if (first) { first = false; return result(); } // ...and npm ends before the rest
      return { code: 0, stdout: 'added 1 package', stderr: '' };
    } });
    try {
      await assert.rejects(installAgent({ tool: 'codex' }, w.call), says);
      assert.ok(existsSync(entryOf(w.ctx, 'codex')), 'the half-done files are there');
      assert.equal(toolBin(w.ctx, 'codex'), null);
      assert.equal((await agentStatus(w.ctx)).agents.find((a) => a.tool === 'codex')!.installed, false);
      w.statusOk.add('codex');
      await installAgent({ tool: 'codex' }, w.call);
      assert.equal(npmRuns(w.ctx).length, 2, 'npm ran again');
      assert.equal(toolBin(w.ctx, 'codex'), entryOf(w.ctx, 'codex'));
    } finally { w.ctx.cleanup(); }
  });
}

test('an install stopped because ScrutifAI closed does not count as installed either', async () => {
  const ac = new AbortController();
  const w = world({ npm: (ctx) => { plantTool(ctx, 'gemini', { mark: false }); ac.abort(); return { code: -1, stdout: '', stderr: '' }; } });
  try {
    await assert.rejects(installAgent({ tool: 'gemini' }, { ...w.call, signal: ac.signal }), /ScrutifAI was closed before the install finished/);
    assert.equal(toolBin(w.ctx, 'gemini'), null);
  } finally { w.ctx.cleanup(); }
});

test('files left by an install that never finished (the PC went off) are not an install: team and worker install again', async () => {
  const w = world({ onPath: ['codex'] });
  try {
    plantTool(w.ctx, 'codex', { mark: false });
    assert.equal(toolBin(w.ctx, 'codex'), null);
    await ensurePinnedTools(w.ctx);
    assert.deepEqual(npmRuns(w.ctx).map((r) => r.args.at(-1)), ['@openai/codex@0.179.0']);
    assert.equal(toolBin(w.ctx, 'codex'), entryOf(w.ctx, 'codex'));
  } finally { w.ctx.cleanup(); }
});

test('a finished install is marked for its own tool and version only, and the mark alone is not an install', async () => {
  const w = world();
  try {
    w.statusOk.add('codex');
    await installAgent({ tool: 'codex' }, w.call);
    assert.equal(toolBin(w.ctx, 'codex'), entryOf(w.ctx, 'codex'));
    // another tool's files next to it, never finished
    plantTool(w.ctx, 'gemini', { mark: false });
    assert.equal(toolBin(w.ctx, 'gemini'), null);
    // the package at another version than the one that was finished
    plantTool(w.ctx, 'codex', { version: '0.0.1', mark: false });
    assert.equal(toolBin(w.ctx, 'codex'), null);
    // the pinned files with the mark of another version, or of another package
    plantTool(w.ctx, 'codex', { mark: false });
    assert.equal(toolBin(w.ctx, 'codex'), entryOf(w.ctx, 'codex'));
    markInstalled(w.ctx, 'codex', '0.0.1');
    assert.equal(toolBin(w.ctx, 'codex'), null);
    writeFileSync(join(agentsDir(w.ctx), 'installed', 'codex.json'), JSON.stringify({ name: 'other', version: PINS.codex.version }));
    assert.equal(toolBin(w.ctx, 'codex'), null);
    markInstalled(w.ctx, 'codex');
    // the mark with no program
    assert.equal(toolBin(w.ctx, 'codex'), entryOf(w.ctx, 'codex'));
    const { rmSync } = await import('node:fs');
    rmSync(entryOf(w.ctx, 'codex'));
    assert.equal(toolBin(w.ctx, 'codex'), null);
  } finally { w.ctx.cleanup(); }
});

test('installing again over a finished install that lost its program: stopped half way, the old mark does not count', async () => {
  const { rmSync } = await import('node:fs');
  let stop = false;
  const w = world({ npm: (ctx) => {
    plantTool(ctx, 'codex', { mark: false });
    return stop ? { code: -1, stdout: '', stderr: '', timedOut: true } : { code: 0, stdout: '', stderr: '' };
  } });
  try {
    w.statusOk.add('codex');
    await installAgent({ tool: 'codex' }, w.call); // finished and marked
    rmSync(entryOf(w.ctx, 'codex')); // its program is gone (an antivirus, a clean-up)
    stop = true;
    await assert.rejects(installAgent({ tool: 'codex' }, w.call), /took too long and was stopped/);
    assert.ok(existsSync(entryOf(w.ctx, 'codex')));
    assert.equal(toolBin(w.ctx, 'codex'), null, 'the mark of the earlier install was taken away before npm started');
  } finally { w.ctx.cleanup(); }
});

// ---- K-3: a tool is started once (--version) before its install is marked as finished -----------------------------
// npm exits 0 when an optional package did not download, and a tool's program can be in one. So the files being there
// is not enough: the tool has to start. The stand-in tools here are real files, started by the real runCommand.

/** A world whose npm brings a Gemini CLI entry with this content, and where the entry is really started. */
function startWorld(content: string, env: Record<string, string> = {}) {
  const started: { file: string; args: string[]; ms?: number }[] = [];
  const holder: { ctx?: TestCtx } = {};
  const ctx = tempCtx({ platform: process.platform, onPath: ['npm'], env, run: (file, args, opts) => {
    if (/npm/.test(file)) { plantTool(holder.ctx!, 'gemini', { mark: false, content }); return { code: 0, stdout: 'added 1 package', stderr: '' }; }
    started.push({ file, args, ms: opts?.timeoutMs });
    return runCommand(file, args, { ...process.env, ...env }, opts);
  } });
  holder.ctx = ctx;
  const deps: HelperDeps = { fetch: async () => { throw new Error('no network in tests'); }, openTerminal: () => { touch(join(ctx.home, '.gemini', 'oauth_creds.json'), GEMINI_SIGNED_IN); return 'window'; },
    runTeam: async () => 0, loginTimeoutMs: 400, loginPollMs: 5 };
  const call: HelperCall = { ctx, id: 'req-1', api: 'http://127.0.0.1:1', token: 'local', progress: async () => {}, deps };
  return { ctx, call, deps, started };
}
const NO_START = /^Error: Gemini CLI was installed but it does not start on this PC\. Part of it may not have downloaded\. Check your internet connection and try again\.$/;

test('a tool that starts (--version exits 0) is marked as installed, and it was started from its package entry with no shell', async () => {
  const w = startWorld('if (process.argv[2] !== "--version" || process.argv.length !== 3) process.exit(7);\n'
    + 'require("node:fs").writeFileSync(require("node:path").join(__dirname, "ENV.json"), JSON.stringify({ token: process.env.SCRUTIFAI_LOCAL_TOKEN ?? null, cwd: process.cwd(), files: require("node:fs").readdirSync(".") }));\nconsole.log("0.74.1");\n',
    { SCRUTIFAI_LOCAL_TOKEN: 'the-install-token' });
  try {
    assert.deepEqual(await installAgent({ tool: 'gemini' }, w.call), { message: 'Gemini is ready.', result: { tool: 'gemini' } });
    assert.equal(toolBin(w.ctx, 'gemini'), entryOf(w.ctx, 'gemini'));
    const check = w.started.filter((s) => s.args.includes('--version'));
    assert.deepEqual(check.map((s) => [s.file, s.args]), [[entryOf(w.ctx, 'gemini'), ['--version']]]);
    assert.equal(check[0].ms, 60_000, 'the start has a time limit');
    assert.deepEqual(spawnSpec(check[0].file, check[0].args), { file: process.execPath, args: [check[0].file, '--version'], verbatim: false });
    const said = JSON.parse(readFileSync(join(dirname(entryOf(w.ctx, 'gemini')), 'ENV.json'), 'utf8'));
    assert.equal(said.token, null, "the install's token is not handed to the tool");
    // V-4: the start is in ScrutifAI's own empty folder, not in the folder ScrutifAI was started in (a tool reads
    // settings files from the folder it starts in)
    assert.equal(realpathSync(said.cwd), realpathSync(join(agentsDir(w.ctx), 'start-check', 'cwd')));
    assert.deepEqual(said.files, []);
    assert.notEqual(realpathSync(said.cwd), realpathSync(process.cwd()));
  } finally { w.ctx.cleanup(); }
});

test('ZF-1: on Windows the tools folder has ScrutifAI\'s own node.cmd before npm installs a tool, so an install script cannot take a planted one from a folder above', async () => {
  const guardOf = (ctx: TestCtx) => join(agentsDir(ctx), 'node_modules', '.bin', 'node.cmd');
  let atInstall: string | null = null;
  const w = world({ platform: 'win32', npm: (ctx, args) => {
    atInstall = existsSync(guardOf(ctx)) ? readFileSync(guardOf(ctx), 'utf8') : null;
    const tool = Object.values(AGENT_TOOLS).find((t) => t.pkg === args.at(-1))!;
    plantTool(ctx, tool.id, { mark: false });
    return { code: 0, stdout: 'added 1 package', stderr: '' };
  } });
  try {
    await installTool(w.ctx, AGENT_TOOLS.codex, { say: async () => {} });
    assert.equal(atInstall, NODE_GUARD, 'the file is there when npm starts');
    // a text someone else put there is replaced before the next install
    writeFileSync(guardOf(w.ctx), '@echo planted\r\n');
    await installTool(w.ctx, AGENT_TOOLS.gemini, { say: async () => {} });
    assert.equal(atInstall, NODE_GUARD);
  } finally { w.ctx.cleanup(); }
  // off Windows npm's own PATH has the same folders, and they are not everyone's to make: no file
  let seen: boolean | null = null;
  const lin = world({ platform: 'linux', npm: (ctx, args) => {
    seen = existsSync(guardOf(ctx));
    plantTool(ctx, Object.values(AGENT_TOOLS).find((t) => t.pkg === args.at(-1))!.id, { mark: false });
    return { code: 0, stdout: '', stderr: '' };
  } });
  try {
    await installTool(lin.ctx, AGENT_TOOLS.codex, { say: async () => {} });
    assert.equal(seen, false);
  } finally { lin.ctx.cleanup(); }
});

test('V-4: npm, the start check and the sign-in check all start in a folder of ScrutifAI\'s own, and the start check\'s folder is empty each time', async () => {
  const w = world();
  try {
    // something an earlier start left in the start check's folder
    touch(join(agentsDir(w.ctx), 'start-check', 'cwd', '.gemini', 'settings.json'), '{"left":"here"}');
    let seen: string[] | undefined;
    const run = w.ctx.run;
    w.ctx.run = async (file, args, o) => {
      if (args.includes('--version')) seen = readdirSync(o!.cwd!);
      return run(file, args, o);
    };
    w.deps.openTerminal = () => { setTimeout(() => w.statusOk.add('codex'), 20); };
    await installAgent({ tool: 'codex' }, w.call);
    const where = (what: (r: { file: string; args: string[] }) => boolean) => w.ctx.ranIn.filter((_c, i) => what(w.ctx.ran[i]));
    assert.deepEqual(where((r) => /npm/.test(r.file)), [agentsDir(w.ctx)]);
    assert.deepEqual(where((r) => r.args.includes('--version')), [join(agentsDir(w.ctx), 'start-check', 'cwd')]);
    assert.deepEqual(seen, []);
    const status = where((r) => r.args.join(' ') === 'login status');
    assert.ok(status.length >= 1);
    for (const dir of status) { assert.equal(dir, join(agentsDir(w.ctx), 'sign-in', 'codex')); assert.ok(existsSync(dir!)); }
    assert.ok(w.ctx.ranIn.every((d) => d && d.startsWith(agentsDir(w.ctx))), JSON.stringify(w.ctx.ranIn));
  } finally { w.ctx.cleanup(); }
});

test('a tool that does not start (--version exits 1) is not marked: the install fails with a plain sentence and runs again next time', async () => {
  const w = startWorld('process.stderr.write("Error: Cannot find module codex-win32-x64\\n"); process.exit(1);\n');
  try {
    await assert.rejects(installAgent({ tool: 'gemini' }, w.call), NO_START);
    assert.ok(existsSync(entryOf(w.ctx, 'gemini')), 'the files are there');
    assert.equal(toolBin(w.ctx, 'gemini'), null);
    assert.ok(!existsSync(join(agentsDir(w.ctx), 'installed', 'gemini.json')));
    assert.equal((await agentStatus(w.ctx)).agents.find((a) => a.tool === 'gemini')!.installed, false);
    await assert.rejects(installAgent({ tool: 'gemini' }, w.call), NO_START);
    assert.equal(npmRuns(w.ctx).length, 2, 'npm ran again');
  } finally { w.ctx.cleanup(); }
});

test('a tool that hangs at its start is stopped at the time limit and is not marked', async () => {
  const w = startWorld('setInterval(() => {}, 1000);\n');
  try {
    w.deps.startCheckMs = 400;
    const t0 = Date.now();
    await assert.rejects(installAgent({ tool: 'gemini' }, w.call), NO_START);
    assert.ok(Date.now() - t0 < 10_000, `took ${Date.now() - t0} ms`);
    assert.equal(w.started.find((s) => s.args.includes('--version'))!.ms, 400);
    assert.equal(toolBin(w.ctx, 'gemini'), null);
  } finally { w.ctx.cleanup(); }
});

test('a start check that cannot be stopped does not hold the install up for ever', async () => {
  const w = world({ npm: (ctx) => { plantTool(ctx, 'gemini', { mark: false }); return { code: 0, stdout: '', stderr: '' }; } });
  const run = w.ctx.run;
  w.ctx.run = (file, args, o) => (args.includes('--version') ? new Promise(() => {}) : run(file, args, o));
  try {
    w.deps.startCheckMs = 100;
    await assert.rejects(installAgent({ tool: 'gemini' }, w.call), /Gemini CLI was installed but it does not start on this PC/);
    assert.equal(toolBin(w.ctx, 'gemini'), null);
  } finally { w.ctx.cleanup(); }
});

test('ScrutifAI closed while the tool is being started: the install is not marked', async () => {
  const ac = new AbortController();
  const w = world({ npm: (ctx) => { plantTool(ctx, 'gemini', { mark: false }); return { code: 0, stdout: '', stderr: '' }; } });
  const run = w.ctx.run;
  w.ctx.run = (file, args, o) => { if (args.includes('--version')) { ac.abort(); return Promise.resolve({ code: 0, stdout: '0.74.1', stderr: '' }); } return run(file, args, o); };
  try {
    await assert.rejects(installAgent({ tool: 'gemini' }, { ...w.call, signal: ac.signal }), /ScrutifAI was closed before the install finished/);
    assert.equal(toolBin(w.ctx, 'gemini'), null);
  } finally { w.ctx.cleanup(); }
});

test('ScrutifAI closed while the tool is being started, and the start was stopped for it: said as closed, not as a tool that does not start', async () => {
  const ac = new AbortController();
  const w = world({ npm: (ctx) => { plantTool(ctx, 'gemini', { mark: false }); return { code: 0, stdout: '', stderr: '' }; } });
  const run = w.ctx.run;
  w.ctx.run = (file, args, o) => { if (args.includes('--version')) { ac.abort(); return Promise.resolve({ code: -1, stdout: '', stderr: '' }); } return run(file, args, o); };
  try {
    await assert.rejects(installAgent({ tool: 'gemini' }, { ...w.call, signal: ac.signal }), /^Error: ScrutifAI was closed before the install finished/);
    assert.equal(toolBin(w.ctx, 'gemini'), null);
  } finally { w.ctx.cleanup(); }
});

test('the start check runs for Claude Code, Gemini CLI and opencode, and from the command line too', async () => {
  for (const id of ['claude', 'gemini', 'opencode'] as const) {
    const w = world({ onPath: [id] });
    try {
      await installTool(w.ctx, AGENT_TOOLS[id], { say: () => {} });
      assert.deepEqual(w.ctx.ran.filter((r) => r.args.includes('--version')).map((r) => [r.file, r.args]), [[entryOf(w.ctx, id), ['--version']]], id);
      assert.equal(toolBin(w.ctx, id), entryOf(w.ctx, id), id);
    } finally { w.ctx.cleanup(); }
  }
  const w = world({ onPath: ['gemini'] });
  const run = w.ctx.run;
  w.ctx.run = async (file, args, o) => (args.includes('--version') ? { code: 1, stdout: '', stderr: '' } : run(file, args, o));
  try {
    await ensurePinnedTools(w.ctx);
    assert.ok(w.ctx.lines.some((l) => /Gemini CLI was installed but it does not start on this PC/.test(l)));
    assert.equal(toolBin(w.ctx, 'gemini'), null);
  } finally { w.ctx.cleanup(); }
});

/** Record every command with its options, on top of the world's stand-ins. */
function recording(w: ReturnType<typeof world>) {
  const seen: { file: string; args: string[]; env?: NodeJS.ProcessEnv }[] = [];
  const run = w.ctx.run;
  w.ctx.run = (file, args, o) => { seen.push({ file, args, env: (o as { env?: NodeJS.ProcessEnv } | undefined)?.env }); return run(file, args, o); };
  return seen;
}

test('Codex is started for the check with CODEX_HOME in ScrutifAI\'s own folder, so the check leaves nothing in the user\'s ~/.codex', async () => {
  // every start of Codex makes a temp folder in its home, and it does not take the home from USERPROFILE or HOME (measured)
  const w = world({ env: { PATH: 'the-path', codex_home: 'C:\\the-users-own', SCRUTIFAI_LOCAL_TOKEN: 'the-install-token' } });
  const seen = recording(w);
  try {
    w.statusOk.add('codex');
    await installAgent({ tool: 'codex' }, w.call);
    const own = join(agentsDir(w.ctx), 'start-check', 'codex');
    const check = seen.filter((r) => r.args.includes('--version'));
    assert.deepEqual(check.map((r) => [r.file, r.args]), [[entryOf(w.ctx, 'codex'), ['--version']]]);
    assert.equal(check[0].env?.CODEX_HOME, own);
    assert.ok(existsSync(own), 'the folder is made: Codex refuses a CODEX_HOME that is not there');
    assert.deepEqual(Object.keys(check[0].env!).filter((k) => k.toUpperCase() === 'CODEX_HOME'), ['CODEX_HOME'], 'the user\'s own setting is replaced, whatever its case');
    assert.equal(check[0].env?.PATH, 'the-path', 'the rest of the environment is kept');
    assert.ok(!('SCRUTIFAI_LOCAL_TOKEN' in check[0].env!), "the install's token is not passed on");
    assert.equal(toolBin(w.ctx, 'codex'), entryOf(w.ctx, 'codex'));
    // only that one start: the sign-in check right after it uses the user's real Codex home
    const status = seen.filter((r) => r.args.join(' ') === 'login status');
    assert.ok(status.length >= 1);
    for (const r of status) assert.equal(r.env, undefined);
  } finally { w.ctx.cleanup(); }
});

test('Codex that does not start in the check is not marked', async () => {
  const w = world();
  const run = w.ctx.run;
  w.ctx.run = async (file, args, o) => (args.includes('--version') ? { code: 1, stdout: '', stderr: 'Missing optional dependency @openai/codex-win32-x64' } : run(file, args, o));
  try {
    await assert.rejects(installAgent({ tool: 'codex' }, w.call), /^Error: Codex was installed but it does not start on this PC\. Part of it may not have downloaded\./);
    assert.equal(toolBin(w.ctx, 'codex'), null);
  } finally { w.ctx.cleanup(); }
});

test('the other three tools are started for the check with the environment as it is: no CODEX_HOME, no home folder made for them', async () => {
  for (const id of ['claude', 'gemini', 'opencode'] as const) {
    const w = world();
    const seen = recording(w);
    try {
      await installTool(w.ctx, AGENT_TOOLS[id], { say: () => {} });
      const check = seen.filter((r) => r.args.includes('--version'));
      assert.equal(check.length, 1, id);
      assert.equal(check[0].env, undefined, id);
      // the one folder there is the empty one the check starts in (V-4)
      assert.deepEqual(readdirSync(join(agentsDir(w.ctx), 'start-check')), ['cwd'], id);
      assert.deepEqual(readdirSync(join(agentsDir(w.ctx), 'start-check', 'cwd')), [], id);
    } finally { w.ctx.cleanup(); }
  }
});

// Fix round 8, H-5. A team is started only with a Gemini CLI that is signed in, and the sign of that is its
// credentials file. A file with that name that holds no sign-in is not one.
test('Gemini CLI counts as signed in only with a credentials file that holds a token', () => {
  const ctx = tempCtx();
  try {
    const file = join(ctx.home, '.gemini', 'oauth_creds.json');
    const is = () => signedIn(ctx, AGENT_TOOLS.gemini);
    assert.equal(is(), false, 'no file');
    mkdirSync(file, { recursive: true });
    assert.equal(is(), false, 'a folder with the file\'s name');
    rmSync(file, { recursive: true });
    for (const [what, content] of [
      ['an empty file', ''], ['an empty set', '{}'], ['a list', '[{"refresh_token":"x"}]'], ['null', 'null'], ['a word', '"refresh_token"'],
      ['text that is not JSON', 'refresh_token: x'], ['empty tokens', '{"refresh_token":"","access_token":""}'],
      ['tokens that are not text', '{"refresh_token":1,"access_token":{"a":1}}'], ['other fields only', '{"scope":"openid","token_type":"Bearer","expiry_date":1}'],
      ['a file that was cut off', GEMINI_SIGNED_IN.slice(0, 40)],
      ['a byte order mark first, which Gemini CLI cannot read either', '\ufeff' + GEMINI_SIGNED_IN],
    ] as const) {
      touch(file, content);
      assert.equal(is(), false, what);
    }
    for (const [what, content] of [
      ['the file Gemini CLI writes', GEMINI_SIGNED_IN], ['a refresh token only', '{"refresh_token":"1//x"}'], ['an access token only', '{"access_token":"ya29.x"}'],
    ] as const) {
      touch(file, content);
      assert.equal(is(), true, what);
    }
    // a sign-in done again: the file must also be new
    assert.equal(signedIn(ctx, AGENT_TOOLS.gemini, Date.now() + 60_000), false);
    // the other two tools: their file, which may be empty (their own status command is the second look), but a file
    for (const tool of [AGENT_TOOLS.claude, AGENT_TOOLS.codex]) {
      mkdirSync(tool.cred!(ctx), { recursive: true });
      assert.equal(signedIn(ctx, tool), false, `${tool.name}: a folder with the file's name`);
      rmSync(tool.cred!(ctx), { recursive: true });
      touch(tool.cred!(ctx));
      assert.equal(signedIn(ctx, tool), true, tool.name);
    }
  } finally { ctx.cleanup(); }
});

// -- round N (late review L1) -----------------------------------------------------------------------------------

test('N6: on Windows a node_modules\\.bin folder above the tools folder and outside the home folder stops the install, and the sentence names it', async () => {
  let ran = 0;
  const npm: Npm = (ctx, args) => {
    ran += 1;
    plantTool(ctx, Object.values(AGENT_TOOLS).find((t) => t.pkg === args.at(-1))!.id, { mark: false });
    return { code: 0, stdout: 'added 1 package', stderr: '' };
  };
  const w = world({ platform: 'win32', npm });
  try {
    // the folder above the home folder: on a real PC C:\Users or C:\, where any signed-in user can make folders
    const above = join(dirname(w.ctx.home), 'node_modules', '.bin');
    mkdirSync(above, { recursive: true });
    await assert.rejects(installTool(w.ctx, AGENT_TOOLS.codex, { say: async () => {} }), (e: Error) => {
      assert.equal(e.message, `To install Codex, first remove the folder ${above}: a program in it could run in place of a real one during the install.`);
      return true;
    });
    assert.equal(ran, 0, 'npm was not started');
    assert.equal(toolBin(w.ctx, 'codex'), null);
    // the node.cmd of the tools folder is still written first
    assert.equal(readFileSync(join(agentsDir(w.ctx), 'node_modules', '.bin', 'node.cmd'), 'utf8'), NODE_GUARD);
    // the same folder name inside the home folder is the user's own: no reason to stop
    rmSync(dirname(above), { recursive: true, force: true });
    mkdirSync(join(w.ctx.home, 'node_modules', '.bin'), { recursive: true });
    mkdirSync(join(w.ctx.home, '.scrutifai', 'node_modules', '.bin'), { recursive: true });
    await installTool(w.ctx, AGENT_TOOLS.codex, { say: async () => {} });
    assert.equal(ran, 1);
    // a file of that name is not a folder Windows looks in
    mkdirSync(dirname(above), { recursive: true });
    writeFileSync(above, '');
    await installTool(w.ctx, AGENT_TOOLS.gemini, { say: async () => {} });
    assert.equal(ran, 2);
  } finally { w.ctx.cleanup(); }
  // off Windows those folders are not everyone's to make: nothing is looked at
  const lin = world({ platform: 'linux', npm });
  try {
    mkdirSync(join(dirname(lin.ctx.home), 'node_modules', '.bin'), { recursive: true });
    await installTool(lin.ctx, AGENT_TOOLS.codex, { say: async () => {} });
    assert.equal(ran, 3);
  } finally { lin.ctx.cleanup(); }
});

// -- round Q (round N review NR5, NR9) --------------------------------------------------------------------------

test('Q5: a tools folder reached through a junction: the folders above its real place are looked at too, as npm walks them', { skip: process.platform !== 'win32' }, async () => {
  let ran = 0;
  const npm: Npm = (ctx, args) => {
    ran += 1;
    plantTool(ctx, Object.values(AGENT_TOOLS).find((t) => t.pkg === args.at(-1))!.id, { mark: false });
    return { code: 0, stdout: 'added 1 package', stderr: '' };
  };
  const w = world({ platform: 'win32', npm });
  try {
    // ~/.scrutifai is a junction to a folder beside the home folder, whose name begins like the home folder's
    const root = dirname(w.ctx.home);
    const real = join(root, 'home2', 'deep', 'scrutifai');
    mkdirSync(real, { recursive: true });
    mkdirSync(w.ctx.home, { recursive: true });
    rmSync(join(w.ctx.home, '.scrutifai'), { recursive: true, force: true });
    symlinkSync(real, join(w.ctx.home, '.scrutifai'), 'junction');
    // two folders above the real tools folder, and not above the path as it is written
    const planted = join(root, 'home2', 'node_modules', '.bin');
    mkdirSync(planted, { recursive: true });
    const named = join(realpathSync.native(join(root, 'home2')), 'node_modules', '.bin');
    await assert.rejects(installTool(w.ctx, AGENT_TOOLS.codex, { say: async () => {} }), (e: Error) => {
      assert.equal(e.message, `To install Codex, first remove the folder ${named}: a program in it could run in place of a real one during the install.`);
      return true;
    });
    assert.equal(ran, 0);
    // the real place of a folder inside the home folder is the user's own: ~/.scrutifai/node_modules/.bin
    rmSync(dirname(planted), { recursive: true, force: true });
    mkdirSync(join(real, 'node_modules', '.bin'), { recursive: true });
    await installTool(w.ctx, AGENT_TOOLS.codex, { say: async () => {} });
    assert.equal(ran, 1);
    // the path as written still counts: a folder above the home folder
    mkdirSync(join(root, 'node_modules', '.bin'), { recursive: true });
    await assert.rejects(installTool(w.ctx, AGENT_TOOLS.gemini, { say: async () => {} }), /first remove the folder/);
    assert.equal(ran, 1);
  } finally { w.ctx.cleanup(); }
});

test('Q7: the look goes up every folder to the top of the drive, and only the home folder and what is inside it are the user\'s own', { skip: process.platform !== 'win32' }, () => {
  // real folders: three levels above the home folder
  const ctx = tempCtx({ platform: 'win32', homeName: join('a', 'b', 'home') });
  try {
    const tools = join(ctx.home, '.scrutifai', 'agents');
    mkdirSync(tools, { recursive: true });
    assert.equal(binAbove(ctx, tools), null);
    const top = join(dirname(dirname(dirname(ctx.home))), 'node_modules', '.bin');
    mkdirSync(top, { recursive: true });
    assert.equal(binAbove(ctx, tools)?.toLowerCase(), top.toLowerCase());
  } finally { ctx.cleanup(); }
  // by name alone (folders that are not on this PC): the top of the drive, C:\Users, another drive, a network home,
  // upper and lower case, a neighbour whose name begins like the home folder's, a home that is a whole drive
  const at = (home: string, tools: string, there: string[]) =>
    binAbove({ home } as TestCtx, tools, (bin) => there.some((t) => t.toLowerCase() === bin.toLowerCase()));
  const me = 'C:\\Users\\scrutifai-nobody';
  assert.equal(at(me, `${me}\\.scrutifai\\agents`, ['C:\\node_modules\\.bin']), 'C:\\node_modules\\.bin');
  assert.equal(at(me, `${me}\\.scrutifai\\agents`, ['C:\\Users\\node_modules\\.bin']), 'C:\\Users\\node_modules\\.bin');
  assert.equal(at(me, `${me}\\.scrutifai\\agents`, [`${me}\\node_modules\\.bin`, `${me}\\.scrutifai\\node_modules\\.bin`, 'D:\\node_modules\\.bin']), null);
  assert.equal(at('C:\\Users\\Scrutifai-Nobody', 'c:\\users\\scrutifai-nobody\\.scrutifai\\agents', ['c:\\users\\scrutifai-nobody\\node_modules\\.bin']), null);
  assert.equal(at('Q:\\people\\nobody', 'Q:\\people\\nobody\\.scrutifai\\agents', ['Q:\\people\\node_modules\\.bin']), 'Q:\\people\\node_modules\\.bin');
  assert.equal(at('Q:\\', 'Q:\\.scrutifai\\agents', ['Q:\\node_modules\\.bin']), null);
  assert.equal(at('\\\\srv\\share\\nobody', '\\\\srv\\share\\nobody\\.scrutifai\\agents', ['\\\\srv\\share\\node_modules\\.bin']), '\\\\srv\\share\\node_modules\\.bin');
  assert.equal(at(me, `${me}2\\.scrutifai\\agents`, [`${me}2\\node_modules\\.bin`]), `${me}2\\node_modules\\.bin`);
});
