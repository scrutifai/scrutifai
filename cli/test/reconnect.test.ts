// Recovery from internet drops (src/reconnect.ts and the launcher's use of it). The fake agent simulates the drop
// (SCRUTIFAI_FAKE_AGENT_DROP) and the network probe is a fake, so no test needs the internet.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runTeam, stopTeam } from '../src/launcher.ts';
import { saveConfig } from '../src/config.ts';
import {
  backoffMs, classifyExit, CrashCounter, DEFAULT_POLICY, lastError, probeUrlOf, RESTART_NOTE, RESUME_PROMPT, resumeArgs, sessionIdOf, WAKE_NOTE, WAKE_PROMPT,
} from '../src/reconnect.ts';
import { startMockApi, MOCK_TOKEN, type MockApi } from './mock-api.ts';
import { tempCtx, type TestCtx } from './helpers.ts';

function files(log: unknown[] | string, err = ''): { log: string; err: string; done: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'scrutifai-reconnect-'));
  const l = join(dir, 'a.jsonl');
  const e = join(dir, 'a.err.log');
  writeFileSync(l, typeof log === 'string' ? log : log.map((x) => JSON.stringify(x)).join('\n') + '\n');
  writeFileSync(e, err);
  return { log: l, err: e, done: () => rmSync(dir, { recursive: true, force: true }) };
}

// What Claude Code 2.1 writes when the network's certificates are not trusted (guest Wi-Fi, 2026-12-25, tool 0.3.0):
// the words "trusted authority" are in it, and they are not a sign-in failure.
const CERT_TEXT = 'API Error: Unable to connect to API: SSL certificate verification failed (UNABLE_TO_VERIFY_LEAF_SIGNATURE). ' +
  'The certificates the server sent don\'t lead to a trusted authority. If the server leaves out an intermediate certificate, ' +
  'which browsers fetch by themselves, whoever runs it must have it send its full chain. If it is a TLS-inspecting corporate ' +
  'proxy or a gateway signed by a private CA, set NODE_EXTRA_CA_CERTS to that CA bundle, or add it to the system certificate ' +
  'store · see https://code.claude.com/docs/en/network-config';
const certLine = { type: 'result', subtype: 'success', is_error: true, terminal_reason: 'api_error', api_error: 'tls_untrusted_ca',
  result: CERT_TEXT };
const claudeDrop = [
  { type: 'system', subtype: 'init', session_id: 'abc-123' },
  { type: 'assistant', session_id: 'abc-123' },
  { ...certLine, session_id: 'abc-123' },
];
const apiError = (code: string | undefined, result: string) =>
  [{ type: 'result', subtype: 'success', is_error: true, terminal_reason: 'api_error', ...(code ? { api_error: code } : {}), result }];

