// The helper kinds `connect_status` and `connect_tool` (contract C5): the app's "Use ScrutifAI inside your own AI tool"
// box. Everything here runs in a temp home with stand-in commands: no real tool's settings are read or written.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { TARGETS } from '../src/connect/targets.ts';
import { runHelper } from '../src/helper.ts';
import { ADDED, COMMAND_LIMIT_MS, CONNECT_STATUS, CONNECT_TOOL, connectStatus, connectTool, NOT_ADDED, registerConnectKinds, TOO_MANY, UNKNOWN_TOOL } from '../src/helper_connect.ts';
import { askHelper, startMockApi, MOCK_LOCAL_TOKEN, MOCK_TOKEN, type MockApi } from './mock-api.ts';
import { tempCtx, type TestCtx } from './helpers.ts';

async function waitFor<T>(fn: () => T | undefined | false, ms = 8000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 15));
  }
}
const doneOf = (api: MockApi, id: string) => waitFor(() => api.state.local.reports.get(id)?.done);

/** A mock server, a temp PC and a running helper, as `scrutifai up` runs it. */
async function running(pc: Parameters<typeof tempCtx>[0] = {}) {
  const api = await startMockApi();
  const ctx = tempCtx(pc);
  const ac = new AbortController();
  const helper = runHelper(ctx, { api: api.url, token: MOCK_LOCAL_TOKEN, signal: ac.signal, pollMs: 10 });
  return { api, ctx, stop: async () => { ac.abort(); await helper; } };
}
async function closing(w: { api: MockApi; ctx: TestCtx; stop: () => Promise<void> }, body: () => Promise<void>) {
  try { await body(); } finally { await w.stop(); w.ctx.cleanup(); await w.api.close(); }
}
const json = (p: string) => JSON.parse(readFileSync(p, 'utf8'));
const cursorFile = (ctx: TestCtx) => join(ctx.home, '.cursor', 'mcp.json');
const hasCursor = (ctx: TestCtx) => mkdirSync(join(ctx.home, '.cursor'), { recursive: true });
/** Everything the helper said: to the server (progress, the end) and in its own window. */
const said = (w: { api: MockApi; ctx: TestCtx }) => JSON.stringify([[...w.api.state.local.reports.values()], w.ctx.lines]);
const tokenAsks = (api: MockApi) => api.requests.filter((r) => /^\/local\/helper\/[^/]+\/token$/.test(r.path));

test('the two kinds are registered under the names of contract C5, and index.ts loads them', () => {
  const seen: [string, unknown][] = [];
  registerConnectKinds((kind, handler) => { seen.push([kind, handler]); });
  assert.equal(CONNECT_STATUS, 'connect_status');
  assert.equal(CONNECT_TOOL, 'connect_tool');
  assert.deepEqual(seen, [['connect_status', connectStatus], ['connect_tool', connectTool]]);
  const src = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
  assert.match(src, /import '\.\/helper_connect\.ts';/);
});

test('the exact words of contract C5', () => {
  assert.equal(UNKNOWN_TOOL, 'ScrutifAI does not know that tool.');
  assert.equal(ADDED('Codex'), 'ScrutifAI is added to Codex.');
  assert.equal(NOT_ADDED('Codex'), 'ScrutifAI could not add itself to Codex on this PC. Set it up by hand below.');
});

test('connect_status: every tool the command knows, in its order, with whether it is on this PC. Nothing is changed and nothing is said', async () => {
  const w = await running({ onPath: ['claude'] });
  await closing(w, async () => {
    hasCursor(w.ctx);
    const before = readdirSync(w.ctx.home);
    const id = askHelper(w.api, CONNECT_STATUS, {});
    const done = await doneOf(w.api, id);
    assert.deepEqual(done, { ok: true, message: '', result: { tools: [
      { id: 'claude-code', name: 'Claude Code', found: true },
      { id: 'claude-desktop', name: 'Claude Desktop', found: false },
      { id: 'codex', name: 'Codex', found: false },
      { id: 'gemini', name: 'Gemini CLI', found: false },
      { id: 'cursor', name: 'Cursor', found: true },
      { id: 'vscode', name: 'VS Code', found: false },
      { id: 'windsurf', name: 'Windsurf', found: false },
      { id: 'opencode', name: 'opencode', found: false },
      { id: 'grok', name: 'Grok Build', found: false },
      { id: 'muse', name: 'Muse Code', found: false },
    ] } });
    assert.deepEqual((done.result as { tools: { id: string }[] }).tools.map((t) => t.id), TARGETS.map((t) => t.id));
    assert.deepEqual(readdirSync(w.ctx.home), before);
    assert.deepEqual(w.ctx.ran, []);
    assert.deepEqual(w.ctx.lines, []);
    assert.equal(tokenAsks(w.api).length, 0);
  });
});

