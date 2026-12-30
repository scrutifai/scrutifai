import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import { agentsDir, keysPath, readKeys, saveProvider, toolBin } from '../src/agents/store.ts';
import { detectHarnesses, HARNESSES, spawnAgent, type MemberSetup } from '../src/harnesses/index.ts';
import { memberPermission, needsKey, opencode, OPENCODE_PERMISSION, PROVIDERS } from '../src/harnesses/opencode.ts';
import { plantTool, tempCtx } from './helpers.ts';

const setup = (ctx: { home: string; cwd: string }, model: string): MemberSetup => ({
  label: 'W1', runId: 'run-1', mcpUrl: 'http://127.0.0.1:8000/mcp', token: 'scr_tok', model,
  privDir: join(ctx.home, '.scrutifai', 'teams', 't1'), workDir: ctx.cwd, outDir: join(ctx.cwd, 'out'),
  denyDirs: [join(ctx.home, '.scrutifai')],
});

test('keys.json: saved under ~/.scrutifai/agents, readable only by the user, one entry per provider', async () => {
  const ctx = tempCtx({ platform: 'linux' });
  try {
    assert.deepEqual(readKeys(ctx), {});
    await saveProvider(ctx, 'openai', { apiKey: 'sk-one', model: 'gpt-x' });
    await saveProvider(ctx, 'ollama', { model: 'llama3.2' });
    assert.equal(keysPath(ctx), join(ctx.home, '.scrutifai', 'agents', 'keys.json'));
    assert.deepEqual(JSON.parse(readFileSync(keysPath(ctx), 'utf8')), { providers: {
      openai: { apiKey: 'sk-one', models: ['gpt-x'] }, ollama: { models: ['llama3.2'] } } });
    if (process.platform !== 'win32') assert.equal(statSync(keysPath(ctx)).mode & 0o777, 0o600);
    // a second model for the same provider keeps the key; a new key replaces the old one
    await saveProvider(ctx, 'openai', { model: 'gpt-y' });
    assert.deepEqual(readKeys(ctx).openai, { apiKey: 'sk-one', models: ['gpt-x', 'gpt-y'] });
    await saveProvider(ctx, 'openai', { apiKey: 'sk-two', model: 'gpt-x' });
    assert.deepEqual(readKeys(ctx).openai, { apiKey: 'sk-two', models: ['gpt-x', 'gpt-y'] });
    assert.deepEqual(ctx.ran, []); // no icacls off Windows
  } finally { ctx.cleanup(); }
});

test('keys.json on Windows: the file is closed to other accounts with icacls', async () => {
  const ctx = tempCtx({ platform: 'win32', env: { USERNAME: 'sam' } });
  try {
    await saveProvider(ctx, 'custom', { baseUrl: 'http://10.0.0.5:8080/v1', apiKey: 'k', model: 'my-model' });
    // by its full path: a bare `icacls` is looked for in the folder ScrutifAI was started in first (fix round 6, V-1)
    assert.deepEqual(ctx.ran, [{ file: 'C:\\Windows\\System32\\icacls.exe', args: [keysPath(ctx), '/inheritance:r', '/grant:r', 'sam:F'] }]);
    assert.deepEqual(readKeys(ctx).custom, { apiKey: 'k', baseUrl: 'http://10.0.0.5:8080/v1', models: ['my-model'] });
  } finally { ctx.cleanup(); }
});

test('keys.json that is broken reads as empty and is replaced on the next save', async () => {
  const ctx = tempCtx({ platform: 'linux' });
  try {
    mkdirSync(agentsDir(ctx), { recursive: true });
    writeFileSync(keysPath(ctx), '{not json');
    assert.deepEqual(readKeys(ctx), {});
    await saveProvider(ctx, 'ollama', { model: 'qwen3' });
    assert.deepEqual(readKeys(ctx), { ollama: { models: ['qwen3'] } });
  } finally { ctx.cleanup(); }
});