test('which exits count as an internet drop', () => {
  const cases: [string, unknown[] | string, string, number, boolean, boolean][] = [
    // name, log, err log, exit code, drop, netError
    ['Claude Code api_error tls_untrusted_ca (the 2026-12-20 drop)', claudeDrop, '', 1, true, true],
    ['Claude Code ECONNRESET', [{ type: 'result', is_error: true, result: 'API Error: read ECONNRESET' }], '', 1, true, true],
    ['Claude Code overloaded 529', [{ type: 'result', is_error: true, result: 'API Error: 529 overloaded_error' }], '', 1, true, true],
    ['Claude Code bad API key', [{ type: 'result', is_error: true, terminal_reason: 'api_error', api_error: 'authentication_failed', result: 'Invalid API key' }], '', 1, false, false],
    ['Claude Code rate limit', [{ type: 'result', is_error: true, result: 'API Error: rate_limit_error' }], '', 1, false, false],
    ['Claude Code usage limit', [{ type: 'result', is_error: true, result: 'Claude AI usage limit reached' }], '', 1, false, false],
    ['a finished run', [{ type: 'result', is_error: false, result: 'Done.' }], '', 0, false, false],
    ['died with no result line', [{ type: 'assistant' }], '', 1, true, false],
    ['died with no result, DNS in the error log', [{ type: 'assistant' }], 'Error: getaddrinfo ENOTFOUND api.anthropic.com\n', 1, true, true],
    ['died with no result, login error', [], 'Error: not logged in. Run claude login\n', 1, false, false],
    ['ended with code 0 and no result', [{ type: 'assistant' }], '', 0, false, false],
    ['Codex stream disconnected', [{ type: 'thread.started', thread_id: 't-1' }, { type: 'turn.failed', error: { message: 'stream disconnected before completion: error sending request' } }], '', 1, true, true],
    ['Gemini fetch failed', [{ type: 'init', session_id: 'g-1' }, { type: 'result', status: 'error', error: { type: 'Error', message: 'fetch failed' } }], '', 1, true, true],
    ['a log that is not JSON at all', 'garbage\nmore garbage\n', '', 1, true, false],
    // the certificate message (2026-12-25): "trusted authority" is not a sign-in failure
    ['the exact result line of the 2026-12-25 drop', [certLine], '', 1, true, true],
    ['an older short certificate text', apiError('tls_untrusted_ca', 'Unable to connect to API: SSL certificate verification failed'), '', 1, true, true],
    ['an unknown code with "certificate authority" in the text', apiError('some_new_code', 'API Error: the certificate authority of the server is not known'), '', 1, true, true],
    ['no code, "trusted authority" in the text', apiError(undefined, CERT_TEXT), '', 1, true, true],
    ['died with no result, the certificate message in the error log', [{ type: 'assistant' }], CERT_TEXT + '\n', 1, true, true],
    ['a finished turn and exit 1, the certificate message in the error log', [{ type: 'result', is_error: false, result: 'Done.' }], CERT_TEXT + '\n', 1, true, true],
    // a known code decides before the words of the message do
    ['tls_untrusted_ca with sign-in words in the message', apiError('tls_untrusted_ca', 'Unable to connect. If this goes on, log in again'), '', 1, true, true],
    ['connection_failed', apiError('connection_failed', 'API Error'), '', 1, true, true],
    ['no_response', apiError('no_response', 'API Error: nothing arrived'), '', 1, true, true],
    ['stream_idle_timeout', apiError('stream_idle_timeout', 'API Error'), '', 1, true, true],
    ['computer_slept', apiError('computer_slept', 'API Error: the request was cut off'), '', 1, true, true],
    ['stored_login_refused', apiError('stored_login_refused', 'Unable to connect to API'), '', 1, false, false],
    ['usage_limit_reached', apiError('usage_limit_reached', 'Unable to connect to API'), '', 1, false, false],
    ['authentication_failed with connection words in the message', apiError('authentication_failed', 'Unable to connect to API: SSL certificate verification failed'), '', 1, false, false],
    // sign-in, permission, billing, quota and rate-limit errors still end the agent
    ['Invalid API key, with the code', apiError('authentication_failed', 'Invalid API key. Please run /login'), '', 1, false, false],
    ['Invalid API key, no code', apiError(undefined, 'Invalid API key. Please run /login'), '', 1, false, false],
    ['authentication_failed alone', apiError('authentication_failed', ''), '', 1, false, false],
    ['Unauthorized', apiError(undefined, 'API Error: 401 Unauthorized'), '', 1, false, false],
    ['not authorized', apiError(undefined, 'You are not authorized to use this model'), '', 1, false, false],
    ['an unknown code, an authentication error in the text', apiError('some_new_code', 'API Error: authentication error'), '', 1, false, false],
    ['permission', apiError(undefined, 'API Error: permission_error: your account has no permission for this'), '', 1, false, false],
    ['billing', apiError(undefined, 'API Error: billing_error: update your payment details'), '', 1, false, false],
    ['quota', apiError(undefined, 'API Error: you exceeded your current quota'), '', 1, false, false],
    ['rate limit as a code', apiError('rate_limit', 'Too many requests'), '', 1, false, false],
    ['died with no result, Unauthorized in the error log', [], 'Error: 401 Unauthorized\n', 1, false, false],
    ['died with no result, not authorized in the error log', [], 'Error: you are not authorized. Run claude login\n', 1, false, false],
  ];
  for (const [name, log, err, code, drop, net] of cases) {
    const f = files(log, err);
    try {
      const v = classifyExit(code, f.log, f.err);
      assert.equal(v.drop, drop, `${name}: drop (${v.reason})`);
      assert.equal(v.netError, net, `${name}: netError (${v.reason})`);
    } finally { f.done(); }
  }
  const missing = classifyExit(1, join(tmpdir(), 'no-such-log.jsonl'), join(tmpdir(), 'no-such.err.log'));
  assert.equal(missing.drop, true); // no log at all: it died before writing anything
});

