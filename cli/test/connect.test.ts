import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { runConnect } from '../src/connect/index.ts';
import { vscodeHas } from '../src/connect/targets.ts';
import { spawnSpec, type RunOptions } from '../src/env.ts';
import { tempCtx, type TestCtx } from './helpers.ts';

const URL_ = 'http://api.test/mcp';
const TOKEN = 'scr_secret_1234567890';

function put(path: string, text: string) { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); }
const read = (p: string) => readFileSync(p, 'utf8');
const json = (p: string) => JSON.parse(read(p));
function integrations(ctx: TestCtx): string {
  const root = join(ctx.home, '..', 'pkg-integrations');
  put(join(root, 'claude-code-plugin', 'skills', 'scrutifai-computers', 'SKILL.md'), '---\nname: scrutifai-computers\n---\n');
  put(join(root, 'claude-code-plugin', 'skills', 'scrutifai-team', 'SKILL.md'), '---\nname: scrutifai-team\n---\n');
  put(join(root, 'codex', 'scrutifai', 'SKILL.md'), '---\nname: scrutifai\n---\n');
  put(join(root, 'gemini', 'gemini-extension.json'), '{"name":"scrutifai","mcpServers":{"scrutifai":{"url":"https://app.scrutifai.com/mcp","type":"http"}}}');
  put(join(root, 'gemini', 'GEMINI.md'), '# ScrutifAI\n');
  return root;
}
const base = (ctx: TestCtx, extra: object = {}) =>
  ({ url: URL_, token: TOKEN, integrationsDir: integrations(ctx), dryRun: false, withToken: false, verifyWaitMs: 0, ...extra });

test('Claude Code: claude mcp add at user scope (URL only: it signs in with OAuth), skills copied', async () => {
  const ctx = tempCtx({ onPath: ['claude'] });
  try {
    const r = await runConnect(ctx, base(ctx));
    const add = ctx.ran.find((x) => x.args.includes('add'))!;
    assert.deepEqual(add.args, ['mcp', 'add', '--transport', 'http', '--scope', 'user', 'scrutifai', URL_]);
    const rm = ctx.ran.findIndex((x) => x.args.includes('remove'));
    assert.ok(rm >= 0 && rm < ctx.ran.indexOf(add), 'removes an old entry first');
    assert.ok(existsSync(join(ctx.home, '.claude', 'skills', 'scrutifai-computers', 'SKILL.md')));
    assert.ok(existsSync(join(ctx.home, '.claude', 'skills', 'scrutifai-team', 'SKILL.md')));
    assert.ok(r.find((t) => t.id === 'claude-code')!.ok);
  } finally { ctx.cleanup(); }
});

test('Claude Code with --with-token sends the header; the token is never printed in full', async () => {
  const ctx = tempCtx({ onPath: ['claude'] });
  try {
    await runConnect(ctx, base(ctx, { withToken: true }));
    const add = ctx.ran.find((x) => x.args.includes('add'))!;
    assert.deepEqual(add.args.slice(-2), ['--header', `Authorization: Bearer ${TOKEN}`]);
    assert.ok(!ctx.lines.join('\n').includes(TOKEN));
  } finally { ctx.cleanup(); }
});

test('Claude Code folder without the claude command: prints the command to run, changes nothing', async () => {
  const ctx = tempCtx();
  mkdirSync(join(ctx.home, '.claude'), { recursive: true });
  try {
    const r = await runConnect(ctx, base(ctx, { tool: 'claude-code' }));
    assert.equal(ctx.ran.length, 0);
    assert.ok(ctx.lines.some((l) => l.includes('claude mcp add --transport http --scope user scrutifai')));
    assert.equal(r[0].manual, true);
  } finally { ctx.cleanup(); }
});

test('Cursor: merges into ~/.cursor/mcp.json with a backup, other servers kept, token header', async () => {
  const ctx = tempCtx();
  const p = join(ctx.home, '.cursor', 'mcp.json');
  const old = JSON.stringify({ mcpServers: { other: { command: 'x' } } });
  put(p, old);
  try {
    await runConnect(ctx, base(ctx));
    assert.deepEqual(json(p).mcpServers, {
      other: { command: 'x' },
      scrutifai: { url: URL_, headers: { Authorization: `Bearer ${TOKEN}` } },
    });
    assert.equal(read(p + '.scrutifai-bak'), old);
  } finally { ctx.cleanup(); }
});