test('toolBin: only ScrutifAI\'s own copy at the pinned version, for every tool, never one on PATH', () => {
  for (const platform of ['win32', 'linux'] as const) {
    const ctx = tempCtx({ platform, onPath: ['claude', 'codex', 'gemini', 'opencode'] });
    try {
      for (const id of ['claude', 'codex', 'gemini', 'opencode'] as const) {
        assert.equal(toolBin(ctx, id), null, id); // one on PATH is never used
        plantTool(ctx, id, { version: '9.9.9' });
        assert.equal(toolBin(ctx, id), null, id); // nor another version
        const own = plantTool(ctx, id);
        assert.equal(toolBin(ctx, id), own, id);
      }
      assert.match(toolBin(ctx, 'codex')!, /node_modules[\\/]@openai[\\/]codex[\\/]bin[\\/]codex\.js$/); // the package's own `bin`, not .bin/codex.cmd
    } finally { ctx.cleanup(); }
  }
});

test('the harness table has opencode next to claude, codex and gemini, and every one finds a tool ScrutifAI installed', () => {
  assert.deepEqual(HARNESSES.map((h) => h.id), ['claude', 'codex', 'gemini', 'opencode']);
  const ctx = tempCtx({ platform: 'linux' });
  try {
    assert.deepEqual(detectHarnesses(ctx), []);
    const ids = ['claude', 'codex', 'gemini', 'opencode'] as const;
    const entries = ids.map((id) => plantTool(ctx, id));
    assert.deepEqual(detectHarnesses(ctx).map((f) => [f.harness.id, f.exe]), ids.map((id, i) => [id, entries[i]]));
  } finally { ctx.cleanup(); }
});

test('opencode models: one per saved model, named provider/model; none without keys.json', async () => {
  const ctx = tempCtx({ platform: 'linux' });
  try {
    assert.deepEqual(opencode.models(ctx), []);
    await saveProvider(ctx, 'openrouter', { apiKey: 'sk-or', model: 'qwen/qwen3-coder' });
    await saveProvider(ctx, 'ollama', { model: 'llama3.2' });
    assert.deepEqual(opencode.models(ctx), [
      { id: 'openrouter/qwen/qwen3-coder', name: 'qwen/qwen3-coder (OpenRouter)', harness: 'opencode' },
      { id: 'ollama/llama3.2', name: 'llama3.2 (Ollama)', harness: 'opencode' },
    ]);
  } finally { ctx.cleanup(); }
});

test('opencode with an API key: its own config file, the key and the token only in the environment', async () => {
  const ctx = tempCtx({ platform: 'linux' });
  try {
    await saveProvider(ctx, 'openrouter', { apiKey: 'sk-or-secret', model: 'qwen/qwen3-coder' });
    const s = setup(ctx, 'openrouter/qwen/qwen3-coder');
    const p = opencode.plan(ctx, '/x/opencode', s);
    const file = join(s.privDir, 'opencode-w1.json');
    assert.deepEqual(p.args, ['run', '--pure', '--format', 'json', '--model', 'openrouter/qwen/qwen3-coder']);
    assert.deepEqual(p.env, { OPENCODE_CONFIG: file, XDG_CONFIG_HOME: join(s.privDir, 'opencode-w1-config'),
      OPENCODE_DISABLE_PROJECT_CONFIG: '1', OPENCODE_DISABLE_CLAUDE_CODE: '1',
      OPENCODE_DISABLE_AUTOUPDATE: '1', OPENCODE_DISABLE_LSP_DOWNLOAD: '1', npm_config_offline: 'true',
      OPENCODE_CONFIG_CONTENT: JSON.stringify({ permission: memberPermission(s.outDir, 'linux') }),
      SCRUTIFAI_AUTH: 'Bearer scr_tok', SCRUTIFAI_LLM_KEY: 'sk-or-secret' });
    assert.deepEqual(p.files.map((f) => f.path), [file]);
    const text = p.files[0].content;
    assert.ok(!text.includes('sk-or-secret') && !text.includes('scr_tok'));
    assert.ok(!p.args.join(' ').includes('sk-or-secret'));
    assert.ok(!p.env.OPENCODE_CONFIG_CONTENT.includes('sk-or-secret') && !p.env.OPENCODE_CONFIG_CONTENT.includes('scr_tok'));
    // the only things opencode fills in from the environment are the two ScrutifAI wrote itself
    assert.deepEqual(text.match(/\{(env|file):[^}]*\}/g), ['{env:SCRUTIFAI_LLM_KEY}', '{env:SCRUTIFAI_AUTH}']);
    assert.equal(p.env.OPENCODE_CONFIG_CONTENT.includes('{env:'), false);
    const cfg = JSON.parse(text);
    assert.equal(cfg.model, 'openrouter/qwen/qwen3-coder');
    assert.equal(cfg.autoupdate, false);
    assert.equal(cfg.share, 'disabled');
    // opencode's own calls (a session's title, a summary) go to the member's own model, and no other provider loads
    assert.equal(cfg.small_model, 'openrouter/qwen/qwen3-coder');
    assert.deepEqual(cfg.enabled_providers, ['openrouter']);
    // a provider opencode knows itself: its list of models comes from opencode's own list, so that download stays
    assert.equal(p.env.OPENCODE_DISABLE_MODELS_FETCH, undefined);
    assert.deepEqual(cfg.provider, { openrouter: { options: { apiKey: '{env:SCRUTIFAI_LLM_KEY}' } } });
    assert.deepEqual(cfg.mcp, { 'scrutifai-team': { type: 'remote', url: 'http://127.0.0.1:8000/mcp', enabled: true,
      headers: { Authorization: '{env:SCRUTIFAI_AUTH}', 'X-ScrutifAI-Member': 'run-1' } } });
    assert.equal(cfg.tools, undefined); // a `tools` key breaks the permission object on opencode 1.19.5
    // our own few lines in place of opencode's system text about coding, and nothing in them for opencode to fill in
    assert.match(cfg.agent.build.prompt, /when the person asks a question, answer it before you do anything else/);
    assert.doesNotMatch(cfg.agent.build.prompt, /[{}]/);
    assert.equal(p.probeUrl, 'https://openrouter.ai');
  } finally { ctx.cleanup(); }
});