test('the error an agent ended with is read from its last result line, then from its error log', () => {
  const cases: [string, unknown[] | string, string, string][] = [
    // name, log, err log, the error
    ['Claude Code: the result text', apiError('authentication_failed', 'Invalid API key. Please run /login'), '', 'Invalid API key. Please run /login'],
    ['the result line wins over the error log', apiError(undefined, 'API Error: 401 Unauthorized'), 'a warning\n', 'API Error: 401 Unauthorized'],
    ['Codex: the message of turn.failed', [{ type: 'turn.failed', error: { message: 'stream disconnected before completion' } }], '', 'stream disconnected before completion'],
    ['Gemini: the message of its error', [{ type: 'result', status: 'error', error: { type: 'Error', message: 'fetch failed' } }], '', 'fetch failed'],
    // What opencode 1.19.5 wrote on Linux for a model name the provider does not have (2026-12-29): its words are in error.data
    ['opencode: the message in the error\'s data', [{ type: 'error', sessionID: 'ses_1', error: { name: 'APIError', data: { message: 'The model `x` does not exist.', statusCode: 404, isRetryable: false } } }], '', 'The model `x` does not exist.'],
    ['opencode: an error with no words: its name', [{ type: 'error', sessionID: 'ses_1', error: { name: 'ProviderModelNotFoundError', data: { modelID: 'x' } } }], '', 'ProviderModelNotFoundError'],
    ['an error line with no words: its code', [{ type: 'result', is_error: true, terminal_reason: 'api_error', api_error: 'no_response' }], '', 'api_error no_response'],
    ['no result line: the last line of the error log', [{ type: 'assistant' }], 'first line\nError: not logged in. Run claude login\n\n', 'Error: not logged in. Run claude login'],
    ['a finished turn says nothing: the error log', [{ type: 'result', is_error: false, result: 'Done.' }], 'Segmentation fault\n', 'Segmentation fault'],
    ['nothing anywhere', [{ type: 'assistant' }], '', ''],
    ['a long message is cut', apiError(undefined, 'x'.repeat(900)), '', 'x'.repeat(300)],
  ];
  for (const [name, log, err, want] of cases) {
    const f = files(log, err);
    try { assert.equal(lastError(f.log, f.err), want, name); } finally { f.done(); }
  }
  assert.equal(lastError(join(tmpdir(), 'no-such-log.jsonl'), join(tmpdir(), 'no-such.err.log')), '');
});

test('the session id comes from each tool\'s own log line', () => {
  for (const [log, id] of [
    [claudeDrop, 'abc-123'],
    [[{ type: 'thread.started', thread_id: '0199a213-81c0-7800-8aa1-bbab2a035a53' }, { type: 'turn.failed', error: {} }], '0199a213-81c0-7800-8aa1-bbab2a035a53'],
    [[{ type: 'init', session_id: 'a1b2c3d4-e5f6-7890-abcd-ef1234567890', model: 'gemini' }], 'a1b2c3d4-e5f6-7890-abcd-ef1234567890'],
    [[{ type: 'assistant' }], null],
  ] as [unknown[], string | null][]) {
    const f = files(log);
    try { assert.equal(sessionIdOf(f.log), id); } finally { f.done(); }
  }
});