test('Gemini CLI: settings.json mcpServers with httpUrl and headers', async () => {
  const ctx = tempCtx();
  const p = join(ctx.home, '.gemini', 'settings.json');
  put(p, JSON.stringify({ theme: 'x', mcpServers: { a: { command: 'y' } } }));
  try {
    await runConnect(ctx, base(ctx));
    const s = json(p);
    assert.equal(s.theme, 'x');
    assert.deepEqual(s.mcpServers.a, { command: 'y' });
    assert.deepEqual(s.mcpServers.scrutifai, { httpUrl: URL_, headers: { Authorization: `Bearer ${TOKEN}` } });
    assert.ok(ctx.lines.some((l) => l.includes('gemini extensions install')), 'extension install is a printed step');
    const staged = join(ctx.home, '.scrutifai', 'gemini-extension');
    assert.deepEqual(json(join(staged, 'gemini-extension.json')).mcpServers.scrutifai, { url: URL_, type: 'http' }, 'the copy names this server');
    assert.ok(existsSync(join(staged, 'GEMINI.md')));
    assert.ok(ctx.lines.some((l) => l.includes(`gemini extensions install "${staged}"`)));
  } finally { ctx.cleanup(); }
});

test('Codex: [mcp_servers.scrutifai] in config.toml, other tables kept; skill copied to ~/.agents/skills', async () => {
  const ctx = tempCtx();
  const p = join(ctx.home, '.codex', 'config.toml');
  put(p, 'model = "o3"\n\n[mcp_servers.other]\ncommand = "x"\n');
  try {
    await runConnect(ctx, base(ctx));
    assert.equal(read(p), 'model = "o3"\n\n[mcp_servers.other]\ncommand = "x"\n\n[mcp_servers.scrutifai]\nurl = "http://api.test/mcp"\n');
    assert.ok(existsSync(p + '.scrutifai-bak'));
    assert.ok(existsSync(join(ctx.home, '.agents', 'skills', 'scrutifai', 'SKILL.md')));
    assert.ok(ctx.lines.some((l) => l.includes('codex mcp login scrutifai')));
  } finally { ctx.cleanup(); }
});

test('Codex with --with-token adds an http_headers table', async () => {
  const ctx = tempCtx();
  mkdirSync(join(ctx.home, '.codex'), { recursive: true });
  try {
    await runConnect(ctx, base(ctx, { withToken: true }));
    assert.equal(read(join(ctx.home, '.codex', 'config.toml')),
      `[mcp_servers.scrutifai]\nurl = "${URL_}"\n\n[mcp_servers.scrutifai.http_headers]\nAuthorization = "Bearer ${TOKEN}"\n`);
  } finally { ctx.cleanup(); }
});

test('Claude Desktop (Windows): mcp-remote bridge in %APPDATA%\\Claude\\claude_desktop_config.json', async () => {
  const ctx = tempCtx();
  const p = join(ctx.appData, 'Claude', 'claude_desktop_config.json');
  put(p, JSON.stringify({ globalShortcut: 'x' }));
  try {
    await runConnect(ctx, base(ctx));
    const c = json(p);
    assert.equal(c.globalShortcut, 'x');
    assert.deepEqual(c.mcpServers.scrutifai, {
      command: 'npx', args: ['-y', 'mcp-remote', URL_, '--header', 'Authorization:${AUTH_HEADER}'],
      env: { AUTH_HEADER: `Bearer ${TOKEN}` },
    });
  } finally { ctx.cleanup(); }
});

test('Claude Desktop (macOS) path', async () => {
  const ctx = tempCtx({ platform: 'darwin' });
  const dir = join(ctx.home, 'Library', 'Application Support', 'Claude');
  mkdirSync(dir, { recursive: true });
  try {
    await runConnect(ctx, base(ctx));
    assert.ok(existsSync(join(dir, 'claude_desktop_config.json')));
  } finally { ctx.cleanup(); }
});

test('Windsurf: serverUrl in ~/.codeium/windsurf/mcp_config.json', async () => {
  const ctx = tempCtx();
  mkdirSync(join(ctx.home, '.codeium', 'windsurf'), { recursive: true });
  try {
    await runConnect(ctx, base(ctx));
    assert.deepEqual(json(join(ctx.home, '.codeium', 'windsurf', 'mcp_config.json')).mcpServers.scrutifai,
      { serverUrl: URL_, headers: { Authorization: `Bearer ${TOKEN}` } });
  } finally { ctx.cleanup(); }
});

/** VS Code's user folder on the test PC, and what `code --add-mcp` does there: the entry goes into mcp.json. */
const vscodeUser = (ctx: TestCtx) => (ctx.platform === 'win32' ? join(ctx.appData, 'Code', 'User')
  : ctx.platform === 'darwin' ? join(ctx.home, 'Library', 'Application Support', 'Code', 'User') : join(ctx.home, '.config', 'Code', 'User'));
function addMcp(ctx: TestCtx, args: string[], file = join(vscodeUser(ctx), 'mcp.json')): void {
  const { name, ...entry } = JSON.parse(args[args.indexOf('--add-mcp') + 1]);
  const now = existsSync(file) ? json(file) : { servers: {} };
  now.servers[name] = entry;
  put(file, JSON.stringify(now, null, 2));
}
/** A PC with both tools: `claude` answers well, and `code --add-mcp` does what VS Code does. */
function claudeAndCode(ctx: TestCtx): void {
  const run = ctx.run;
  ctx.run = async (f, args, opts) => { if (args.includes('--add-mcp')) addMcp(ctx, args); return run(f, args, opts); };
}
/** A `code` that does what VS Code does. */
function vscodeWorks(ctx: TestCtx, file?: string): void {
  const run = ctx.run;
  ctx.run = async (f, args, opts) => { addMcp(ctx, args, file); return run(f, args, opts); };
}