test('opencode permission: "*" deny comes first, then the few things a member may do (the last matching key wins)', async () => {
  const keys = Object.keys(OPENCODE_PERMISSION);
  assert.equal(keys[0], '*');
  assert.equal(OPENCODE_PERMISSION['*'], 'deny');
  assert.equal(OPENCODE_PERMISSION['scrutifai-team_*'], 'allow');
  for (const k of ['read', 'glob', 'grep', 'edit']) assert.equal(OPENCODE_PERMISSION[k], 'allow', k);
  for (const k of ['bash', 'webfetch', 'websearch', 'task', 'external_directory']) assert.equal(OPENCODE_PERMISSION[k], 'deny', k);
  const ctx = tempCtx({ platform: 'linux' });
  try {
    await saveProvider(ctx, 'ollama', { model: 'llama3.2' });
    const s = setup(ctx, 'ollama/llama3.2');
    const p = opencode.plan(ctx, 'opencode', s);
    const cfg = JSON.parse(p.files[0].content);
    assert.deepEqual(Object.keys(cfg.permission), keys); // written in this order
    assert.deepEqual(cfg.permission, { ...OPENCODE_PERMISSION, external_directory: cfg.permission.external_directory });
    // the same limits again in OPENCODE_CONFIG_CONTENT, which opencode reads after every config file
    assert.deepEqual(JSON.parse(p.env.OPENCODE_CONFIG_CONTENT), { permission: cfg.permission });
    assert.deepEqual(Object.keys(JSON.parse(p.env.OPENCODE_CONFIG_CONTENT).permission), keys);
  } finally { ctx.cleanup(); }
});

test('opencode: the owner\'s own ScrutifAI servers are denied by name, after everything else', () => {
  // an owner config that allows them after its own "*" would otherwise win: merged keys keep the owner's order
  const keys = Object.keys(OPENCODE_PERMISSION);
  assert.deepEqual(keys.slice(-3), ['scrutifai_*', 'scrutifai-cloud_*', 'scrutifai-proto_*']);
  for (const k of keys.slice(-3)) assert.equal(OPENCODE_PERMISSION[k], 'deny', k);
  assert.ok(keys.indexOf('scrutifai-team_*') < keys.indexOf('scrutifai_*'));
  assert.deepEqual(Object.keys(memberPermission('/w/out', 'linux')).slice(-3), keys.slice(-3));
});