test('resume args per harness', () => {
  assert.deepEqual(resumeArgs('claude', ['-p', '--model', 'm'], 's1'), ['-p', '--model', 'm', '--resume', 's1']);
  assert.deepEqual(resumeArgs('gemini', ['--approval-mode', 'yolo', '-p', 'Follow the instructions above.'], 's1'),
    ['--approval-mode', 'yolo', '-p', 'Follow the instructions above.', '--resume', 's1']);
  // codex: the exec options stay in front of the subcommand, the prompt comes on stdin
  assert.deepEqual(resumeArgs('codex', ['exec', '--json', '-m', 'gpt', '-'], 's1'), ['exec', '--json', '-m', 'gpt', 'resume', 's1', '-']);
  assert.equal(resumeArgs('other', ['x'], 's1'), null);
  assert.equal(probeUrlOf('claude', {}), 'https://api.anthropic.com');
  assert.equal(probeUrlOf('claude', { ANTHROPIC_BASE_URL: 'https://proxy.test' }), 'https://proxy.test');
});

test('backoff: 5 s doubling to 60 s; the give-up limits', () => {
  assert.deepEqual([0, 1, 2, 3, 4, 5, 9].map((n) => backoffMs(n)), [5000, 10000, 20000, 40000, 60000, 60000, 60000]);
  assert.equal(DEFAULT_POLICY.offlineGiveUpMs, 2 * 60 * 60 * 1000);
  assert.equal(DEFAULT_POLICY.crashLimit, 5);
  assert.equal(DEFAULT_POLICY.crashWindowMs, 10 * 60 * 1000);
  const c = new CrashCounter(5, 600_000);
  assert.deepEqual([0, 1000, 2000, 3000].map((t) => c.add(t)), [false, false, false, false]);
  assert.equal(c.add(4000), true);
  const d = new CrashCounter(3, 1000);
  assert.deepEqual([0, 500, 1600, 1700, 1800].map((t) => d.add(t)), [false, false, false, false, true]); // old ones leave the window
});

// ---- the launcher ----

async function waitFor<T>(fn: () => T | undefined | false, ms = 10000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 15));
  }
}

async function setup(env: Record<string, string>): Promise<{ api: MockApi; ctx: TestCtx }> {
  const api = await startMockApi();
  const ctx = tempCtx({ env: { SCRUTIFAI_API: api.url, SCRUTIFAI_WEB: 'http://web.test', SCRUTIFAI_FAKE_HARNESS: '1',
    SCRUTIFAI_FAKE_AGENT_MS: '60000', ...env } });
  saveConfig(ctx, { api: api.url, web: 'http://web.test', token: MOCK_TOKEN });
  return { api, ctx };
}
const states = (api: MockApi, label: string) =>
  api.requests.filter((r) => r.path.endsWith('/agents') && r.body.label === label && !r.body.activity).map((r) => r.body.state as string);