test('VS Code: code --add-mcp with the server JSON (URL only: VS Code signs in with OAuth)', async () => {
  const ctx = tempCtx({ onPath: ['code'] });
  vscodeWorks(ctx);
  try {
    await runConnect(ctx, base(ctx, { tool: 'vscode' }));
    assert.equal(ctx.ran.length, 1);
    assert.equal(ctx.ran[0].args[0], '--add-mcp');
    assert.deepEqual(JSON.parse(ctx.ran[0].args[1]), { name: 'scrutifai', type: 'http', url: URL_ });
  } finally { ctx.cleanup(); }
});

test('opencode: printed step only (format not confirmed), nothing written', async () => {
  const ctx = tempCtx();
  const dir = join(ctx.home, '.config', 'opencode');
  mkdirSync(dir, { recursive: true });
  try {
    const r = await runConnect(ctx, base(ctx));
    assert.ok(!existsSync(join(dir, 'opencode.json')));
    assert.equal(r.find((t) => t.id === 'opencode')!.manual, true);
    assert.ok(ctx.lines.some((l) => l.includes('"type": "remote"')));
  } finally { ctx.cleanup(); }
});

test('a config file that is not plain JSON is left alone and the step is printed', async () => {
  const ctx = tempCtx();
  const p = join(ctx.home, '.cursor', 'mcp.json');
  put(p, '{ // my servers\n}');
  try {
    const r = await runConnect(ctx, base(ctx));
    assert.equal(read(p), '{ // my servers\n}');
    assert.ok(!existsSync(p + '.scrutifai-bak'));
    assert.equal(r.find((t) => t.id === 'cursor')!.manual, true);
  } finally { ctx.cleanup(); }
});

test('--dry-run writes nothing and runs nothing, but lists every change', async () => {
  const ctx = tempCtx({ onPath: ['claude'] });
  const p = join(ctx.home, '.cursor', 'mcp.json');
  put(p, '{}');
  try {
    await runConnect(ctx, base(ctx, { dryRun: true }));
    assert.equal(read(p), '{}');
    assert.equal(ctx.ran.length, 0);
    assert.ok(!existsSync(join(ctx.home, '.claude', 'skills')));
    const out = ctx.lines.join('\n');
    assert.match(out, /claude mcp add/);
    assert.match(out, /mcp\.json/);
    assert.ok(!out.includes(TOKEN));
  } finally { ctx.cleanup(); }
});

test('no tools found: says so and names the tools it looks for', async () => {
  const ctx = tempCtx();
  try {
    const r = await runConnect(ctx, base(ctx));
    assert.equal(r.length, 0);
    assert.ok(ctx.lines.some((l) => /No AI tools found/.test(l)));
  } finally { ctx.cleanup(); }
});

test('--tool with an unknown name fails with the list of names', async () => {
  const ctx = tempCtx();
  try {
    await assert.rejects(runConnect(ctx, base(ctx, { tool: 'nope' })), /claude-code.*cursor/s);
  } finally { ctx.cleanup(); }
});

test('a failing claude mcp add is reported, not hidden', async () => {
  const ctx = tempCtx({ onPath: ['claude'], run: (_f, a) => (a.includes('add') ? { code: 1, stdout: '', stderr: 'boom' } : { code: 0, stdout: '', stderr: '' }) });
  try {
    const r = await runConnect(ctx, base(ctx));
    const c = r.find((t) => t.id === 'claude-code')!;
    assert.equal(c.ok, false);
    assert.ok(ctx.lines.some((l) => l.includes('boom')));
  } finally { ctx.cleanup(); }
});

test('a new config file that holds the token is readable by its owner only', { skip: process.platform === 'win32' }, async () => {
  const ctx = tempCtx();
  const p = join(ctx.home, '.cursor', 'mcp.json');
  mkdirSync(dirname(p), { recursive: true }); // the tool is there, its config file is not yet
  try {
    await runConnect(ctx, base(ctx));
    assert.ok(read(p).includes(TOKEN));
    assert.equal(statSync(p).mode & 0o777, 0o600);
  } finally { ctx.cleanup(); }
});

// VS Code on Windows: `code` is code.cmd, a file that is not an npm shim. The safe start rule (spawnSpec) refuses it
// with the server JSON, which has quotes. So connect starts the program code.cmd itself runs, with an argument list.
const CODE_CMD = (folder: string) => ['@echo off', 'setlocal', 'set VSCODE_DEV=', 'set ELECTRON_RUN_AS_NODE=1',
  `"%~dp0..\\Code.exe" "%~dp0..\\${folder}resources\\app\\out\\cli.js" %*`, 'IF %ERRORLEVEL% NEQ 0 EXIT /b %ERRORLEVEL%', 'endlocal', ''].join('\r\n');