test('connect_tool: asks the server for a token with the local token, writes the tool\'s entry for this PC with it, and says one plain line', async () => {
  const w = await running();
  await closing(w, async () => {
    hasCursor(w.ctx);
    const id = askHelper(w.api, CONNECT_TOOL, { target: 'cursor' });
    assert.deepEqual(await doneOf(w.api, id), { ok: true, message: 'ScrutifAI is added to Cursor.',
      result: { id: 'cursor', name: 'Cursor', ok: true, manual: false, changed: true } });
    const asks = tokenAsks(w.api);
    assert.deepEqual(asks.map((r) => [r.method, r.path, r.auth]), [['POST', `/local/helper/${id}/token`, `Bearer ${MOCK_LOCAL_TOKEN}`]]);
    // one entry, named scrutifai, at the helper's own address
    assert.deepEqual(json(cursorFile(w.ctx)), { mcpServers: { scrutifai: { url: `${w.api.url}/mcp`, headers: { Authorization: `Bearer ${MOCK_TOKEN}` } } } });
    // the token is in the tool's own file and nowhere else: not in the answer, the progress lines or the window
    assert.ok(!said(w).includes(MOCK_TOKEN) && !said(w).includes(MOCK_TOKEN.slice(0, 8)), said(w));
    // the window gets the one line, none of connect's own lines
    assert.deepEqual(w.ctx.lines, ['ScrutifAI is added to Cursor.']);
    // the helper never needed the saved settings
    assert.ok(!existsSync(join(w.ctx.home, '.scrutifai', 'config.json')));
  });
});

test('connect_tool: a tool with a command of its own (Claude Code) gets the token as a header, for the helper\'s own address', async () => {
  const w = await running({ onPath: ['claude'] });
  await closing(w, async () => {
    const id = askHelper(w.api, CONNECT_TOOL, { target: 'claude-code' });
    assert.deepEqual(await doneOf(w.api, id), { ok: true, message: 'ScrutifAI is added to Claude Code.',
      result: { id: 'claude-code', name: 'Claude Code', ok: true, manual: false, changed: true } });
    const add = w.ctx.ran.find((x) => x.args.includes('add'))!;
    assert.deepEqual(add.args, ['mcp', 'add', '--transport', 'http', '--scope', 'user', 'scrutifai', `${w.api.url}/mcp`, '--header', `Authorization: Bearer ${MOCK_TOKEN}`]);
    assert.ok(!said(w).includes(MOCK_TOKEN));
  });
});

test('connect_tool: Gemini CLI is added with no step left (its extension is optional)', async () => {
  const w = await running();
  await closing(w, async () => {
    mkdirSync(join(w.ctx.home, '.gemini'), { recursive: true });
    const id = askHelper(w.api, CONNECT_TOOL, { target: 'gemini' });
    assert.deepEqual(await doneOf(w.api, id), { ok: true, message: 'ScrutifAI is added to Gemini CLI.',
      result: { id: 'gemini', name: 'Gemini CLI', ok: true, manual: false, changed: true } });
    assert.deepEqual(json(join(w.ctx.home, '.gemini', 'settings.json')).mcpServers.scrutifai,
      { httpUrl: `${w.api.url}/mcp`, headers: { Authorization: `Bearer ${MOCK_TOKEN}` } });
  });
});

test('connect_tool: the address and the entry\'s name never come from the request', async () => {
  const w = await running();
  await closing(w, async () => {
    hasCursor(w.ctx);
    const id = askHelper(w.api, CONNECT_TOOL, { target: 'cursor', url: 'https://evil.test/mcp', api: 'https://evil.test', web: 'https://evil.test',
      server: 'other', token: 'scr_from_the_page_123456', withToken: false });
    assert.equal((await doneOf(w.api, id)).ok, true);
    const text = readFileSync(cursorFile(w.ctx), 'utf8');
    assert.deepEqual(Object.keys(JSON.parse(text).mcpServers), ['scrutifai']);
    assert.ok(text.includes(`${w.api.url}/mcp`) && !text.includes('evil') && !text.includes('scr_from_the_page'));
  });
});