const lines = (dir: string, key: string) => {
  const p = join(dir, `${key}.jsonl`);
  return existsSync(p) ? readFileSync(p, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
};
const fast = { firstMs: 10, maxMs: 40, stableMs: 60_000 };

test('an api_error drop: reconnecting, the probe waits for the network, then the agent resumes its session', async () => {
  const { api, ctx } = await setup({ SCRUTIFAI_FAKE_AGENT_DROP: 'api_error' });
  const probes: string[] = [];
  let online = false;
  try {
    const done = runTeam(ctx, { task: 'Find UK grants', pollMs: 20, reconnect: fast,
      probe: async (url) => { probes.push(url); return online; } });
    await waitFor(() => states(api, 'Lead').includes('reconnecting'));
    const team = [...api.state.teams.values()][0];
    const rec = api.requests.find((r) => r.body?.state === 'reconnecting')!;
    assert.match(rec.body.detail, /tls_untrusted_ca/);
    assert.match(rec.body.detail, /trusted authority/); // the fake agent writes Claude Code's whole message
    assert.equal(team.members[0].agent?.state, 'reconnecting');
    await waitFor(() => probes.length >= 3); // offline: it keeps probing, and does not start the agent
    assert.ok(probes.every((u) => u === 'https://api.anthropic.com'));
    const logDir = join(ctx.cwd, '.scrutifai', `team-${team.id}`);
    assert.equal(lines(logDir, 'lead').filter((l) => l.fake).length, 1);
    online = true;
    await waitFor(() => lines(logDir, 'lead').filter((l) => l.fake).length === 2);
    const again = lines(logDir, 'lead').filter((l) => l.fake)[1];
    assert.deepEqual(again.args.slice(-2), ['--resume', 'fake-session-1']);
    assert.ok(again.args.includes('claude-opus-5-5')); // the same command, plus the resume option
    assert.equal(again.prompt, RESUME_PROMPT);
    await waitFor(() => states(api, 'Lead').length === 3);
    assert.deepEqual(states(api, 'Lead'), ['started', 'reconnecting', 'started']);
    assert.ok(ctx.lines.some((l) => /Lead's agent resumed \(session fake-session-1\)/.test(l)));
    const pids = JSON.parse(readFileSync(join(ctx.home, '.scrutifai', 'teams', team.id, 'pids.json'), 'utf8'));
    assert.equal(pids.filter((p: any) => p.label === 'Lead').length, 1); // the new process is the one stop ends
    team.stopped_at = new Date().toISOString();
    assert.equal(await done, 0);
  } finally { ctx.cleanup(); await api.close(); }
});

test('codex and gemini resume with their own options', async () => {
  for (const [harness, want] of [['codex', ['resume', 'fake-session-1', '-']], ['gemini', ['--resume', 'fake-session-1']]] as const) {
    const { api, ctx } = await setup({ SCRUTIFAI_FAKE_HARNESS: harness, SCRUTIFAI_FAKE_AGENT_DROP: 'api_error' });
    try {
      const done = runTeam(ctx, { task: 'T', pollMs: 20, reconnect: fast, probe: async () => true });
      const team = await waitFor(() => [...api.state.teams.values()][0]);
      const logDir = join(ctx.cwd, '.scrutifai', `team-${team.id}`);
      const again = await waitFor(() => lines(logDir, 'lead').filter((l) => l.fake)[1]);
      assert.deepEqual(again.args.slice(-want.length), want, harness);
      team.stopped_at = new Date().toISOString();
      assert.equal(await done, 0);
    } finally { ctx.cleanup(); await api.close(); }
  }
});

test('no session to resume: restarted with its prompt and a note; a crash loop with the network working gives up', async () => {
  const { api, ctx } = await setup({ SCRUTIFAI_FAKE_AGENT_DROP: 'nolog', SCRUTIFAI_FAKE_AGENT_DROP_ALWAYS: '1' });
  try {
    const done = runTeam(ctx, { task: 'Find UK grants', pollMs: 20, reconnect: { ...fast, crashLimit: 3, crashWindowMs: 60_000 },
      probe: async () => true });
    await waitFor(() => states(api, 'Lead').includes('failed'));
    const team = [...api.state.teams.values()][0];
    const logDir = join(ctx.cwd, '.scrutifai', `team-${team.id}`);
    const runs = lines(logDir, 'lead').filter((l) => l.fake);
    assert.equal(runs.length, 3); // the first start and two relaunches; the third crash reaches the limit
    assert.ok(!runs[1].args.includes('--resume'));
    assert.match(runs[1].prompt, /You are Lead/);
    assert.ok(runs[1].prompt.endsWith(RESTART_NOTE));
    assert.deepEqual(states(api, 'Lead'), ['started', 'reconnecting', 'started', 'reconnecting', 'started', 'reconnecting', 'failed']);
    const failed = api.requests.filter((r) => r.body?.state === 'failed').pop()!;
    assert.match(failed.body.detail, /could not reconnect: it stopped 3 times in 1 minutes with the network working/);
    team.stopped_at = new Date().toISOString();
    assert.equal(await done, 0);
  } finally { ctx.cleanup(); await api.close(); }
});

test('offline past the limit: reported failed; a team stopped meanwhile: nothing is started', async () => {
  const { api, ctx } = await setup({ SCRUTIFAI_FAKE_AGENT_DROP: 'api_error' });
  try {
    const done = runTeam(ctx, { task: 'T', pollMs: 20, reconnect: { ...fast, offlineGiveUpMs: 300 }, probe: async () => false });
    await waitFor(() => states(api, 'Lead').includes('failed'));
    assert.deepEqual(states(api, 'Lead'), ['started', 'reconnecting', 'failed']);
    assert.match(api.requests.filter((r) => r.body?.state === 'failed').pop()!.body.detail, /no working connection for 0 minutes/);
    const team = [...api.state.teams.values()][0];
    team.stopped_at = new Date().toISOString();
    assert.equal(await done, 0);
  } finally { ctx.cleanup(); await api.close(); }

  const second = await setup({ SCRUTIFAI_FAKE_AGENT_DROP: 'api_error' });
  try {
    let online = false;
    const done = runTeam(second.ctx, { task: 'T', pollMs: 20, reconnect: fast, probe: async () => online });
    await waitFor(() => states(second.api, 'Lead').includes('reconnecting'));
    const team = [...second.api.state.teams.values()][0];
    // the Lead's computer ended while the agent was offline (a queued worker keeps the team itself going)
    team.members.push({ label: 'W1', role: 'worker', run_id: 'run-w1', status: 'queued', model: null, task: null, agent: { state: 'none', detail: null } });
    team.members[0].status = 'done';
    online = true;
    await waitFor(() => second.ctx.lines.some((l) => /not started again: its computer is done/.test(l)));
    assert.equal(lines(join(second.ctx.cwd, '.scrutifai', `team-${team.id}`), 'lead').filter((l) => l.fake).length, 1);
    team.stopped_at = new Date().toISOString();
    assert.equal(await done, 0);
  } finally { second.ctx.cleanup(); await second.api.close(); }
});

test('a non-network error still ends the agent as before', async () => {
  const { api, ctx } = await setup({ SCRUTIFAI_FAKE_AGENT_DROP: 'auth' });
  try {
    const done = runTeam(ctx, { task: 'T', pollMs: 20, reconnect: fast, probe: async () => true });
    await waitFor(() => states(api, 'Lead').includes('failed'));
    assert.deepEqual(states(api, 'Lead'), ['started', 'failed']);
    // the error itself is said, on the team page and in the window: it is in the agent's log, and its error log is empty
    assert.equal(api.requests.filter((r) => r.body?.state === 'failed').pop()!.body.detail,
      'the agent stopped (exit code 1): Invalid API key. Please run /login');
    const team = [...api.state.teams.values()][0];
    const said = ctx.lines.findIndex((l) => l === 'Lead\'s agent stopped (exit code 1): Invalid API key. Please run /login');
    assert.ok(said >= 0, ctx.lines.join('\n'));
    assert.equal(ctx.lines[said + 1], `Its log: ${join(ctx.cwd, '.scrutifai', `team-${team.id}`, 'lead.jsonl')}`);
    assert.ok(!ctx.lines.some((l) => /lead\.err\.log/.test(l)));
    team.stopped_at = new Date().toISOString();
    assert.equal(await done, 0);
  } finally { ctx.cleanup(); await api.close(); }
});

test('the launcher survives the API dropping and a Wi-Fi sign-in page, and says so once', async () => {
  const { api, ctx } = await setup({});
  try {
    const done = runTeam(ctx, { task: 'T', pollMs: 20, reconnect: fast, probe: async () => true });
    await waitFor(() => states(api, 'Lead').includes('started'));
    const gets = () => api.requests.filter((r) => r.method === 'GET').length;
    api.state.down = true;
    await new Promise((r) => setTimeout(r, 300));
    api.state.down = false;
    api.state.portal = true;
    await new Promise((r) => setTimeout(r, 200));
    api.state.portal = false;
    const n = gets();
    await waitFor(() => gets() > n + 3);
    assert.equal(ctx.lines.filter((l) => l.startsWith('(could not read the team')).length, 1);
    assert.equal(ctx.lines.filter((l) => l.startsWith('(the team answers again')).length, 1);
    const team = [...api.state.teams.values()][0];
    assert.equal(team.members[0].agent?.state, 'started'); // the agent was never touched
    team.stopped_at = new Date().toISOString();
    assert.equal(await done, 0);
  } finally { ctx.cleanup(); await api.close(); }
});

// Fix round 7, X1. `stop` in another window leaves a file that says a stop was asked for. An agent that had dropped
// just before is waiting for the network then: it must not be started again when the network is back.
test('an agent that dropped is not started again once a stop was asked for from another window', async () => {
  const { api, ctx } = await setup({ SCRUTIFAI_FAKE_AGENT_DROP: 'api_error' });
  let online = false;
  try {
    // a slow main loop: the wait for the network ends long before the loop looks at the team again
    const done = runTeam(ctx, { task: 'T', pollMs: 1500, reconnect: fast, probe: async () => online });
    await waitFor(() => states(api, 'Lead').includes('reconnecting'));
    const team = [...api.state.teams.values()][0];
    api.state.down = true; // the stop's own call to the server fails: only the file tells the launcher
    await assert.rejects(stopTeam(ctx, team.id));
    api.state.down = false;
    online = true;
    assert.equal(await done, 0);
    const logDir = join(ctx.cwd, '.scrutifai', `team-${team.id}`);
    assert.equal(lines(logDir, 'lead').filter((l) => l.fake).length, 1, 'the agent was started again');
    assert.deepEqual(states(api, 'Lead'), ['started', 'reconnecting']);
  } finally { ctx.cleanup(); await api.close(); }
});

// ---- an agent that ended by itself, and a message for it ----
// 2026-12-30, three real teams: a worker that waits for messages ends its session after one or two empty waits,
// whatever its prompt says. The messages that came later were never read.

const starts = (dir: string, key: string) => lines(dir, key).filter((l) => l.fake);
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('an agent that ended by itself is started again with its history when a message comes for it', async () => {
  const { api, ctx } = await setup({ SCRUTIFAI_FAKE_AGENT_DROP: 'ended' });
  try {
    const done = runTeam(ctx, { task: 'T', pollMs: 20, reconnect: fast, probe: async () => true });
    await waitFor(() => ctx.lines.some((l) => l.startsWith("Lead's agent ended")));
    const team = [...api.state.teams.values()][0];
    const logDir = join(ctx.cwd, '.scrutifai', `team-${team.id}`);
    team.members[0].unread_since = null;
    await pause(150);
    assert.equal(starts(logDir, 'lead').length, 1, 'nothing to read: it stays ended');
    team.members[0].unread_since = '2026-12-30T10:00:00+00:00';
    const again = await waitFor(() => starts(logDir, 'lead')[1]);
    team.members[0].unread_since = null; // it read them
    assert.deepEqual(again.args.slice(-2), ['--resume', 'fake-session-1']);
    assert.equal(again.prompt, WAKE_PROMPT);
    await waitFor(() => states(api, 'Lead').length === 2);
    assert.deepEqual(states(api, 'Lead'), ['started', 'started']);
    const pids = JSON.parse(readFileSync(join(ctx.home, '.scrutifai', 'teams', team.id, 'pids.json'), 'utf8'));
    assert.equal(pids.filter((p: any) => p.label === 'Lead').length, 1); // the new process is the one stop ends
    team.members[0].unread_since = '2026-12-30T10:05:00+00:00';
    await pause(150);
    assert.equal(starts(logDir, 'lead').length, 2, 'it runs: its own waiting call brings the message');
    team.stopped_at = new Date().toISOString();
    assert.equal(await done, 0);
  } finally { ctx.cleanup(); await api.close(); }
});

test('each new message starts an ended agent again, however often: it reads them, so this is no crash loop', async () => {
  const { api, ctx } = await setup({ SCRUTIFAI_FAKE_AGENT_DROP: 'ended', SCRUTIFAI_FAKE_AGENT_DROP_ALWAYS: '1' });
  try {
    const done = runTeam(ctx, { task: 'T', pollMs: 20, reconnect: { ...fast, crashLimit: 2 }, probe: async () => true });
    const team = await waitFor(() => [...api.state.teams.values()][0]);
    const logDir = join(ctx.cwd, '.scrutifai', `team-${team.id}`);
    for (let n = 1; n <= 5; n++) {
      await waitFor(() => ctx.lines.filter((l) => l.startsWith("Lead's agent ended")).length === n);
      team.members[0].unread_since = `2026-12-30T10:0${n}:00+00:00`;
      await waitFor(() => starts(logDir, 'lead').length === n + 1);
      team.members[0].unread_since = null;
    }
    assert.ok(!states(api, 'Lead').includes('failed'));
    team.stopped_at = new Date().toISOString();
    assert.equal(await done, 0);
  } finally { ctx.cleanup(); await api.close(); }
});

test('an agent that keeps ending without reading its message is given up, and the team page says so', async () => {
  const { api, ctx } = await setup({ SCRUTIFAI_FAKE_AGENT_DROP: 'ended', SCRUTIFAI_FAKE_AGENT_DROP_ALWAYS: '1' });
  try {
    const done = runTeam(ctx, { task: 'T', pollMs: 20, reconnect: { ...fast, crashLimit: 3 }, probe: async () => true });
    const team = await waitFor(() => [...api.state.teams.values()][0]);
    team.members[0].unread_since = '2026-12-30T10:00:00+00:00';
    await waitFor(() => states(api, 'Lead').includes('failed'));
    const logDir = join(ctx.cwd, '.scrutifai', `team-${team.id}`);
    assert.equal(starts(logDir, 'lead').length, 4); // the first start and three for the message
    assert.match(api.requests.filter((r) => r.body?.state === 'failed').pop()!.body.detail, /ended 3 times without reading/);
    await pause(200);
    assert.equal(starts(logDir, 'lead').length, 4);
    assert.equal(states(api, 'Lead').filter((s) => s === 'failed').length, 1); // said once
    team.stopped_at = new Date().toISOString();
    assert.equal(await done, 0);
  } finally { ctx.cleanup(); await api.close(); }
});

test('an ended agent is not started again while its computer does not run or the owner has it', async () => {
  const { api, ctx } = await setup({ SCRUTIFAI_FAKE_AGENT_DROP: 'ended' });
  try {
    const done = runTeam(ctx, { task: 'T', pollMs: 20, reconnect: fast, probe: async () => true });
    await waitFor(() => ctx.lines.some((l) => l.startsWith("Lead's agent ended")));
    const team = [...api.state.teams.values()][0];
    const logDir = join(ctx.cwd, '.scrutifai', `team-${team.id}`);
    // a queued worker keeps the team itself going
    team.members.push({ label: 'W1', role: 'worker', run_id: 'run-w1', status: 'queued', model: null, task: null, agent: { state: 'none', detail: null } });
    for (const status of ['done', 'user_control']) { // user_control: a password pause, where its calls are refused
      team.members[0].status = status;
      team.members[0].unread_since = '2026-12-30T10:00:00+00:00';
      await pause(150);
      assert.equal(starts(logDir, 'lead').length, 1, status);
    }
    team.members[0].status = 'running'; // handed back: now it is started
    await waitFor(() => starts(logDir, 'lead').length === 2);
    team.stopped_at = new Date().toISOString();
    assert.equal(await done, 0);
  } finally { ctx.cleanup(); await api.close(); }
});

test('an ended agent with no session to resume gets its prompt and a note', async () => {
  const { api, ctx } = await setup({ SCRUTIFAI_FAKE_AGENT_MS: '0' }); // ends at once and names no session
  try {
    const done = runTeam(ctx, { task: 'T', pollMs: 20, reconnect: fast, probe: async () => true });
    const team = await waitFor(() => [...api.state.teams.values()][0]);
    team.members[0].unread_since = '2026-12-30T10:00:00+00:00';
    const logDir = join(ctx.cwd, '.scrutifai', `team-${team.id}`);
    const again = await waitFor(() => starts(logDir, 'lead')[1]);
    assert.ok(!again.args.includes('--resume'));
    assert.match(again.prompt, /You are Lead/);
    assert.ok(again.prompt.endsWith(WAKE_NOTE));
    team.stopped_at = new Date().toISOString();
    assert.equal(await done, 0);
  } finally { ctx.cleanup(); await api.close(); }
});