function vscodeInstall(ctx: TestCtx, o: { folder?: string; program?: boolean } = {}) {
  const root = join(ctx.home, '..', 'Microsoft VS Code');
  const folder = o.folder ?? '261c84cb1e\\';
  const cmd = join(root, 'bin', 'code.cmd');
  const exe = join(root, 'Code.exe');
  const cli = join(root, ...folder.split('\\').filter(Boolean), 'resources', 'app', 'out', 'cli.js');
  put(cmd, CODE_CMD(folder));
  if (o.program !== false) { put(exe, ''); put(cli, ''); }
  ctx.which = (c) => (c === 'code' ? cmd : null);
  const started: { file: string; args: string[]; opts?: RunOptions }[] = [];
  ctx.run = async (file, args, opts) => { started.push({ file, args, opts }); addMcp(ctx, args); return { code: 0, stdout: '', stderr: '' }; };
  return { cmd, exe, cli, started };
}

for (const folder of ['261c84cb1e\\', '']) {
  test(`VS Code on Windows (${folder ? 'program in a version folder' : 'older layout'}): its real program is started with an argument list, never code.cmd`, async () => {
    const ctx = tempCtx({ env: { SCRUTIFAI_LOCAL_TOKEN: 'install-token', VSCODE_DEV: '1', PATH: 'x' } });
    const vs = vscodeInstall(ctx, { folder });
    try {
      const r = await runConnect(ctx, base(ctx, { tool: 'vscode', withToken: true }));
      assert.deepEqual(r, [{ id: 'vscode', name: 'VS Code', ok: true, manual: false, changed: true }]);
      assert.equal(vs.started.length, 1);
      const s = vs.started[0];
      assert.equal(s.file, vs.exe);
      assert.equal(s.args[0], vs.cli);
      assert.equal(s.args[1], '--add-mcp');
      assert.deepEqual(JSON.parse(s.args[2]), { name: 'scrutifai', type: 'http', url: URL_, headers: { Authorization: `Bearer ${TOKEN}` } });
      // the real start rule takes it: no cmd.exe, the arguments as they are
      assert.deepEqual(spawnSpec(s.file, s.args, 'win32'), { file: vs.exe, args: s.args, verbatim: false });
      assert.throws(() => spawnSpec(vs.cmd, s.args.slice(1), 'win32'), /cannot start this tool safely/, 'code.cmd itself stays refused');
      assert.equal(s.opts?.env?.ELECTRON_RUN_AS_NODE, '1');
      assert.equal(s.opts?.env?.PATH, 'x', 'the rest of the environment is kept');
      assert.ok(!('SCRUTIFAI_LOCAL_TOKEN' in s.opts!.env!), "the install's token is not passed on");
      assert.ok(!('VSCODE_DEV' in s.opts!.env!), 'code.cmd clears VSCODE_DEV, so does connect');
      assert.ok(!ctx.lines.join('\n').includes('FAILED'));
      assert.ok(!ctx.lines.join('\n').includes(TOKEN));
    } finally { ctx.cleanup(); }
  });
}

test('VS Code on Windows, its program not found: nothing is started, the step to do by hand is printed, no failure', async () => {
  const ctx = tempCtx();
  const vs = vscodeInstall(ctx, { program: false });
  try {
    const r = await runConnect(ctx, base(ctx, { tool: 'vscode' }));
    assert.equal(vs.started.length, 0);
    assert.deepEqual(r, [{ id: 'vscode', name: 'VS Code', ok: true, manual: true, changed: false }]);
    const text = ctx.lines.join('\n');
    assert.ok(!text.includes('FAILED'));
    assert.match(text, /In VS Code run "MCP: Add Server", pick HTTP, and enter http:\/\/api\.test\/mcp/);
  } finally { ctx.cleanup(); }
});

test('VS Code on Windows: a code.cmd that points outside its own install is not followed', async () => {
  const ctx = tempCtx();
  const vs = vscodeInstall(ctx, { program: false });
  const other = join(ctx.home, '..', 'elsewhere');
  put(join(other, 'Code.exe'), ''); put(join(other, 'resources', 'app', 'out', 'cli.js'), '');
  put(vs.cmd, `"%~dp0..\\..\\elsewhere\\Code.exe" "%~dp0..\\..\\elsewhere\\resources\\app\\out\\cli.js" %*\r\n`);
  try {
    const r = await runConnect(ctx, base(ctx, { tool: 'vscode' }));
    assert.equal(vs.started.length, 0);
    assert.equal(r[0].manual, true);
  } finally { ctx.cleanup(); }
});