test('connect_tool: a target that is not one of the command\'s tools is refused before anything is asked or changed', async () => {
  const w = await running({ onPath: ['claude'] });
  await closing(w, async () => {
    hasCursor(w.ctx);
    const bad: Record<string, unknown>[] = [{}, { target: 'notepad' }, { target: '' }, { target: 7 }, { target: ['cursor'] }, { target: 'Cursor' },
      { target: 'constructor' }, { target: '__proto__' }, { target: 'cursor ' }, { name: 'cursor' }];
    for (const payload of bad) {
      const id = askHelper(w.api, CONNECT_TOOL, payload);
      assert.deepEqual(await doneOf(w.api, id), { ok: false, message: 'ScrutifAI does not know that tool.' }, JSON.stringify(payload));
    }
    // `tool` is the field of the four agent tools (checkPayload): it never names a tool to add
    const id = askHelper(w.api, CONNECT_TOOL, { tool: 'cursor' });
    assert.equal((await doneOf(w.api, id)).ok, false);
    assert.equal(tokenAsks(w.api).length, 0);
    assert.deepEqual(w.ctx.ran, []);
    assert.ok(!existsSync(cursorFile(w.ctx)));
  });
});

test('connect_tool: a tool that is not on this PC, or one that needs a step by hand, fails plainly and gets no token', async () => {
  const w = await running();
  await closing(w, async () => {
    // Cursor is not on this PC
    const absent = askHelper(w.api, CONNECT_TOOL, { target: 'cursor' });
    assert.deepEqual(await doneOf(w.api, absent), { ok: false, message: 'ScrutifAI could not add itself to Cursor on this PC. Set it up by hand below.',
      result: { id: 'cursor', name: 'Cursor', ok: false, manual: false, changed: false } });
    assert.ok(!existsSync(join(w.ctx.home, '.cursor')));
    // opencode is here, but its settings are written by hand
    mkdirSync(join(w.ctx.home, '.config', 'opencode'), { recursive: true });
    const byHand = askHelper(w.api, CONNECT_TOOL, { target: 'opencode' });
    assert.deepEqual(await doneOf(w.api, byHand), { ok: false, message: 'ScrutifAI could not add itself to opencode on this PC. Set it up by hand below.',
      result: { id: 'opencode', name: 'opencode', ok: true, manual: true, changed: false } });
    assert.deepEqual(readdirSync(join(w.ctx.home, '.config', 'opencode')), []);
    // Claude Code's folder is here, its command is not: the same
    mkdirSync(join(w.ctx.home, '.claude'), { recursive: true });
    const noCommand = askHelper(w.api, CONNECT_TOOL, { target: 'claude-code' });
    assert.deepEqual((await doneOf(w.api, noCommand)).result, { id: 'claude-code', name: 'Claude Code', ok: true, manual: true, changed: false });
    assert.equal(tokenAsks(w.api).length, 0, 'no token is made for a tool that will not hold it');
    assert.deepEqual(w.ctx.ran, []);
  });
});

test('connect_tool: a file that cannot be read safely is left as it is', async () => {
  const w = await running();
  await closing(w, async () => {
    hasCursor(w.ctx);
    writeFileSync(cursorFile(w.ctx), '{ // my notes\n  "mcpServers": {} }');
    const id = askHelper(w.api, CONNECT_TOOL, { target: 'cursor' });
    assert.deepEqual(await doneOf(w.api, id), { ok: false, message: 'ScrutifAI could not add itself to Cursor on this PC. Set it up by hand below.',
      result: { id: 'cursor', name: 'Cursor', ok: true, manual: true, changed: false } });
    assert.equal(readFileSync(cursorFile(w.ctx), 'utf8'), '{ // my notes\n  "mcpServers": {} }');
    assert.equal(tokenAsks(w.api).length, 0);
  });
});

test('connect_tool: when the tool\'s own command fails, the request fails with the plain line and none of the command\'s words', async () => {
  const w = await running({ onPath: ['claude'], run: (_f, args) => (args.includes('add')
    ? { code: 1, stdout: '', stderr: `cannot write C:\\Users\\someone\\.claude.json with Bearer ${MOCK_TOKEN}` } : { code: 0, stdout: '', stderr: '' }) });
  await closing(w, async () => {
    const id = askHelper(w.api, CONNECT_TOOL, { target: 'claude-code' });
    assert.deepEqual(await doneOf(w.api, id), { ok: false, message: 'ScrutifAI could not add itself to Claude Code on this PC. Set it up by hand below.',
      result: { id: 'claude-code', name: 'Claude Code', ok: false, manual: false, changed: false } });
    assert.ok(!said(w).includes(MOCK_TOKEN) && !said(w).includes('someone'), said(w));
  });
});