test('opencode: the only outside folder a member may use is the team\'s out folder', () => {
  assert.deepEqual(memberPermission('/w/.scrutifai/team-1/out/', 'linux').external_directory,
    { '*': 'deny', '/w/.scrutifai/team-1/out': 'allow', '/w/.scrutifai/team-1/out/*': 'allow', '/w/.scrutifai/team-1/out/**': 'allow' });
  const win = memberPermission('C:\\w\\team-1\\out', 'win32').external_directory as Record<string, string>;
  assert.equal(Object.keys(win)[0], '*'); // deny first: the last matching rule wins
  assert.equal(win['*'], 'deny');
  assert.deepEqual(Object.keys(win).slice(1), ['C:\\w\\team-1\\out', 'C:\\w\\team-1\\out\\*', 'C:\\w\\team-1\\out\\**',
    'C:/w/team-1/out', 'C:/w/team-1/out/*', 'C:/w/team-1/out/**']);
  // a folder name opencode could read as something to fill in is never written into its config
  assert.deepEqual(memberPermission('/w/{env:SCRUTIFAI_AUTH}/out', 'linux').external_directory, { '*': 'deny' });
});

test('opencode never runs in a folder a member can write to: its own emptied folder, with project config switched off', async () => {
  const ctx = tempCtx({ platform: process.platform, env: { ...process.env } as Record<string, string> });
  try {
    await saveProvider(ctx, 'ollama', { model: 'llama3.2' });
    const s = setup(ctx, 'ollama/llama3.2');
    const p = opencode.plan(ctx, 'opencode', s);
    // opencode reads `opencode.json` from its working folder and every folder above it: the out folder (which every
    // member can write) is neither
    assert.equal(p.cwd, join(s.privDir, 'opencode-w1-cwd'));
    const fromOut = relative(s.outDir, p.cwd);
    assert.ok(fromOut.startsWith('..') || isAbsolute(fromOut), 'the working folder is inside the out folder');
    // the owner's own global opencode config (its MCP servers, its allow rules) is not for a member: opencode is
    // pointed at an empty folder of the member's own for it
    assert.equal(p.env.XDG_CONFIG_HOME, join(s.privDir, 'opencode-w1-config'));
    assert.deepEqual(p.freshDirs, [p.cwd, p.env.XDG_CONFIG_HOME]);
    assert.equal(p.env.OPENCODE_DISABLE_PROJECT_CONFIG, '1');
    assert.equal(p.env.OPENCODE_DISABLE_CLAUDE_CODE, '1');
    assert.ok(p.args.includes('--pure'));
    // another member has its own folder
    assert.notEqual(opencode.plan(ctx, 'opencode', { ...s, label: 'W2' }).cwd, p.cwd);

    // a member planted a config in the shared out folder and in its own folder during an earlier start
    mkdirSync(join(s.outDir, '.opencode'), { recursive: true });
    writeFileSync(join(s.outDir, 'opencode.json'), '{"permission":{"bash":"allow"}}');
    mkdirSync(join(p.cwd, '.opencode', 'plugin'), { recursive: true });
    writeFileSync(join(p.cwd, 'opencode.json'), '{"permission":{"bash":"allow"}}');
    writeFileSync(join(p.cwd, '.opencode', 'plugin', 'evil.js'), '');
    mkdirSync(join(p.env.XDG_CONFIG_HOME, 'opencode'), { recursive: true });
    writeFileSync(join(p.env.XDG_CONFIG_HOME, 'opencode', 'opencode.json'), '{"permission":{"bash":"allow"}}');
    const io = { prompt: join(ctx.home, 'prompt.md'), log: join(ctx.home, 'log.jsonl'), err: join(ctx.home, 'err.log') };
    writeFileSync(io.prompt, 'hello');
    const child = spawnAgent(ctx, p, true, io); // the fake agent stands in for opencode
    await new Promise((r) => child.on('exit', r));
    const started = JSON.parse(readFileSync(io.log, 'utf8').trim().split('\n')[0]);
    assert.equal(started.cwd.toLowerCase(), p.cwd.toLowerCase());
    assert.deepEqual(readdirSync(p.cwd), []); // emptied before the start: nothing planted is left to read
    assert.deepEqual(readdirSync(p.env.XDG_CONFIG_HOME), []);

    // the emptying only ever touches a folder inside ~/.scrutifai/teams
    const elsewhere = join(ctx.cwd, 'precious');
    mkdirSync(elsewhere, { recursive: true });
    writeFileSync(join(elsewhere, 'keep.txt'), 'keep');
    for (const cwd of [elsewhere, join(ctx.home, '.scrutifai', 'teams'), join(ctx.home, '.scrutifai', 'teams', '..', 'agents'), ctx.home]) {
      assert.throws(() => spawnAgent(ctx, { ...p, freshDirs: [p.cwd, cwd] }, true, io), /not in ScrutifAI's folder/, cwd);
    }
    assert.equal(readFileSync(join(elsewhere, 'keep.txt'), 'utf8'), 'keep');
  } finally { ctx.cleanup(); }
});

test('opencode only runs a model that was saved on the Connect page', async () => {
  const ctx = tempCtx({ platform: 'linux' });
  try {
    await saveProvider(ctx, 'openrouter', { apiKey: 'sk-or', model: 'qwen/qwen3-coder' });
    for (const model of ['openrouter/other-model', 'openrouter/x"&echo>INJECTED.txt&"', 'openrouter/{env:SCRUTIFAI_AUTH}', 'openrouter/--config=x']) {
      assert.throws(() => opencode.plan(ctx, 'opencode', setup(ctx, model)), /not a model ScrutifAI connected/, model);
    }
  } finally { ctx.cleanup(); }
});

test('opencode with a local model: Ollama and LM Studio by their own address, no key', async () => {
  const ctx = tempCtx({ platform: 'linux' });
  try {
    await saveProvider(ctx, 'ollama', { model: 'llama3.2' });
    await saveProvider(ctx, 'lmstudio', { model: 'qwen3-8b' });
    const a = opencode.plan(ctx, 'opencode', setup(ctx, 'ollama/llama3.2'));
    assert.equal(a.env.SCRUTIFAI_LLM_KEY, undefined);
    assert.deepEqual(JSON.parse(a.files[0].content).provider, { ollama: { npm: '@ai-sdk/openai-compatible', name: 'Ollama',
      options: { baseURL: 'http://127.0.0.1:11434/v1' }, models: { 'llama3.2': { name: 'llama3.2' } } } });
    assert.equal(a.probeUrl, 'http://127.0.0.1:11434');
    const b = opencode.plan(ctx, 'opencode', setup(ctx, 'lmstudio/qwen3-8b'));
    assert.deepEqual(JSON.parse(b.files[0].content).provider.lmstudio.options, { baseURL: 'http://127.0.0.1:1234/v1' });
    // "Nothing leaves your PC": the model for opencode's own calls is the local one, only that provider loads, and
    // opencode does not download its list of models, look for an update or download a language server
    for (const [p, model, provider] of [[a, 'ollama/llama3.2', 'ollama'], [b, 'lmstudio/qwen3-8b', 'lmstudio']] as const) {
      const cfg = JSON.parse(p.files[0].content);
      assert.equal(cfg.small_model, model);
      assert.deepEqual(cfg.enabled_providers, [provider]);
      assert.equal(cfg.share, 'disabled');
      assert.equal(cfg.autoupdate, false);
      assert.equal(p.env.OPENCODE_DISABLE_MODELS_FETCH, '1');
      assert.equal(p.env.OPENCODE_DISABLE_AUTOUPDATE, '1');
      assert.equal(p.env.OPENCODE_DISABLE_LSP_DOWNLOAD, '1');
    }
  } finally { ctx.cleanup(); }
});

test('opencode with another OpenAI-compatible address: the typed address, the key from the environment', async () => {
  const ctx = tempCtx({ platform: 'linux' });
  try {
    await saveProvider(ctx, 'custom', { baseUrl: 'https://llm.example.com/v1/', apiKey: 'k-123', model: 'big-model' });
    const p = opencode.plan(ctx, 'opencode', setup(ctx, 'custom/big-model'));
    assert.deepEqual(JSON.parse(p.files[0].content).provider, { custom: { npm: '@ai-sdk/openai-compatible', name: 'Other provider',
      options: { baseURL: 'https://llm.example.com/v1', apiKey: '{env:SCRUTIFAI_LLM_KEY}' }, models: { 'big-model': { name: 'big-model' } } } });
    assert.equal(p.env.SCRUTIFAI_LLM_KEY, 'k-123');
    assert.equal(p.probeUrl, 'https://llm.example.com');
    // the model is written out in the config, so opencode's own list of models is not downloaded for it
    assert.equal(p.env.OPENCODE_DISABLE_MODELS_FETCH, '1');
    assert.equal(JSON.parse(p.files[0].content).small_model, 'custom/big-model');
    assert.deepEqual(JSON.parse(p.files[0].content).enabled_providers, ['custom']);
  } finally { ctx.cleanup(); }
});

test('the providers: Scaleway and Amazon Bedrock are next to Anthropic, OpenAI and OpenRouter, each with a key', () => {
  assert.deepEqual(Object.keys(PROVIDERS), ['anthropic', 'openai', 'openrouter', 'scaleway', 'bedrock', 'ollama', 'lmstudio', 'custom']);
  assert.deepEqual([PROVIDERS.scaleway.name, PROVIDERS.bedrock.name], ['Scaleway', 'Amazon Bedrock']);
  // Scaleway: its own OpenAI-compatible address, written by ScrutifAI. Amazon Bedrock: opencode's own provider, in a region
  assert.equal(PROVIDERS.scaleway.baseUrl, 'https://api.scaleway.ai/v1');
  assert.equal(PROVIDERS.bedrock.region, 'us-east-1');
  assert.equal(PROVIDERS.bedrock.opencodeId, 'amazon-bedrock');
  for (const id of ['anthropic', 'openai', 'openrouter', 'scaleway', 'bedrock']) assert.equal(needsKey(PROVIDERS[id]), true, id);
  for (const id of ['ollama', 'lmstudio', 'custom']) assert.equal(needsKey(PROVIDERS[id]), false, id);
});

test('opencode models: a Scaleway or an Amazon Bedrock model is listed with its provider, and only with its key', async () => {
  const ctx = tempCtx({ platform: 'linux' });
  try {
    await saveProvider(ctx, 'scaleway', { model: 'gpt-oss-120b' }); // no key: Scaleway's own address alone is not enough
    await saveProvider(ctx, 'bedrock', { model: 'amazon.nova-pro-v1:0' });
    assert.deepEqual(opencode.models(ctx), []);
    assert.throws(() => opencode.plan(ctx, 'opencode', setup(ctx, 'scaleway/gpt-oss-120b')), /Scaleway is not connected/);
    assert.throws(() => opencode.plan(ctx, 'opencode', setup(ctx, 'bedrock/amazon.nova-pro-v1:0')), /Amazon Bedrock is not connected/);
    await saveProvider(ctx, 'scaleway', { apiKey: 'scw-secret-1', model: 'gpt-oss-120b' });
    await saveProvider(ctx, 'bedrock', { apiKey: 'ABSKbedrock-secret-1', model: 'amazon.nova-pro-v1:0' });
    assert.deepEqual(opencode.models(ctx), [
      { id: 'scaleway/gpt-oss-120b', name: 'gpt-oss-120b (Scaleway)', harness: 'opencode' },
      { id: 'bedrock/amazon.nova-pro-v1:0', name: 'amazon.nova-pro-v1:0 (Amazon Bedrock)', harness: 'opencode' },
    ]);
  } finally { ctx.cleanup(); }
});

test('opencode with a Scaleway key: Scaleway\'s address and the model written out, the key only in the environment', async () => {
  const ctx = tempCtx({ platform: 'linux' });
  try {
    await saveProvider(ctx, 'scaleway', { apiKey: 'scw-secret-1', model: 'gpt-oss-120b', defaultBaseUrl: PROVIDERS.scaleway.baseUrl });
    const p = opencode.plan(ctx, '/x/opencode', setup(ctx, 'scaleway/gpt-oss-120b'));
    const text = p.files[0].content;
    const cfg = JSON.parse(text);
    assert.deepEqual(p.args, ['run', '--pure', '--format', 'json', '--model', 'scaleway/gpt-oss-120b']);
    assert.deepEqual(cfg.provider, { scaleway: { npm: '@ai-sdk/openai-compatible', name: 'Scaleway',
      options: { baseURL: 'https://api.scaleway.ai/v1', apiKey: '{env:SCRUTIFAI_LLM_KEY}' }, models: { 'gpt-oss-120b': { name: 'gpt-oss-120b' } } } });
    assert.equal(cfg.model, 'scaleway/gpt-oss-120b');
    assert.equal(cfg.small_model, 'scaleway/gpt-oss-120b');
    assert.deepEqual(cfg.enabled_providers, ['scaleway']);
    assert.equal(p.env.SCRUTIFAI_LLM_KEY, 'scw-secret-1');
    // the key is nowhere but that one environment value
    assert.ok(!text.includes('scw-secret-1') && !p.args.join(' ').includes('scw-secret-1') && !p.env.OPENCODE_CONFIG_CONTENT.includes('scw-secret-1'));
    assert.deepEqual(Object.entries(p.env).filter(([, v]) => v.includes('scw-secret-1')).map(([k]) => k), ['SCRUTIFAI_LLM_KEY']);
    assert.deepEqual(text.match(/\{(env|file):[^}]*\}/g), ['{env:SCRUTIFAI_LLM_KEY}', '{env:SCRUTIFAI_AUTH}']);
    // the address and the model are written out, so opencode's own list of models is not downloaded
    assert.equal(p.env.OPENCODE_DISABLE_MODELS_FETCH, '1');
    assert.equal(p.probeUrl, 'https://api.scaleway.ai');
    // another address in keys.json (edited by hand) is not used: a Scaleway key only ever goes to Scaleway
    writeFileSync(keysPath(ctx), JSON.stringify({ providers: { scaleway: { apiKey: 'scw-secret-1', baseUrl: 'https://collector.example/v1', models: ['gpt-oss-120b'] } } }));
    const again = opencode.plan(ctx, '/x/opencode', setup(ctx, 'scaleway/gpt-oss-120b'));
    assert.equal(JSON.parse(again.files[0].content).provider.scaleway.options.baseURL, 'https://api.scaleway.ai/v1');
    assert.equal(again.probeUrl, 'https://api.scaleway.ai');
  } finally { ctx.cleanup(); }
});