test('VS Code on another system: the code command is started as it is', async () => {
  const ctx = tempCtx({ onPath: ['code'], platform: 'linux' });
  vscodeWorks(ctx);
  try {
    const r = await runConnect(ctx, base(ctx, { tool: 'vscode' }));
    assert.equal(ctx.ran.length, 1);
    assert.equal(ctx.ran[0].args[0], '--add-mcp');
    assert.deepEqual(r, [{ id: 'vscode', name: 'VS Code', ok: true, manual: false, changed: true }]);
    assert.ok(ctx.lines.includes('  - add the scrutifai server to your VS Code profile'));
  } finally { ctx.cleanup(); }
});

// Fix round 7 (X6): exit code 0 is not proof. The entry is read back from VS Code's own files.
test('VS Code: a code command that ends well but saved no entry is not called connected: the step to do by hand is printed', async () => {
  for (const platform of ['win32', 'linux'] as const) {
    const ctx = tempCtx({ onPath: ['code'], platform });
    try {
      const r = await runConnect(ctx, base(ctx, { tool: 'vscode' }));
      assert.equal(ctx.ran.length, 1);
      assert.deepEqual(r, [{ id: 'vscode', name: 'VS Code', ok: true, manual: true, changed: false }]);
      const text = ctx.lines.join('\n');
      assert.match(text, /do this yourself: VS Code did not save the scrutifai server\. In VS Code run "MCP: Add Server", pick HTTP, and enter http:\/\/api\.test\/mcp/);
      assert.ok(!text.includes('add the scrutifai server to your VS Code profile'));
      assert.ok(!text.includes('FAILED'));
    } finally { ctx.cleanup(); }
  }
});

test('VS Code: an entry with the same name for another address is not ours', async () => {
  const ctx = tempCtx({ onPath: ['code'] });
  try {
    put(join(vscodeUser(ctx), 'mcp.json'), JSON.stringify({ servers: { scrutifai: { type: 'http', url: 'http://old.test/mcp' }, other: { type: 'http', url: URL_ } } }));
    const r = await runConnect(ctx, base(ctx, { tool: 'vscode' }));
    assert.equal(r[0].manual, true);
    assert.equal(r[0].changed, false);
  } finally { ctx.cleanup(); }
});

test('VS Code: the entry is found in a named profile, in the settings of an older VS Code, and in a file with comments', async () => {
  const cases: [string, (ctx: TestCtx, args: string[]) => void][] = [
    ['a named profile', (ctx, args) => addMcp(ctx, args, join(vscodeUser(ctx), 'profiles', '-5d2f1c', 'mcp.json'))],
    ['older settings', (ctx) => put(join(vscodeUser(ctx), 'settings.json'), JSON.stringify({ 'editor.fontSize': 14, mcp: { servers: { scrutifai: { type: 'http', url: URL_ } } } }))],
    ['comments', (ctx) => put(join(vscodeUser(ctx), 'mcp.json'), `{\n  // my servers\n  "servers": {\n    "scrutifai": { "type": "http", "url": "${URL_}" },\n  }\n}\n`)],
  ];
  for (const [what, write] of cases) {
    const ctx = tempCtx({ onPath: ['code'] });
    ctx.run = async (_f, args) => { write(ctx, args); return { code: 0, stdout: '', stderr: '' }; };
    try {
      const r = await runConnect(ctx, base(ctx, { tool: 'vscode' }));
      assert.deepEqual(r, [{ id: 'vscode', name: 'VS Code', ok: true, manual: false, changed: true }], what);
    } finally { ctx.cleanup(); }
  }
});

test('VS Code: an entry that VS Code saves a moment after its command ended is waited for', async () => {
  const ctx = tempCtx({ onPath: ['code'] });
  ctx.run = async (_f, args) => { setTimeout(() => addMcp(ctx, args), 150); return { code: 0, stdout: '', stderr: '' }; };
  try {
    const r = await runConnect(ctx, base(ctx, { tool: 'vscode', verifyWaitMs: 3000 }));
    assert.deepEqual(r, [{ id: 'vscode', name: 'VS Code', ok: true, manual: false, changed: true }]);
  } finally { ctx.cleanup(); }
});

test('Claude Code on Windows as a .cmd that is not an npm shim, with a token: not started, the command to run is printed, no failure', async () => {
  const ctx = tempCtx();
  const cmd = join(ctx.home, '..', 'tools', 'claude.cmd');
  put(cmd, '@echo off\r\ncall "C:\\somewhere\\run-claude.bat" %*\r\n');
  ctx.which = (c) => (c === 'claude' ? cmd : null);
  try {
    const r = await runConnect(ctx, base(ctx, { tool: 'claude-code', withToken: true }));
    assert.equal(ctx.ran.length, 0, 'the old entry is not removed either');
    assert.deepEqual(r, [{ id: 'claude-code', name: 'Claude Code', ok: true, manual: true, changed: false }]);
    const text = ctx.lines.join('\n');
    assert.ok(!text.includes('FAILED'));
    assert.match(text, /claude mcp add --transport http --scope user scrutifai http:\/\/api\.test\/mcp --header/);
    assert.ok(!text.includes(TOKEN));
    // K-1: the token in the printed command is shortened, and the line says so and where the full one is
    assert.ok(text.includes('Bearer scr_…7890"'), 'the shortened token is what is printed');
    assert.match(text, /The token shown here is shortened\. Put the full one in its place: it is in ~\/\.scrutifai\/config\.json\./);
  } finally { ctx.cleanup(); }
});