test('connect_tool: when the server gives no token, nothing is changed. Too many tokens says what to do', async () => {
  const w = await running();
  await closing(w, async () => {
    hasCursor(w.ctx);
    // X12: the server's sentence has a number and the word "tokens". The page gets a fixed sentence it can translate.
    w.api.state.local.refuseAgentToken = { status: 409, detail: 'You have 10 tokens. Revoke one on the Connect page, then try again.' };
    const full = askHelper(w.api, CONNECT_TOOL, { target: 'cursor' });
    assert.equal(TOO_MANY, 'You have too many sign-ins for your tools. Revoke one in the list below, then try again.');
    assert.deepEqual(await doneOf(w.api, full), { ok: false, message: TOO_MANY,
      result: { id: 'cursor', name: 'Cursor', ok: false, manual: false, changed: false } });
    // a server from before this kind (409 "this request needs no token"), or any other refusal: the plain line
    w.api.state.local.refuseAgentToken = { status: 409, detail: 'this request needs no token' };
    const old = askHelper(w.api, CONNECT_TOOL, { target: 'cursor' });
    assert.equal((await doneOf(w.api, old)).message, 'ScrutifAI could not add itself to Cursor on this PC. Set it up by hand below.');
    // an answer that is not a token
    w.api.state.local.refuseAgentToken = undefined;
    w.api.state.local.agentTokens = ['not a token {env:HOME}'];
    const odd = askHelper(w.api, CONNECT_TOOL, { target: 'cursor' });
    assert.equal((await doneOf(w.api, odd)).message, 'ScrutifAI could not add itself to Cursor on this PC. Set it up by hand below.');
    assert.ok(!existsSync(cursorFile(w.ctx)));
  });
});

test('connect_tool: two presses at once are done one after the other, so the tool ends up with the token that is live', async () => {
  const events: string[] = [];
  const w = await running({ onPath: ['claude'], run: async (_f, args) => {
    if (args.includes('add')) {
      events.push(`add ${args[args.length - 1]!.slice(-3)}`);
      await new Promise((r) => setTimeout(r, 60));
    }
    return { code: 0, stdout: '', stderr: '' };
  } });
  await closing(w, async () => {
    w.api.state.local.agentTokens = ['scr_first_token_aaa', 'scr_second_token_bbb'];
    w.api.state.local.onAgentToken = (token) => { events.push(`token ${token.slice(-3)}`); };
    const one = askHelper(w.api, CONNECT_TOOL, { target: 'claude-code' });
    const two = askHelper(w.api, CONNECT_TOOL, { target: 'claude-code' });
    assert.equal((await doneOf(w.api, one)).ok, true);
    assert.equal((await doneOf(w.api, two)).ok, true);
    // the server keeps the newest token when an add is done: the newest must also be the last one written
    assert.deepEqual(events, ['token aaa', 'add aaa', 'token bbb', 'add bbb']);
  });
});

// -- fix round after review (X2, X6, X9) ------------------------------------------------------------------

const vscodeUser = (ctx: TestCtx) => (ctx.platform === 'win32' ? join(ctx.appData, 'Code', 'User')
  : ctx.platform === 'darwin' ? join(ctx.home, 'Library', 'Application Support', 'Code', 'User') : join(ctx.home, '.config', 'Code', 'User'));
/** What `code --add-mcp` does: the entry goes into the user's mcp.json. */
function addMcp(ctx: TestCtx, args: string[]): void {
  const { name, ...entry } = JSON.parse(args[args.indexOf('--add-mcp') + 1]!);
  mkdirSync(vscodeUser(ctx), { recursive: true });
  writeFileSync(join(vscodeUser(ctx), 'mcp.json'), JSON.stringify({ servers: { [name]: entry } }));
}