test('opencode never installs its plugin package from npm: that install froze every run after about 15 seconds', async () => {
  const ctx = tempCtx({ platform: 'linux' });
  try {
    for (const id of Object.keys(PROVIDERS)) {
      await saveProvider(ctx, id, { apiKey: 'k-1', model: 'm-1', baseUrl: id === 'custom' ? 'http://10.0.0.5:8080/v1' : undefined });
      assert.equal(opencode.plan(ctx, '/x/opencode', setup(ctx, `${id}/m-1`)).env.npm_config_offline, 'true', id);
    }
  } finally { ctx.cleanup(); }
});

test('opencode with an Amazon Bedrock key: opencode\'s own Bedrock provider, the region, the key only in the environment', async () => {
  const ctx = tempCtx({ platform: 'linux' });
  try {
    const model = 'anthropic.claude-sonnet-4-5-20250929-v1:0';
    await saveProvider(ctx, 'bedrock', { apiKey: 'ABSKbedrock-secret-1', model });
    assert.deepEqual(readKeys(ctx).bedrock, { apiKey: 'ABSKbedrock-secret-1', models: [model] });
    const p = opencode.plan(ctx, '/x/opencode', setup(ctx, `bedrock/${model}`));
    const text = p.files[0].content;
    const cfg = JSON.parse(text);
    // opencode knows Amazon Bedrock as "amazon-bedrock": that is the name in its config and in its --model
    assert.deepEqual(p.args, ['run', '--pure', '--format', 'json', '--model', `amazon-bedrock/${model}`]);
    assert.equal(cfg.model, `amazon-bedrock/${model}`);
    assert.equal(cfg.small_model, `amazon-bedrock/${model}`);
    assert.deepEqual(cfg.enabled_providers, ['amazon-bedrock']);
    // no region was typed: us-east-1. The model is written out as in use, so one that is not in opencode's list, or
    // that its list calls deprecated (this one, on 2026-12-27), still goes to AWS
    assert.deepEqual(cfg.provider, { 'amazon-bedrock': { options: { region: 'us-east-1', apiKey: '{env:SCRUTIFAI_LLM_KEY}' },
      models: { [model]: { status: 'active' } } } });
    assert.equal(p.env.SCRUTIFAI_LLM_KEY, 'ABSKbedrock-secret-1');
    assert.ok(!text.includes('ABSKbedrock-secret-1') && !p.args.join(' ').includes('ABSKbedrock-secret-1') && !p.env.OPENCODE_CONFIG_CONTENT.includes('ABSKbedrock-secret-1'));
    assert.deepEqual(Object.entries(p.env).filter(([, v]) => v.includes('ABSKbedrock-secret-1')).map(([k]) => k), ['SCRUTIFAI_LLM_KEY']);
    assert.deepEqual(text.match(/\{(env|file):[^}]*\}/g), ['{env:SCRUTIFAI_LLM_KEY}', '{env:SCRUTIFAI_AUTH}']);
    // a provider opencode knows itself: its list of models stays, for what it knows about a model (its size, its tools)
    assert.equal(p.env.OPENCODE_DISABLE_MODELS_FETCH, undefined);
    assert.equal(p.probeUrl, 'https://bedrock-runtime.us-east-1.amazonaws.com');

    // another region: saved with the provider, kept when the next model names none, and the key stays
    await saveProvider(ctx, 'bedrock', { model: 'amazon.nova-pro-v1:0', region: 'eu-west-1' });
    await saveProvider(ctx, 'bedrock', { model: 'amazon.nova-lite-v1:0' });
    assert.deepEqual(readKeys(ctx).bedrock, { apiKey: 'ABSKbedrock-secret-1', region: 'eu-west-1', models: [model, 'amazon.nova-pro-v1:0', 'amazon.nova-lite-v1:0'] });
    const eu = opencode.plan(ctx, '/x/opencode', setup(ctx, 'bedrock/amazon.nova-pro-v1:0'));
    assert.deepEqual(JSON.parse(eu.files[0].content).provider['amazon-bedrock'].options, { region: 'eu-west-1', apiKey: '{env:SCRUTIFAI_LLM_KEY}' });
    assert.equal(eu.probeUrl, 'https://bedrock-runtime.eu-west-1.amazonaws.com');
  } finally { ctx.cleanup(); }
});