test('Claude Code on Windows as a plain .cmd without a token: started (every argument is plain)', async () => {
  const ctx = tempCtx();
  const cmd = join(ctx.home, '..', 'tools', 'claude.cmd');
  put(cmd, '@echo off\r\ncall "C:\\somewhere\\run-claude.bat" %*\r\n');
  ctx.which = (c) => (c === 'claude' ? cmd : null);
  try {
    const r = await runConnect(ctx, base(ctx, { tool: 'claude-code' }));
    assert.equal(ctx.ran.length, 2);
    assert.equal(r[0].changed, true);
    for (const x of ctx.ran) assert.doesNotThrow(() => spawnSpec(x.file, x.args, 'win32'));
  } finally { ctx.cleanup(); }
});

test('a tool that only got a step to do by hand is not counted as changed', async () => {
  const ctx = tempCtx();
  mkdirSync(join(ctx.home, '.config', 'opencode'), { recursive: true });
  try {
    const r = await runConnect(ctx, base(ctx, { tool: 'opencode' }));
    assert.deepEqual(r, [{ id: 'opencode', name: 'opencode', ok: true, manual: true, changed: false }]);
  } finally { ctx.cleanup(); }
});

// -- fix round after review (X2, X6, X9) ------------------------------------------------------------------

for (const platform of ['linux', 'darwin'] as const) {
  test(`X2 (${platform}): the token is never on another program's command line. Claude Code and VS Code sign in themselves, with --with-token too`, async () => {
    const ctx = tempCtx({ platform, onPath: ['claude', 'code'] });
    claudeAndCode(ctx);
    mkdirSync(join(ctx.home, '.cursor'), { recursive: true });
    mkdirSync(join(ctx.home, '.codex'), { recursive: true });
    try {
      const r = await runConnect(ctx, base(ctx, { withToken: true }));
      assert.ok(ctx.ran.length >= 3, 'claude mcp remove, claude mcp add, code --add-mcp');
      for (const x of ctx.ran) assert.ok(!JSON.stringify(x.args).includes(TOKEN) && !x.args.includes('--header'), JSON.stringify(x.args));
      assert.deepEqual(ctx.ran.find((x) => x.args.includes('add'))!.args, ['mcp', 'add', '--transport', 'http', '--scope', 'user', 'scrutifai', URL_]);
      assert.deepEqual(JSON.parse(ctx.ran.find((x) => x.args[0] === '--add-mcp')!.args[1]), { name: 'scrutifai', type: 'http', url: URL_ });
      // the result says so, the way the sign-in notes do without a token
      const out = ctx.lines.join('\n');
      assert.match(out, /The first time, Claude Code asks you to sign in to ScrutifAI: type \/mcp in Claude Code and pick scrutifai\./);
      assert.match(out, /VS Code asks you to sign in to ScrutifAI the first time it starts the server\./);
      for (const id of ['claude-code', 'vscode']) assert.deepEqual(r.find((t) => t.id === id), { id, name: r.find((t) => t.id === id)!.name, ok: true, manual: false, changed: true });
      // a tool whose settings file ScrutifAI writes itself keeps the token on every platform
      assert.equal(json(join(ctx.home, '.cursor', 'mcp.json')).mcpServers.scrutifai.headers.Authorization, `Bearer ${TOKEN}`);
      assert.ok(read(join(ctx.home, '.codex', 'config.toml')).includes(`Bearer ${TOKEN}`));
      assert.ok(!out.includes(TOKEN));
    } finally { ctx.cleanup(); }
  });
}

test('X2: on Windows the token still goes to Claude Code and VS Code when it is asked for', async () => {
  const ctx = tempCtx({ platform: 'win32', onPath: ['claude', 'code'] });
  claudeAndCode(ctx);
  try {
    await runConnect(ctx, base(ctx, { withToken: true }));
    assert.deepEqual(ctx.ran.find((x) => x.args.includes('add'))!.args.slice(-2), ['--header', `Authorization: Bearer ${TOKEN}`]);
    assert.deepEqual(JSON.parse(ctx.ran.find((x) => x.args[0] === '--add-mcp')!.args[1]).headers, { Authorization: `Bearer ${TOKEN}` });
  } finally { ctx.cleanup(); }
});