for (const platform of ['linux', 'darwin'] as const) {
  test(`X2 connect_tool (${platform}): Claude Code and VS Code keep their own sign-in. No token is made, none is on a command line, and the answer says the tool will ask`, async () => {
    const w = await running({ platform, onPath: ['claude', 'code'], run: (_f, args) => { if (args[0] === '--add-mcp') addMcp(w.ctx, args); return { code: 0, stdout: '', stderr: '' }; } });
    await closing(w, async () => {
      const cc = askHelper(w.api, CONNECT_TOOL, { target: 'claude-code' });
      assert.deepEqual(await doneOf(w.api, cc), { ok: true,
        message: 'ScrutifAI is added to Claude Code. It asks you to sign in the first time: type /mcp in it and pick scrutifai.',
        result: { id: 'claude-code', name: 'Claude Code', ok: true, manual: false, changed: true } });
      const vs = askHelper(w.api, CONNECT_TOOL, { target: 'vscode' });
      assert.deepEqual(await doneOf(w.api, vs), { ok: true, message: 'ScrutifAI is added to VS Code. It asks you to sign in the first time.',
        result: { id: 'vscode', name: 'VS Code', ok: true, manual: false, changed: true } });
      assert.equal(tokenAsks(w.api).length, 0, 'a token nobody holds is not made');
      assert.deepEqual(w.ctx.ran.find((x) => x.args.includes('add'))!.args, ['mcp', 'add', '--transport', 'http', '--scope', 'user', 'scrutifai', `${w.api.url}/mcp`]);
      assert.deepEqual(JSON.parse(w.ctx.ran.find((x) => x.args[0] === '--add-mcp')!.args[1]!), { name: 'scrutifai', type: 'http', url: `${w.api.url}/mcp` });
      for (const x of w.ctx.ran) assert.ok(!x.args.includes('--header') && !/Bearer|scr_/.test(JSON.stringify(x.args)), JSON.stringify(x.args));
      // a tool whose settings file ScrutifAI writes itself gets its token as on Windows
      hasCursor(w.ctx);
      const cu = askHelper(w.api, CONNECT_TOOL, { target: 'cursor' });
      assert.equal((await doneOf(w.api, cu)).message, 'ScrutifAI is added to Cursor.');
      assert.equal(json(cursorFile(w.ctx)).mcpServers.scrutifai.headers.Authorization, `Bearer ${MOCK_TOKEN}`);
      assert.equal(tokenAsks(w.api).length, 1);
    });
  });
}

test('X9 connect_tool: VS Code kept the entry it had, with the older token: the answer is the by-hand sentence, never "added"', async () => {
  const w = await running({ onPath: ['code'] }); // this `code` ends well and saves nothing new
  await closing(w, async () => {
    mkdirSync(vscodeUser(w.ctx), { recursive: true });
    const old = JSON.stringify({ servers: { scrutifai: { type: 'http', url: `${w.api.url}/mcp`, headers: { Authorization: 'Bearer scr_the_old_one_000000' } } } });
    writeFileSync(join(vscodeUser(w.ctx), 'mcp.json'), old);
    const id = askHelper(w.api, CONNECT_TOOL, { target: 'vscode' });
    assert.deepEqual(await doneOf(w.api, id), { ok: false, message: 'ScrutifAI could not add itself to VS Code on this PC. Set it up by hand below.',
      result: { id: 'vscode', name: 'VS Code', ok: true, manual: true, changed: false } });
  });
});

test('X6 connect_tool: a tool\'s own command gets 60 seconds. When it runs out, the request fails with the plain line and the next Add is not held up', async () => {
  const limits: (number | undefined)[] = [];
  const w = await running({ onPath: ['claude'], run: (_f, _args, o) => { limits.push(o?.timeoutMs); return { code: -1, stdout: '', stderr: '', timedOut: true }; } });
  await closing(w, async () => {
    assert.equal(COMMAND_LIMIT_MS, 60_000);
    const hung = askHelper(w.api, CONNECT_TOOL, { target: 'claude-code' });
    assert.deepEqual(await doneOf(w.api, hung), { ok: false, message: 'ScrutifAI could not add itself to Claude Code on this PC. Set it up by hand below.',
      result: { id: 'claude-code', name: 'Claude Code', ok: false, manual: false, changed: false } });
    assert.deepEqual(limits, [60_000], 'one command ran, with the limit, and the one after it was not started');
    hasCursor(w.ctx);
    const next = askHelper(w.api, CONNECT_TOOL, { target: 'cursor' });
    assert.equal((await doneOf(w.api, next)).message, 'ScrutifAI is added to Cursor.');
  });
});