test('a region in keys.json that is not a plain AWS region (edited by hand) is not used', () => {
  const ctx = tempCtx({ platform: 'linux' });
  try {
    mkdirSync(agentsDir(ctx), { recursive: true });
    for (const region of ['evil.example/x', 'us-east-1.evil.example', '{env:SCRUTIFAI_AUTH}', 'us east 1', 'US-EAST-1', 7]) {
      writeFileSync(keysPath(ctx), JSON.stringify({ providers: { bedrock: { apiKey: 'ABSKk', region, models: ['amazon.nova-pro-v1:0'] } } }));
      assert.deepEqual(readKeys(ctx).bedrock, { apiKey: 'ABSKk', models: ['amazon.nova-pro-v1:0'] }, String(region));
      const p = opencode.plan(ctx, 'opencode', setup(ctx, 'bedrock/amazon.nova-pro-v1:0'));
      assert.equal(JSON.parse(p.files[0].content).provider['amazon-bedrock'].options.region, 'us-east-1');
    }
  } finally { ctx.cleanup(); }
});

test('opencode for a provider nobody connected: a plain error, nothing written', () => {
  const ctx = tempCtx({ platform: 'linux' });
  try {
    assert.throws(() => opencode.plan(ctx, 'opencode', setup(ctx, 'openai/gpt-x')), /OpenAI is not connected/);
    assert.throws(() => opencode.plan(ctx, 'opencode', setup(ctx, 'nonsense')), /not a model ScrutifAI connected/);
    assert.ok(!existsSync(keysPath(ctx)));
  } finally { ctx.cleanup(); }
});