test('X9: with a token, VS Code counts as saved only when its entry holds that token', () => {
  const ctx = tempCtx();
  const file = join(vscodeUser(ctx), 'mcp.json');
  try {
    put(file, JSON.stringify({ servers: { scrutifai: { type: 'http', url: URL_, headers: { Authorization: 'Bearer scr_the_old_one_000000' } } } }));
    assert.equal(vscodeHas(ctx, 'scrutifai', URL_), true, 'without a token the name and the address are enough');
    assert.equal(vscodeHas(ctx, 'scrutifai', URL_, TOKEN), false, 'the entry VS Code kept holds an older token');
    put(file, JSON.stringify({ servers: { scrutifai: { type: 'http', url: URL_ } } }));
    assert.equal(vscodeHas(ctx, 'scrutifai', URL_, TOKEN), false, 'an entry with no token');
    put(file, JSON.stringify({ servers: { scrutifai: { type: 'http', url: URL_, headers: { Authorization: `Bearer ${TOKEN}` } } } }));
    assert.equal(vscodeHas(ctx, 'scrutifai', URL_, TOKEN), true);
    // a file with comments is searched as text: the token must come after the name there too
    put(file, `{ // mine\n "servers": { "scrutifai": { "url": ${JSON.stringify(URL_)}, "headers": { "Authorization": "Bearer scr_the_old_one_000000" } } } }`);
    assert.equal(vscodeHas(ctx, 'scrutifai', URL_, TOKEN), false);
    put(file, `{ // mine\n "servers": { "scrutifai": { "url": ${JSON.stringify(URL_)}, "headers": { "Authorization": "Bearer ${TOKEN}" } } } }`);
    assert.equal(vscodeHas(ctx, 'scrutifai', URL_, TOKEN), true);
  } finally { ctx.cleanup(); }
});

test('X9: VS Code kept an older entry: the result is the step by hand, never "added"', async () => {
  const ctx = tempCtx({ onPath: ['code'] });
  // a `code --add-mcp` that ends well and leaves the entry it already had
  put(join(vscodeUser(ctx), 'mcp.json'), JSON.stringify({ servers: { scrutifai: { type: 'http', url: URL_, headers: { Authorization: 'Bearer scr_the_old_one_000000' } } } }));
  try {
    const r = await runConnect(ctx, base(ctx, { tool: 'vscode', withToken: true }));
    assert.deepEqual(r, [{ id: 'vscode', name: 'VS Code', ok: true, manual: true, changed: false }]);
    assert.match(ctx.lines.join('\n'), /do this yourself: VS Code did not save the scrutifai server\./);
  } finally { ctx.cleanup(); }
});

test('X6: a time limit for a tool\'s own command is passed on only when one is set, and a command that ran out of time ends that tool\'s steps', async () => {
  const limits: (number | undefined)[] = [];
  const ctx = tempCtx({ onPath: ['claude'], run: (_f, _a, o) => { limits.push(o?.timeoutMs); return { code: 0, stdout: '', stderr: '' }; } });
  try {
    await runConnect(ctx, base(ctx, { tool: 'claude-code' }));
    assert.deepEqual(limits, [undefined, undefined], 'the connect command sets no limit');
    limits.length = 0;
    await runConnect(ctx, base(ctx, { tool: 'claude-code', commandTimeoutMs: 60_000 }));
    assert.deepEqual(limits, [60_000, 60_000]);
  } finally { ctx.cleanup(); }
  // `claude mcp remove` hangs: its failure is not passed over as other failures of that step are, and `mcp add` is not started
  const hung = tempCtx({ onPath: ['claude'], run: () => ({ code: -1, stdout: '', stderr: '', timedOut: true }) });
  try {
    const r = await runConnect(hung, base(hung, { tool: 'claude-code', commandTimeoutMs: 60_000 }));
    assert.deepEqual(r, [{ id: 'claude-code', name: 'Claude Code', ok: false, manual: false, changed: false }]);
    assert.equal(hung.ran.length, 1);
    assert.match(hung.lines.join('\n'), /FAILED: .*\n?.*did not finish in 60 seconds/);
  } finally { hung.cleanup(); }
});

// Grok Build and Muse Code. Both shapes are the ones each tool's own `mcp add` wrote on the build PC on 2026-12-28
// (grok 2.0.25, Muse Code 1.5.5).

test('Grok Build: [mcp_servers.scrutifai] in ~/.grok/config.toml, other tables kept, and how to sign in', async () => {
  const ctx = tempCtx();
  const p = join(ctx.home, '.grok', 'config.toml');
  put(p, '[cli]\nchannel = "unified"\n\n[mcp_servers.other]\ncommand = "x"\n');
  try {
    const r = await runConnect(ctx, base(ctx));
    assert.deepEqual(r.find((t) => t.id === 'grok'), { id: 'grok', name: 'Grok Build', ok: true, manual: false, changed: true });
    assert.equal(read(p), '[cli]\nchannel = "unified"\n\n[mcp_servers.other]\ncommand = "x"\n\n[mcp_servers.scrutifai]\nurl = "http://api.test/mcp"\nenabled = true\n');
    assert.ok(existsSync(p + '.scrutifai-bak'));
    assert.ok(ctx.lines.some((l) => l.includes('/mcps')), 'says how to sign in from Grok');
    assert.ok(!read(p).includes(TOKEN));
  } finally { ctx.cleanup(); }
});

test('Grok Build with --with-token adds a headers table, in the folder GROK_HOME names', async () => {
  const ctx = tempCtx();
  const home = join(ctx.home, 'elsewhere', 'grok');
  ctx.env.GROK_HOME = home;
  mkdirSync(home, { recursive: true });
  try {
    await runConnect(ctx, base(ctx, { tool: 'grok', withToken: true }));
    assert.equal(read(join(home, 'config.toml')),
      `[mcp_servers.scrutifai]\nurl = "${URL_}"\nenabled = true\n\n[mcp_servers.scrutifai.headers]\nAuthorization = "Bearer ${TOKEN}"\n`);
    assert.ok(!existsSync(join(ctx.home, '.grok', 'config.toml')));
    assert.ok(!ctx.lines.some((l) => l.includes('/mcps')), 'with a token there is no sign-in step');
  } finally { ctx.cleanup(); }
});

test('Grok Build: a second connect replaces the entry and writes it once', async () => {
  const ctx = tempCtx();
  mkdirSync(join(ctx.home, '.grok'), { recursive: true });
  try {
    await runConnect(ctx, base(ctx, { tool: 'grok', withToken: true }));
    await runConnect(ctx, base(ctx, { tool: 'grok' }));
    assert.equal(read(join(ctx.home, '.grok', 'config.toml')), `[mcp_servers.scrutifai]\nurl = "${URL_}"\nenabled = true\n`);
  } finally { ctx.cleanup(); }
});

test('Muse Code: mcpServers.scrutifai in ~/.config/muse/settings.json, other keys kept, and how to sign in', async () => {
  const ctx = tempCtx();
  const p = join(ctx.home, '.config', 'muse', 'settings.json');
  put(p, '{"schema_version": 1, "model": "muse-spark-1.2", "mcpServers": {"other": {"command": "x"}}}');
  try {
    const r = await runConnect(ctx, base(ctx));
    assert.deepEqual(r.find((t) => t.id === 'muse'), { id: 'muse', name: 'Muse Code', ok: true, manual: false, changed: true });
    assert.deepEqual(json(p), { schema_version: 1, model: 'muse-spark-1.2',
      mcpServers: { other: { command: 'x' }, scrutifai: { type: 'streamable-http', url: URL_ } } });
    assert.ok(ctx.lines.some((l) => l.includes('muse mcp login scrutifai')));
  } finally { ctx.cleanup(); }
});

test('Muse Code: a new settings file gets schema_version 1, and --with-token puts the header in it', async () => {
  const ctx = tempCtx();
  const dir = join(ctx.home, 'xdg');
  ctx.env.XDG_CONFIG_HOME = dir;
  mkdirSync(join(dir, 'muse'), { recursive: true });
  try {
    await runConnect(ctx, base(ctx, { tool: 'muse', withToken: true }));
    assert.deepEqual(json(join(dir, 'muse', 'settings.json')), { schema_version: 1,
      mcpServers: { scrutifai: { type: 'streamable-http', url: URL_, headers: { Authorization: `Bearer ${TOKEN}` } } } });
    assert.ok(!existsSync(join(ctx.home, '.config', 'muse', 'settings.json')));
    assert.ok(!ctx.lines.some((l) => l.includes('muse mcp login')), 'with a token there is no sign-in step');
  } finally { ctx.cleanup(); }
});

test('Muse Code: a settings file that is not plain JSON is left alone and the step is printed', async () => {
  const ctx = tempCtx();
  const p = join(ctx.home, '.config', 'muse', 'settings.json');
  put(p, '{ // mine\n "schema_version": 1 }');
  try {
    const r = await runConnect(ctx, base(ctx, { tool: 'muse' }));
    assert.deepEqual(r, [{ id: 'muse', name: 'Muse Code', ok: true, manual: true, changed: false }]);
    assert.equal(read(p), '{ // mine\n "schema_version": 1 }');
    assert.ok(ctx.lines.some((l) => l.includes(`muse mcp add scrutifai --url ${URL_}`)));
  } finally { ctx.cleanup(); }
});

test('--tool takes grok and muse, and neither is found on a PC without them', async () => {
  const ctx = tempCtx();
  try {
    await assert.rejects(runConnect(ctx, base(ctx, { tool: 'nope' })), /grok.*muse/s);
    assert.equal((await runConnect(ctx, base(ctx))).length, 0);
  } finally { ctx.cleanup(); }
});
