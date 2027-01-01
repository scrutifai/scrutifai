// The host helper (contract C3): the loop that claims the app's requests, and the `start_team` kind.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { main } from '../src/index.ts';
import { isLoopback, registerKind, RESULT_MAX, runHelper } from '../src/helper.ts';
import { agentTokenPath } from '../src/agents/team.ts';
import { agentsDir, saveProvider, writePrivate } from '../src/agents/store.ts';
import { getPlace, loadConfig, saveConfig, savePlace, setActivePlace, teamPlace, withPlace } from '../src/config.ts';
import { askHelper, startMockApi, MOCK_LOCAL_TOKEN, MOCK_TOKEN, type MockApi } from './mock-api.ts';
import { plantTool, tempCtx, type TestCtx } from './helpers.ts';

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
const agentPosts = (api: MockApi, label: string) => api.requests.filter((r) => r.path.endsWith('/agents') && r.body.label === label && !r.body.activity);

/** A mock server, a temp PC and a running helper. `stop()` ends the helper as Ctrl+C does. */
async function running(o: { env?: Record<string, string>; token?: string; heartbeatMs?: number; pc?: Parameters<typeof tempCtx>[0]; deps?: Record<string, unknown>;
  /** As `scrutifai up` runs it: the helper keeps this PC's own sign-in in the saved local place. */
  keep?: boolean;
  before?: (api: MockApi, ctx: TestCtx) => void } = {}) {
  const api = await startMockApi();
  const ctx = tempCtx({ ...(o.pc ?? {}), env: { SCRUTIFAI_FAKE_AGENT_MS: '60000', ...(o.env ?? {}) } });
  o.before?.(api, ctx);
  const ac = new AbortController();
  const helper = runHelper(ctx, { api: api.url, token: o.token ?? MOCK_LOCAL_TOKEN, signal: ac.signal, pollMs: 10, keepSignIn: o.keep,
    deps: { teamPollMs: 20, ...(o.deps ?? {}), ...(o.heartbeatMs ? { heartbeatMs: o.heartbeatMs } : {}) } });
  const stop = async () => { ac.abort(); await helper; };
  return { api, ctx, stop, helper };
}
async function closing(w: { api: MockApi; ctx: TestCtx; stop: () => Promise<void> }, body: () => Promise<void>) {
  try { await body(); } finally { await w.stop(); w.ctx.cleanup(); await w.api.close(); }
}

test('the helper claims a request, runs the handler of its kind, shows progress and reports the end', async () => {
  const w = await running();
  await closing(w, async () => {
    registerKind('test_echo', async (payload, call) => {
      await call.progress('Working on it');
      return { message: `Done: ${payload.word}`, result: { word: payload.word, id: call.id, api: call.api } };
    });
    const id = askHelper(w.api, 'test_echo', { word: 'tea' });
    assert.deepEqual(await doneOf(w.api, id), { ok: true, message: 'Done: tea', result: { word: 'tea', id, api: w.api.url } });
    assert.deepEqual(w.api.state.local.reports.get(id)!.progress, ['Working on it']);
    // every call carries the local token, and the helper keeps asking every pollMs
    const claims = w.api.requests.filter((r) => r.path === '/local/helper/claim');
    assert.ok(claims.length >= 2 && claims.every((r) => r.method === 'POST' && r.auth === `Bearer ${MOCK_LOCAL_TOKEN}`));
  });
});

test('a handler that answers with a string, with nothing, or by throwing; and a kind nobody knows', async () => {
  const w = await running();
  await closing(w, async () => {
    registerKind('test_text', async () => 'All set.');
    registerKind('test_nothing', async () => undefined);
    registerKind('test_no', async () => ({ ok: false, message: 'Not today.' }));
    registerKind('test_throw', async () => { throw new Error('The disk is full.'); });
    const ids = ['test_text', 'test_nothing', 'test_no', 'test_throw', 'test_unknown_kind'].map((k) => askHelper(w.api, k));
    const got = await Promise.all(ids.map((id) => doneOf(w.api, id)));
    assert.deepEqual(got[0], { ok: true, message: 'All set.' });
    assert.deepEqual(got[1], { ok: true, message: '' });
    assert.deepEqual(got[2], { ok: false, message: 'Not today.' });
    assert.deepEqual(got[3], { ok: false, message: 'The disk is full.' });
    assert.deepEqual(got[4], { ok: false, message: 'This version of ScrutifAI on your PC cannot do that. Update ScrutifAI and try again.' });
  });
});

test('a request that takes long does not hold up the next one', async () => {
  const w = await running();
  await closing(w, async () => {
    let release = () => {};
    registerKind('test_slow', () => new Promise((r) => { release = () => r('slow done'); }));
    registerKind('test_quick', async () => 'quick done');
    const slow = askHelper(w.api, 'test_slow');
    const quick = askHelper(w.api, 'test_quick');
    assert.equal((await doneOf(w.api, quick)).message, 'quick done');
    assert.equal(w.api.state.local.reports.get(slow)!.done, undefined);
    release();
    assert.equal((await doneOf(w.api, slow)).message, 'slow done');
  });
});

test('an API key in the payload never appears in what the helper reports or prints', async () => {
  const w = await running();
  await closing(w, async () => {
    registerKind('test_leak', async (payload, call) => {
      await call.progress(`trying ${payload.apiKey}`);
      throw new Error(`the provider refused ${payload.apiKey}`);
    });
    registerKind('test_leak_result', async (payload) => ({ message: `saved ${payload.apiKey}`, result: { echo: [payload.apiKey] } }));
    const a = askHelper(w.api, 'test_leak', { apiKey: 'sk-very-secret-42' });
    const b = askHelper(w.api, 'test_leak_result', { apiKey: 'sk-very-secret-42' });
    await doneOf(w.api, a);
    await doneOf(w.api, b);
    const said = JSON.stringify([[...w.api.state.local.reports.values()], w.ctx.lines]);
    assert.ok(!said.includes('sk-very-secret-42'), said);
    assert.equal(w.api.state.local.reports.get(a)!.done!.message, 'the provider refused ***');
  });
});

test('while a request is worked on the helper keeps telling the server, and stops when the request ends', async () => {
  const w = await running({ heartbeatMs: 20 });
  await closing(w, async () => {
    let release = () => {};
    registerKind('test_long', () => new Promise((r) => { release = () => r('long done'); }));
    const id = askHelper(w.api, 'test_long');
    await waitFor(() => (w.api.state.local.reports.get(id)?.beats ?? 0) >= 3);
    const beats = w.api.requests.filter((r) => r.path === `/local/helper/${id}/beat`);
    assert.ok(beats.every((r) => r.method === 'POST' && r.auth === `Bearer ${MOCK_LOCAL_TOKEN}`));
    release();
    await doneOf(w.api, id);
    const count = () => w.api.requests.filter((r) => r.path === `/local/helper/${id}/beat`).length;
    const after = count();
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(count(), after); // no sign of life for a request that ended
  });
});

test('an answer the server refuses is replaced by a plain failure, so the page never waits for nothing', async () => {
  const w = await running();
  await closing(w, async () => {
    // the server takes no answer that carries a result (as with a result over its size limit: 422)
    w.api.state.local.refuseDone = (report) => (report.result !== undefined ? 422 : undefined);
    registerKind('test_refused', async () => ({ message: 'Here it is.', result: { rows: [1, 2, 3] } }));
    const id = askHelper(w.api, 'test_refused');
    assert.deepEqual(await doneOf(w.api, id), { ok: false, message: 'ScrutifAI could not take the answer from this PC. Try again.' });
    const sent = w.api.requests.filter((r) => r.path === `/local/helper/${id}/done`);
    assert.equal(sent.length, 2); // the answer, then the plain failure: no endless retry
  });
});

test('an answer the server refuses in any form is said plainly in the window, and the helper carries on', async () => {
  const w = await running();
  await closing(w, async () => {
    w.api.state.local.refuseDone = () => 422;
    registerKind('test_never_taken', async () => 'fine');
    const id = askHelper(w.api, 'test_never_taken');
    await waitFor(() => w.ctx.lines.some((l) => /did not take the answer to a request/.test(l)));
    assert.equal(w.api.requests.filter((r) => r.path === `/local/helper/${id}/done`).length, 2);
    w.api.state.local.refuseDone = undefined;
    registerKind('test_next', async () => 'next');
    assert.equal((await doneOf(w.api, askHelper(w.api, 'test_next'))).message, 'next');
  });
});

test('an answer that is too long for the server is not sent: the request fails with a plain message', async () => {
  const w = await running();
  await closing(w, async () => {
    registerKind('test_huge', async () => ({ message: 'ok', result: { text: 'x'.repeat(RESULT_MAX + 1) } }));
    const id = askHelper(w.api, 'test_huge');
    assert.deepEqual(await doneOf(w.api, id), { ok: false, message: 'The answer from this PC was too long to show. Try again.' });
    assert.equal(w.api.requests.filter((r) => r.path === `/local/helper/${id}/done`).length, 1);
  });
});

test('a request the server stopped waiting for: the late answer is dropped with a plain line, not retried', async () => {
  const w = await running();
  await closing(w, async () => {
    let release: (() => void) | undefined;
    registerKind('test_late', () => new Promise((r) => { release = () => r('late'); }));
    const id = askHelper(w.api, 'test_late');
    await waitFor(() => w.api.state.local.reports.has(id) && release); // claimed, and the handler runs
    w.api.state.local.gaveUp.add(id); // the server failed it: the helper was silent too long
    release!();
    await waitFor(() => w.ctx.lines.some((l) => /The app stopped waiting for this before it was done\. Press the button in the app again\./.test(l)));
    assert.equal(w.api.requests.filter((r) => r.path === `/local/helper/${id}/done`).length, 1);
  });
});

test('two team starts at once ask the server for one agent token, not two', async () => {
  const w = await running({ env: { SCRUTIFAI_FAKE_HARNESS: 'claude' } });
  await closing(w, async () => {
    const lead = { label: 'Lead', tool: 'claude', model: 'claude-haiku-5-5' };
    const ids = ['A', 'B', 'C'].map((task) => askHelper(w.api, 'start_team', { task, members: [lead] }));
    for (const id of ids) assert.equal((await doneOf(w.api, id)).ok, true);
    assert.equal(w.api.state.local.minted, 1);
  });
});

test('a team the server refuses with a list of field errors is said in plain words', async () => {
  const w = await running({ env: { SCRUTIFAI_FAKE_HARNESS: 'claude' } });
  await closing(w, async () => {
    w.api.state.refuseTeams = { status: 422, detail: [{ loc: ['body', 'models'], msg: 'List should have at most 20 items' }] as unknown as string };
    const id = askHelper(w.api, 'start_team', { task: 'T', members: [{ label: 'Lead', tool: 'claude', model: 'claude-haiku-5-5' }] });
    const done = await doneOf(w.api, id);
    assert.deepEqual(done, { ok: false, message: 'ScrutifAI on this PC could not take the team\'s details. Try again.' });
  });
});

test('the install\'s local token is not handed to the agents the helper starts', async () => {
  const w = await running({ env: { SCRUTIFAI_FAKE_HARNESS: 'codex', SCRUTIFAI_LOCAL_TOKEN: MOCK_LOCAL_TOKEN } });
  await closing(w, async () => {
    const id = askHelper(w.api, 'start_team', { task: 'T', members: [{ label: 'Lead', tool: 'codex', model: 'codex' }] });
    const done = await doneOf(w.api, id);
    assert.equal(done.ok, true, done.message);
    const log = join(w.ctx.home, '.scrutifai', 'teams', (done.result as { team_id: string }).team_id, 'logs', 'lead.jsonl');
    const line = await waitFor(() => (existsSync(log) && readFileSync(log, 'utf8').trim() ? JSON.parse(readFileSync(log, 'utf8').trim().split('\n')[0]) : undefined));
    assert.equal(line.env.SCRUTIFAI_AUTH, true); // its own sign-in is there
    assert.equal(line.env.SCRUTIFAI_LOCAL_TOKEN, false); // the install's secret is not
  });
});

test('the server being away is said once; the helper carries on when it is back', async () => {
  const w = await running();
  await closing(w, async () => {
    registerKind('test_back', async () => 'back');
    w.api.state.down = true;
    await waitFor(() => w.ctx.lines.some((l) => /cannot reach ScrutifAI on this PC/i.test(l)));
    await new Promise((r) => setTimeout(r, 100));
    w.api.state.down = false;
    const id = askHelper(w.api, 'test_back');
    assert.equal((await doneOf(w.api, id)).message, 'back');
    assert.equal(w.ctx.lines.filter((l) => /cannot reach ScrutifAI on this PC/i.test(l)).length, 1);
    assert.ok(w.ctx.lines.some((l) => /answers again/.test(l)));
  });
});

test('a wrong local token is said once, plainly', async () => {
  const w = await running({ token: 'not-the-token' });
  await closing(w, async () => {
    await waitFor(() => w.ctx.lines.some((l) => /did not accept this window/.test(l)));
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(w.ctx.lines.filter((l) => /did not accept this window/.test(l)).length, 1);
  });
});

test('runHelper ends when its signal aborts, also before the first claim', async () => {
  const api = await startMockApi();
  const ctx = tempCtx();
  try {
    const ac = new AbortController();
    ac.abort();
    await runHelper(ctx, { api: api.url, token: MOCK_LOCAL_TOKEN, signal: ac.signal });
    assert.equal(api.requests.length, 0);
  } finally { ctx.cleanup(); await api.close(); }
});

const TEAM = { task: 'Compare three laptops\nUnder 900 pounds', members: [
  { label: 'Lead', tool: 'claude', model: 'claude-sonnet-5-5' },
  { label: 'W1', tool: 'codex', model: 'codex' },
  { label: 'W2', tool: 'opencode', model: 'ollama/llama3.2' },
] };

test('start_team: the team starts on this PC with each member on its own tool, and the request ends with the team page', async () => {
  const w = await running({ env: { SCRUTIFAI_FAKE_HARNESS: 'claude,codex,gemini,opencode' } });
  await closing(w, async () => {
    await saveProvider(w.ctx, 'ollama', { model: 'llama3.2' });
    const id = askHelper(w.api, 'start_team', TEAM);
    const done = await doneOf(w.api, id);
    const team = [...w.api.state.teams.values()][0];
    assert.deepEqual(done, { ok: true, message: 'Your team is starting.', result: { team_id: team.id, watch_url: team.watch_url } });
    const create = w.api.requests.find((r) => r.method === 'POST' && r.path === '/teams')!;
    assert.equal(create.auth, `Bearer ${MOCK_TOKEN}`); // the agents' own token, never the local secret
    assert.equal(create.body.task, TEAM.task);
    assert.equal(create.body.name, 'Compare three laptops');
    assert.equal(create.body.workers, 2);
    assert.equal(create.body.lead_model, 'claude-sonnet-5-5');
    await waitFor(() => ['Lead', 'W1', 'W2'].every((l) => agentPosts(w.api, l).length > 0));
    for (const l of ['Lead', 'W1', 'W2']) assert.equal(agentPosts(w.api, l)[0].body.state, 'started', l);
    assert.deepEqual(w.ctx.opened, []); // the app shows the team: no second tab
    // the agents talk to this PC's server
    const priv = join(w.ctx.home, '.scrutifai', 'teams', team.id);
    assert.equal(JSON.parse(readFileSync(join(priv, 'mcp-lead.json'), 'utf8')).mcpServers['scrutifai-team'].url, `${w.api.url}/mcp`);
    assert.equal(JSON.parse(readFileSync(join(priv, 'opencode-w2.json'), 'utf8')).model, 'ollama/llama3.2');

    // the token was asked for once and kept in the user's own folder; the next team uses it again
    assert.equal(w.api.state.local.minted, 1);
    assert.deepEqual(JSON.parse(readFileSync(agentTokenPath(w.ctx), 'utf8')), { api: w.api.url, token: MOCK_TOKEN });
    assert.equal(agentTokenPath(w.ctx), join(agentsDir(w.ctx), 'agent-token.json'));
    if (process.platform !== 'win32') assert.equal(statSync(agentTokenPath(w.ctx)).mode & 0o777, 0o600);
    const second = askHelper(w.api, 'start_team', { task: 'Another', members: [{ label: 'Lead', tool: 'claude', model: '' }] });
    assert.equal((await doneOf(w.api, second)).ok, true);
    assert.equal(w.api.state.local.minted, 1);
    const creates = w.api.requests.filter((r) => r.method === 'POST' && r.path === '/teams');
    assert.equal(creates[1].body.lead_model, 'claude-opus-5-5'); // no model named: the tool's first
    assert.equal(creates[1].body.workers, 0);
  });
});

test('start_team: the form\'s Subagents switch goes to the new team, and only as true or false', async () => {
  const w = await running({ env: { SCRUTIFAI_FAKE_HARNESS: 'claude' } });
  await closing(w, async () => {
    const lead = { label: 'Lead', tool: 'claude', model: 'claude-haiku-5-5' };
    const creates = () => w.api.requests.filter((r) => r.method === 'POST' && r.path === '/teams');
    const on = await doneOf(w.api, askHelper(w.api, 'start_team', { task: 'With helpers', members: [lead], subagents: true }));
    assert.equal(on.ok, true, on.message);
    assert.equal(creates().at(-1)!.body.subagents, true);
    const off = await doneOf(w.api, askHelper(w.api, 'start_team', { task: 'Without', members: [lead], subagents: false }));
    assert.equal(off.ok, true, off.message);
    assert.equal('subagents' in creates().at(-1)!.body, false);
    const before = creates().length;
    for (const bad of ['yes', 1, 0, {}]) { // null counts as not given, as for every other field
      const no = await doneOf(w.api, askHelper(w.api, 'start_team', { task: 'T', members: [lead], subagents: bad }));
      assert.equal(no.ok, false, JSON.stringify(bad));
      assert.match(no.message, /subagents is true or false/);
    }
    assert.equal(creates().length, before);
  });
});

test('start_team: files added before the start go to the new team, and the Lead\'s first prompt names them', async () => {
  const w = await running({ env: { SCRUTIFAI_FAKE_HARNESS: 'claude' } });
  await closing(w, async () => {
    const lead = { label: 'Lead', tool: 'claude', model: 'claude-haiku-5-5' };
    const creates = () => w.api.requests.filter((r) => r.method === 'POST' && r.path === '/teams');
    const files = ['teams/ab12cd34/brief.pdf', 'teams/ab12cd34/data/sales 2026 (final).csv', 'teams/ab12cd34/تقرير.docx'];
    const done = await doneOf(w.api, askHelper(w.api, 'start_team', { task: 'Read the brief', members: [lead, { label: 'W1', tool: 'claude', model: '' }], files }));
    assert.equal(done.ok, true, done.message);
    assert.deepEqual(creates().at(-1)!.body.files, files);
    const team = [...w.api.state.teams.values()].at(-1)!;
    const priv = join(w.ctx.home, '.scrutifai', 'teams', team.id);
    await waitFor(() => agentPosts(w.api, 'W1').length > 0);
    // The server's own sentence, after the owner's brief at the end of the Lead's prompt. The worker has no files.
    const note = `The owner added these files: ${files.join(', ')}. They are in /home/agent/files.`;
    assert.ok(readFileSync(join(priv, 'prompt-lead.md'), 'utf8').trimEnd().endsWith(`Read the brief\n\n${note}`));
    assert.ok(!readFileSync(join(priv, 'prompt-w1.md'), 'utf8').includes('The owner added these files'));

    // no files: the request and the prompt are what they always were
    const plainDone = await doneOf(w.api, askHelper(w.api, 'start_team', { task: 'No files here', members: [lead] }));
    assert.equal(plainDone.ok, true, plainDone.message);
    assert.equal('files' in creates().at(-1)!.body, false);
    const second = [...w.api.state.teams.values()].at(-1)!;
    await waitFor(() => agentPosts(w.api, 'Lead').length > 1);
    assert.ok(readFileSync(join(w.ctx.home, '.scrutifai', 'teams', second.id, 'prompt-lead.md'), 'utf8').trimEnd().endsWith('No files here'));
    assert.equal((await doneOf(w.api, askHelper(w.api, 'start_team', { task: 'Empty list', members: [lead], files: [] }))).ok, true);
    assert.equal('files' in creates().at(-1)!.body, false);

    // what is not a list of plain paths in Files never reaches the server
    const before = creates().length;
    const many = Array.from({ length: 51 }, (_, i) => `teams/ab12cd34/f${i}.txt`);
    for (const bad of ['a.txt', [1], ['../secret.txt'], ['/etc/passwd'], ['a\\b.txt'], ['a\nb.txt'], [''], ['a//b.txt'], ['x'.repeat(1001)], { 0: 'a.txt' }]) {
      const no = await doneOf(w.api, askHelper(w.api, 'start_team', { task: 'T', members: [lead], files: bad }));
      assert.equal(no.ok, false, JSON.stringify(bad).slice(0, 60));
      assert.match(no.message, /Those files cannot be used/);
    }
    const tooMany = await doneOf(w.api, askHelper(w.api, 'start_team', { task: 'T', members: [lead], files: many }));
    assert.equal(tooMany.ok, false);
    assert.match(tooMany.message, /A team starts with at most 50 files/);
    // files go to this PC's server only: a team on ScrutifAI's servers is not started with them
    const cloud = await doneOf(w.api, askHelper(w.api, 'start_team', { task: 'T', members: [lead], place: 'cloud', files: ['a.txt'] }));
    assert.equal(cloud.ok, false);
    assert.match(cloud.message, /only for a team on this PC/);
    assert.equal(creates().length, before);
    // exactly 50 start
    const most = await doneOf(w.api, askHelper(w.api, 'start_team', { task: 'Fifty', members: [lead], files: many.slice(0, 50) }));
    assert.equal(most.ok, true, most.message);
    assert.equal(creates().at(-1)!.body.files.length, 50);
  });
});

test('start_team: the experimental bigger team sends its shape, and the Lead builds it by itself', async () => {
  const w = await running({ env: { SCRUTIFAI_FAKE_HARNESS: 'claude' } });
  await closing(w, async () => {
    const lead = { label: 'Lead', tool: 'claude', model: 'claude-haiku-5-5' };
    const layout = { sub_leads: 2, workers_each: 0, lead_workers: 1, group_leads: 2, group_workers: 3 };
    const done = await doneOf(w.api, askHelper(w.api, 'start_team', { task: 'Big job', members: [lead], layout }));
    assert.equal(done.ok, true, done.message);
    const create = w.api.requests.find((r) => r.method === 'POST' && r.path === '/teams')!;
    assert.deepEqual(create.body.layout, { ...layout, gpu: false });
    assert.equal(create.body.auto_start, true);
    assert.equal(create.body.workers, 0);
    // a shape that is not five plain numbers from 0 to 3 never reaches the server
    const before = w.api.requests.filter((r) => r.path === '/teams').length;
    for (const bad of [{ sub_leads: 4 }, { sub_leads: '2' }, { sub_leads: 1, extra: 1 }, [1, 2], 'big', { sub_leads: 1.5 }]) {
      const no = await doneOf(w.api, askHelper(w.api, 'start_team', { task: 'T', members: [lead], layout: bad }));
      assert.equal(no.ok, false, JSON.stringify(bad));
      assert.match(no.message, /That team shape cannot be used/);
    }
    assert.equal(w.api.requests.filter((r) => r.path === '/teams').length, before);
    // no shape: the request is what it always was
    await doneOf(w.api, askHelper(w.api, 'start_team', { task: 'Small job', members: [lead] }));
    const last = w.api.requests.filter((r) => r.method === 'POST' && r.path === '/teams').at(-1)!;
    assert.equal('layout' in last.body, false);
    assert.equal('auto_start' in last.body, false);
  });
});

test('start_team: closing ScrutifAI stops the agents it started', async () => {
  const w = await running({ env: { SCRUTIFAI_FAKE_HARNESS: 'claude' } });
  let stopped = false;
  try {
    const id = askHelper(w.api, 'start_team', { task: 'T', members: [{ label: 'Lead', tool: 'claude', model: 'claude-haiku-5-5' }] });
    await doneOf(w.api, id);
    const team = [...w.api.state.teams.values()][0];
    await waitFor(() => agentPosts(w.api, 'Lead').length > 0);
    const pidFile = join(w.ctx.home, '.scrutifai', 'teams', team.id, 'pids.json');
    const lead = JSON.parse(readFileSync(pidFile, 'utf8')).find((p: any) => p.label === 'Lead').pid;
    await w.stop();
    stopped = true;
    assert.deepEqual(JSON.parse(readFileSync(pidFile, 'utf8')), []);
    await waitFor(() => { try { process.kill(lead, 0); return false; } catch { return true; } });
  } finally { if (!stopped) await w.stop(); w.ctx.cleanup(); await w.api.close(); }
});

test('start_team: a token that was revoked is replaced once, and the team still starts', async () => {
  const w = await running({ env: { SCRUTIFAI_FAKE_HARNESS: 'claude' } });
  await closing(w, async () => {
    await writePrivate(w.ctx, agentTokenPath(w.ctx), JSON.stringify({ api: w.api.url, token: 'scr_revoked' }));
    const id = askHelper(w.api, 'start_team', { task: 'T', members: [{ label: 'Lead', tool: 'claude', model: 'claude-haiku-5-5' }] });
    assert.equal((await doneOf(w.api, id)).ok, true);
    assert.equal(w.api.state.local.minted, 1);
    assert.equal(JSON.parse(readFileSync(agentTokenPath(w.ctx), 'utf8')).token, MOCK_TOKEN);
  });
});

test('start_team: a token kept for another install is not used here', async () => {
  const w = await running({ env: { SCRUTIFAI_FAKE_HARNESS: 'claude' } });
  await closing(w, async () => {
    await writePrivate(w.ctx, agentTokenPath(w.ctx), JSON.stringify({ api: 'http://127.0.0.1:9', token: MOCK_TOKEN }));
    const id = askHelper(w.api, 'start_team', { task: 'T', members: [{ label: 'Lead', tool: 'claude', model: 'claude-haiku-5-5' }] });
    assert.equal((await doneOf(w.api, id)).ok, true);
    assert.equal(w.api.state.local.minted, 1);
  });
});

test('start_team: what is wrong with the request is said plainly and nothing starts', async () => {
  const w = await running({ env: { SCRUTIFAI_FAKE_HARNESS: 'claude' } });
  await closing(w, async () => {
    const lead = { label: 'Lead', tool: 'claude', model: 'claude-haiku-5-5' };
    const bad: [Record<string, unknown>, RegExp][] = [
      [{ task: '  ', members: [lead] }, /Write what the team should do/],
      [{ task: 'T' }, /Choose an agent for the Lead/],
      [{ task: 'T', members: [] }, /Choose an agent for the Lead/],
      [{ task: 'T', members: [lead, lead, lead, lead, lead] }, /at most 3 workers/],
      [{ task: 'T', members: [lead, { label: 'W2', tool: 'claude', model: '' }] }, /Lead first, then W1/],
      [{ task: 'T', members: [{ label: 'Lead', tool: 'codex', model: 'codex' }] }, /ChatGPT is not connected on this PC yet/],
      [{ task: 'T', members: [{ label: 'Lead', tool: 'nope', model: '' }] }, /does not know that agent/],
      [{ task: 'T', members: [lead], place: 'moon' }, /This PC or ScrutifAI's servers/],
      [{ task: 'T', members: [lead], place: 'cloud' }, /not connected to ScrutifAI's servers yet. Connect it on the More computers page/],
    ];
    for (const [payload, why] of bad) {
      const done = await doneOf(w.api, askHelper(w.api, 'start_team', payload));
      assert.equal(done.ok, false, JSON.stringify(payload));
      assert.match(done.message, why);
    }
    assert.equal(w.api.requests.filter((r) => r.path === '/teams').length, 0);
    assert.equal(w.api.state.local.minted, 0);
  });
});

// Fix round 7 (X3): a subscription tool that is installed but not signed in would start, ask its own sign-in question
// on the input that carries the team's prompt, and end with a bare exit code in the chat.
/** Gemini CLI's credentials file after a Google sign-in, as 0.74.1 writes it. */
const GEMINI_SIGNED_IN = JSON.stringify({ access_token: 'ya29.test', refresh_token: '1//test', scope: 'openid', token_type: 'Bearer', expiry_date: 1_800_000_000_000 });

test('start_team: a tool that is not signed in is refused before the team is made, with the tool and the Connect page named', async () => {
  const made: string[] = [];
  const runTeam = async (_ctx: unknown, opts: { members?: { tool: string }[]; onCreated?: (t: { id: string; watchUrl: string }) => void }) => {
    made.push(opts.members!.map((m) => m.tool).join(','));
    opts.onCreated?.({ id: 't1', watchUrl: 'http://web.test/teams/t1' });
    return 0;
  };
  // the tools' own status commands say "not signed in" (exit 1) until `keyring` names the tool
  let keyring = '';
  const pc = { run: (file: string) => ({ code: keyring && file.includes(keyring) ? 0 : 1, stdout: '', stderr: '' }) };
  const w = await running({ pc, deps: { runTeam }, before: (_api, ctx) => { for (const id of ['claude', 'codex', 'gemini'] as const) plantTool(ctx, id); } });
  await closing(w, async () => {
    const ask = async (...tools: string[]) => doneOf(w.api, askHelper(w.api, 'start_team',
      { task: 'T', members: tools.map((tool, i) => ({ label: ['Lead', 'W1', 'W2', 'W3'][i], tool, model: '' })) }));
    const says: [string, RegExp][] = [
      ['claude', /^Claude is not signed in on this PC yet\. Sign in to Claude on the Connect page first\.$/],
      ['codex', /^ChatGPT is not signed in on this PC yet\. Sign in to ChatGPT on the Connect page first\.$/],
      ['gemini', /^Gemini is not signed in on this PC yet\. Sign in to Google on the Connect page first\.$/],
    ];
    for (const [tool, why] of says) {
      const done = await ask(tool);
      assert.equal(done.ok, false, tool);
      assert.match(done.message, why);
    }
    assert.deepEqual(made, []);
    assert.equal(w.api.state.local.minted, 0); // refused before anything is asked of the server
    // Claude Code and Codex are asked with their own status command, in ScrutifAI's own folder. Gemini CLI has none
    // and is never started for the check.
    assert.deepEqual(w.ctx.ran.map((r) => r.args.join(' ')), ['auth status', 'login status']);
    assert.deepEqual(w.ctx.ranIn, [join(agentsDir(w.ctx), 'sign-in', 'claude'), join(agentsDir(w.ctx), 'sign-in', 'codex')]);

    // signed in: each tool's own file in the user's home folder
    for (const file of [join('.claude', '.credentials.json'), join('.codex', 'auth.json'), join('.gemini', 'oauth_creds.json')]) {
      mkdirSync(join(w.ctx.home, file, '..'), { recursive: true });
      writeFileSync(join(w.ctx.home, file), file.includes('gemini') ? GEMINI_SIGNED_IN : '{}');
    }
    w.ctx.ran.length = 0;
    assert.equal((await ask('claude', 'codex', 'gemini', 'gemini')).ok, true);
    assert.deepEqual(made, ['claude,codex,gemini,gemini']);
    assert.deepEqual(w.ctx.ran, [], 'a sign-in file is enough: no tool is started for the check');
  });
});

test('start_team: a sign-in kept outside the tool\'s file counts, and the tool is asked once for all its members', async () => {
  const made: string[] = [];
  const runTeam = async (_ctx: unknown, opts: { members?: { tool: string }[]; onCreated?: (t: { id: string; watchUrl: string }) => void }) => {
    made.push(opts.members!.map((m) => m.tool).join(','));
    opts.onCreated?.({ id: 't1', watchUrl: 'http://web.test/teams/t1' });
    return 0;
  };
  const w = await running({ deps: { runTeam }, before: (_api, ctx) => { plantTool(ctx, 'claude'); plantTool(ctx, 'gemini'); } });
  await closing(w, async () => {
    const lead = { label: 'Lead', tool: 'claude', model: '' };
    const done = await doneOf(w.api, askHelper(w.api, 'start_team', { task: 'T', members: [lead, { label: 'W1', tool: 'claude', model: '' }, { label: 'W2', tool: 'claude', model: '' }] }));
    assert.equal(done.ok, true, done.message);
    assert.deepEqual(w.ctx.ran.map((r) => r.args.join(' ')), ['auth status']);
    // a worker's tool is checked as the Lead's is, and the first tool that is not signed in is the one named
    const mixed = await doneOf(w.api, askHelper(w.api, 'start_team', { task: 'T', members: [lead, { label: 'W1', tool: 'gemini', model: '' }] }));
    assert.deepEqual(mixed, { ok: false, message: 'Gemini is not signed in on this PC yet. Sign in to Google on the Connect page first.' });
    assert.deepEqual(made, ['claude,claude,claude']);
  });
});

test('start_team: Gemini CLI\'s sign-in is looked for where Gemini CLI keeps it (GEMINI_CLI_HOME)', async () => {
  const runTeam = async (_ctx: unknown, opts: { onCreated?: (t: { id: string; watchUrl: string }) => void }) => { opts.onCreated?.({ id: 't1', watchUrl: 'u' }); return 0; };
  const w = await running({ deps: { runTeam }, before: (_api, ctx) => {
    plantTool(ctx, 'gemini');
    ctx.env.GEMINI_CLI_HOME = join(ctx.home, 'elsewhere');
    mkdirSync(join(ctx.home, '.gemini'), { recursive: true });
    writeFileSync(join(ctx.home, '.gemini', 'oauth_creds.json'), GEMINI_SIGNED_IN); // not the home Gemini CLI uses here
  } });
  await closing(w, async () => {
    const team = { task: 'T', members: [{ label: 'Lead', tool: 'gemini', model: '' }] };
    assert.equal((await doneOf(w.api, askHelper(w.api, 'start_team', team))).ok, false);
    mkdirSync(join(w.ctx.home, 'elsewhere', '.gemini'), { recursive: true });
    // a file with that name that holds no sign-in is not one (round 8, H-5)
    writeFileSync(join(w.ctx.home, 'elsewhere', '.gemini', 'oauth_creds.json'), '{}');
    assert.equal((await doneOf(w.api, askHelper(w.api, 'start_team', team))).ok, false);
    writeFileSync(join(w.ctx.home, 'elsewhere', '.gemini', 'oauth_creds.json'), GEMINI_SIGNED_IN);
    assert.equal((await doneOf(w.api, askHelper(w.api, 'start_team', team))).ok, true);
  });
});

test('start_team on ScrutifAI\'s servers: the saved sign-in is used, no local token', async () => {
  const w = await running({ env: { SCRUTIFAI_FAKE_HARNESS: 'claude' } });
  await closing(w, async () => {
    savePlace(w.ctx, 'cloud', { api: w.api.url, web: 'http://cloud.test', token: MOCK_TOKEN });
    const id = askHelper(w.api, 'start_team', { task: 'T', place: 'cloud', members: [{ label: 'Lead', tool: 'claude', model: 'claude-haiku-5-5' }] });
    assert.equal((await doneOf(w.api, id)).ok, true);
    assert.equal(w.api.state.local.minted, 0);
    assert.ok(!existsSync(agentTokenPath(w.ctx)));
    const team = [...w.api.state.teams.values()][0];
    const cfg = JSON.parse(readFileSync(join(w.ctx.home, '.scrutifai', 'teams', team.id, 'mcp-lead.json'), 'utf8'));
    assert.equal(cfg.mcpServers['scrutifai-team'].url, 'http://cloud.test/mcp');
  });
});

test('start_team: the server\'s own reason is passed on when it refuses the team', async () => {
  const w = await running({ env: { SCRUTIFAI_FAKE_HARNESS: 'claude' } });
  await closing(w, async () => {
    w.api.state.refuseTeams = { status: 422, detail: 'a team can have at most 1 computers (your limit)' };
    const id = askHelper(w.api, 'start_team', { task: 'T', members: [{ label: 'Lead', tool: 'claude', model: 'claude-haiku-5-5' }] });
    assert.deepEqual(await doneOf(w.api, id), { ok: false, message: 'a team can have at most 1 computers (your limit)' });
  });
});

test('the built-in kinds answer through the helper: agent_status and install_agent', async () => {
  const w = await running({ env: { SCRUTIFAI_FAKE_HARNESS: 'claude' } });
  await closing(w, async () => {
    const status = await doneOf(w.api, askHelper(w.api, 'agent_status'));
    assert.equal(status.ok, true);
    assert.deepEqual((status.result as any).agents.map((a: any) => [a.tool, a.ready]),
      [['claude', true], ['codex', false], ['gemini', false], ['opencode', false]]);
    const bad = await doneOf(w.api, askHelper(w.api, 'install_agent', { tool: 'nope' }));
    assert.deepEqual(bad, { ok: false, message: 'ScrutifAI does not know that agent.' });
  });
});

test('scrutifai helper: runs the helper for a ScrutifAI that is already up, with the address from --api only', async () => {
  const api = await startMockApi();
  const ctx = tempCtx({ env: { SCRUTIFAI_LOCAL_TOKEN: MOCK_LOCAL_TOKEN } });
  const none = tempCtx({ env: {} });
  try {
    assert.equal(await main(['helper', '--api', api.url], none), 1);
    assert.match(none.lines.join('\n'), /SCRUTIFAI_LOCAL_TOKEN/);
    const ac = new AbortController();
    const done = main(['helper', '--api', `${api.url}/`], ctx, { signal: ac.signal });
    await waitFor(() => api.requests.some((r) => r.path === '/local/helper/claim'));
    assert.ok(ctx.lines.some((l) => /Keep this window open while you use ScrutifAI/.test(l)));
    ac.abort();
    assert.equal(await done, 0);
  } finally { ctx.cleanup(); none.cleanup(); await api.close(); }
});

test('scrutifai helper never takes its address from the saved settings or SCRUTIFAI_API: the local token cannot go to ScrutifAI\'s servers', async () => {
  const api = await startMockApi();
  // the active place is the hosted service (as after `login`), and SCRUTIFAI_API names another server
  const ctx = tempCtx({ env: { SCRUTIFAI_API: api.url, SCRUTIFAI_LOCAL_TOKEN: MOCK_LOCAL_TOKEN } });
  try {
    mkdirSync(join(ctx.home, '.scrutifai'), { recursive: true });
    writeFileSync(join(ctx.home, '.scrutifai', 'config.json'), JSON.stringify({ api: api.url, web: api.url, token: 'scr_x' }));
    assert.equal(await main(['helper'], ctx), 1);
    assert.match(ctx.lines.join('\n'), /give this PC's ScrutifAI address: npx scrutifai helper --api http:\/\/127\.0\.0\.1:8000/);
    for (const far of ['https://app.scrutifai.com', 'http://192.168.1.20:8000', 'http://example.com', 'ftp://127.0.0.1', 'app.scrutifai.com']) {
      const c = tempCtx({ env: { SCRUTIFAI_LOCAL_TOKEN: MOCK_LOCAL_TOKEN } });
      try {
        assert.equal(await main(['helper', '--api', far], c), 1, far);
        assert.match(c.lines.join('\n'), /give this PC's ScrutifAI address/, far);
      } finally { c.cleanup(); }
    }
    assert.equal(api.requests.length, 0); // nothing was sent anywhere
    // and the helper itself refuses an address that is not on this PC, whoever calls it
    await assert.rejects(runHelper(ctx, { api: 'https://app.scrutifai.com', token: MOCK_LOCAL_TOKEN }), /only talks to ScrutifAI on this PC/);
    for (const near of ['http://127.0.0.1:8000', 'http://localhost:8000', 'http://[::1]:8000']) assert.equal(isLoopback(near), true, near);
  } finally { ctx.cleanup(); await api.close(); }
});

// ---- this PC's own sign-in for the command line (POST /local/helper/token) ----------------------------------------

/** What `scrutifai up` saves before it runs the helper. */
const asUp = (api: MockApi, ctx: TestCtx) => savePlace(ctx, 'local', { api: api.url, web: api.url });

test('the helper `up` runs gets this PC its own sign-in at the start, once, and saves it for the local place', async () => {
  const w = await running({ keep: true, before: asUp });
  await closing(w, async () => {
    await waitFor(() => getPlace(w.ctx, 'local')?.token);
    assert.deepEqual(getPlace(w.ctx, 'local'), { api: w.api.url, web: w.api.url, token: MOCK_TOKEN });
    assert.equal(w.api.state.local.placeTokens, 1);
    const asked = w.api.requests.find((r) => r.path === '/local/helper/token')!;
    assert.equal(asked.auth, `Bearer ${MOCK_LOCAL_TOKEN}`);
    // team, worker and stop now reach this PC with no sign-in step
    assert.equal(loadConfig(withPlace(w.ctx, 'local')).token, MOCK_TOKEN);
    // the token is saved, never printed
    assert.ok(!w.ctx.lines.join('\n').includes(MOCK_TOKEN));
    if (process.platform !== 'win32') assert.equal(statSync(join(w.ctx.home, '.scrutifai', 'config.json')).mode & 0o777, 0o600);
  });
});

test('what `up` saved for this PC is kept: its addresses stay, only the token is added', async () => {
  const w = await running({ keep: true, before: (api, ctx) => {
    savePlace(ctx, 'cloud', { api: 'https://app.scrutifai.com', web: 'https://app.scrutifai.com', token: 'scr_cloud' });
    savePlace(ctx, 'local', { api: api.url, web: 'http://127.0.0.1:5173' });
  } });
  await closing(w, async () => {
    await waitFor(() => getPlace(w.ctx, 'local')?.token);
    assert.deepEqual(getPlace(w.ctx, 'local'), { api: w.api.url, web: 'http://127.0.0.1:5173', token: MOCK_TOKEN });
    assert.equal(getPlace(w.ctx, 'cloud')?.token, 'scr_cloud'); // the servers' sign-in is not touched
  });
});

test('a saved sign-in for this PC that still works is kept: no new token is asked for', async () => {
  const w = await running({ keep: true, before: (api, ctx) => savePlace(ctx, 'local', { api: api.url, web: api.url, token: MOCK_TOKEN }) });
  await closing(w, async () => {
    await waitFor(() => w.api.requests.some((r) => r.path === '/local/helper/claim'));
    assert.equal(w.api.state.local.placeTokens, 0);
    // asked with a team nobody has: 404 with a live token, 401 without (no route of the server lists less)
    assert.deepEqual(w.api.requests.filter((r) => r.path === '/teams/00000000-0000-0000-0000-000000000000').map((r) => [r.method, r.auth]),
      [['GET', `Bearer ${MOCK_TOKEN}`]]);
  });
});

test('a saved sign-in for this PC that the server refuses is replaced', async () => {
  const w = await running({ keep: true, before: (api, ctx) => savePlace(ctx, 'local', { api: api.url, web: api.url, token: 'scr_revoked' }) });
  await closing(w, async () => {
    await waitFor(() => getPlace(w.ctx, 'local')?.token === MOCK_TOKEN);
    assert.equal(w.api.state.local.placeTokens, 1);
  });
});

test('the saved place of another ScrutifAI on this PC is left as it is', async () => {
  const other = { api: 'http://127.0.0.1:1', web: 'http://127.0.0.1:1', token: 'scr_other' };
  const w = await running({ keep: true, before: (_api, ctx) => savePlace(ctx, 'local', other) });
  await closing(w, async () => {
    await waitFor(() => w.api.requests.some((r) => r.path === '/local/helper/claim'));
    assert.equal(w.api.state.local.placeTokens, 0);
    assert.deepEqual(getPlace(w.ctx, 'local'), other);
  });
});

test('the server away when the helper starts: this PC\'s sign-in is made when it answers', async () => {
  const w = await running({ keep: true, before: (api, ctx) => { asUp(api, ctx); api.state.down = true; } });
  await closing(w, async () => {
    await waitFor(() => w.ctx.lines.some((l) => /Cannot reach ScrutifAI on this PC/.test(l)));
    assert.equal(getPlace(w.ctx, 'local')?.token, undefined);
    w.api.state.down = false;
    await waitFor(() => getPlace(w.ctx, 'local')?.token === MOCK_TOKEN);
  });
});

test('a server from before this route: the helper carries on without the sign-in, and asks once', async () => {
  const w = await running({ keep: true, before: (api, ctx) => { asUp(api, ctx); api.state.local.refusePlaceToken = 404; } });
  await closing(w, async () => {
    registerKind('test_after', async () => 'ok');
    assert.deepEqual(await doneOf(w.api, askHelper(w.api, 'test_after', {})), { ok: true, message: 'ok' });
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(w.api.requests.filter((r) => r.path === '/local/helper/token').length, 1);
    assert.equal(getPlace(w.ctx, 'local')?.token, undefined);
  });
});

// ---- places: a team remembers where it runs -------------------------------------------------------------------------

test('start_team: a team on this PC is saved as a local team, also when the servers are the place in use', async () => {
  const w = await running({ keep: true, before: asUp, env: { SCRUTIFAI_FAKE_HARNESS: 'claude' } });
  await closing(w, async () => {
    await waitFor(() => getPlace(w.ctx, 'local')?.token);
    savePlace(w.ctx, 'cloud', { api: 'http://127.0.0.1:9', web: 'http://127.0.0.1:9', token: 'scr_cloud' });
    setActivePlace(w.ctx, 'cloud');
    const id = askHelper(w.api, 'start_team', { task: 'T', members: [{ label: 'Lead', tool: 'claude', model: 'claude-haiku-5-5' }] });
    assert.equal((await doneOf(w.api, id)).ok, true);
    const team = [...w.api.state.teams.values()][0];
    assert.equal(teamPlace(w.ctx, team.id), 'local');
    // `scrutifai stop <id>` reaches this PC with the saved sign-in, whatever place is in use
    assert.equal(await main(['stop', team.id], w.ctx), 0);
    assert.ok(w.api.requests.some((r) => r.path === `/teams/${team.id}/stop` && r.auth === `Bearer ${MOCK_TOKEN}`));
  });
});

test('start_team on ScrutifAI\'s servers: the team is saved as a cloud team, so stop reaches the servers', async () => {
  const w = await running({ keep: true, before: asUp, env: { SCRUTIFAI_FAKE_HARNESS: 'claude' } });
  const cloud = await startMockApi('http://cloud.test');
  try {
    await closing(w, async () => {
      await waitFor(() => getPlace(w.ctx, 'local')?.token);
      savePlace(w.ctx, 'cloud', { api: cloud.url, web: 'http://cloud.test', token: MOCK_TOKEN });
      const id = askHelper(w.api, 'start_team', { task: 'T', place: 'cloud', members: [{ label: 'Lead', tool: 'claude', model: 'claude-haiku-5-5' }] });
      assert.equal((await doneOf(w.api, id)).ok, true);
      assert.equal(w.api.state.teams.size, 0); // not on this PC
      const team = [...cloud.state.teams.values()][0];
      assert.equal(teamPlace(w.ctx, team.id), 'cloud');
      assert.equal(await main(['stop', team.id], w.ctx), 0);
      assert.ok(cloud.requests.some((r) => r.path === `/teams/${team.id}/stop`));
      assert.ok(!w.api.requests.some((r) => r.path.endsWith('/stop')));
    });
  } finally { await cloud.close(); }
});

test('start_team on ScrutifAI\'s servers with no sign-in there: a plain message that names the More computers page', async () => {
  const w = await running({ keep: true, before: asUp, env: { SCRUTIFAI_FAKE_HARNESS: 'claude' } });
  await closing(w, async () => {
    await waitFor(() => getPlace(w.ctx, 'local')?.token); // this PC's own sign-in is not the servers'
    const id = askHelper(w.api, 'start_team', { task: 'T', place: 'cloud', members: [{ label: 'Lead', tool: 'claude', model: 'claude-haiku-5-5' }] });
    assert.deepEqual(await doneOf(w.api, id), { ok: false, message: 'This PC is not connected to ScrutifAI\'s servers yet. Connect it on the More computers page, then try again.' });
    assert.equal(w.api.requests.filter((r) => r.path === '/teams').length, 0);
  });
});

// ---- Ctrl+C in the window that runs ScrutifAI -----------------------------------------------------------------------

test('closing ScrutifAI in the middle of an install ends the helper at once, and the page is told', async () => {
  let npmStarted = false;
  let npmStopped = false;
  const w = await running({ pc: { onPath: ['npm'], run: (file, _args, o) => new Promise((resolve) => {
    if (!/npm/.test(file)) return resolve({ code: 1, stdout: '', stderr: '' });
    npmStarted = true;
    const late = setTimeout(() => resolve({ code: 0, stdout: '', stderr: '' }), 9000); // an install nobody stops
    (o as { signal?: AbortSignal } | undefined)?.signal?.addEventListener('abort', () => { clearTimeout(late); npmStopped = true; resolve({ code: -1, stdout: '', stderr: '' }); });
  }) } });
  let stopped = false;
  try {
    const id = askHelper(w.api, 'install_agent', { tool: 'claude' });
    await waitFor(() => npmStarted);
    const t0 = Date.now();
    await w.stop();
    stopped = true;
    assert.ok(Date.now() - t0 < 3000, `the helper took ${Date.now() - t0} ms to end`);
    assert.equal(npmStopped, true);
    assert.deepEqual(w.api.state.local.reports.get(id)?.done, { ok: false, message: 'ScrutifAI was closed before the install finished. Start it again and press Connect.' });
  } finally { if (!stopped) await w.stop(); w.ctx.cleanup(); await w.api.close(); }
});

test('closing ScrutifAI in the middle of a sign-in wait ends the helper at once', async () => {
  const w = await running({ pc: { onPath: ['npm'], run: () => ({ code: 1, stdout: '', stderr: '' }) },
    deps: { openTerminal: () => 'window', loginPollMs: 5 }, // never a real window in a test
    before: (_api, ctx) => { plantTool(ctx, 'codex'); } });
  let stopped = false;
  try {
    const id = askHelper(w.api, 'install_agent', { tool: 'codex' });
    await waitFor(() => w.api.state.local.reports.get(id)?.progress.some((p) => /Sign in to ChatGPT/.test(p)));
    const t0 = Date.now();
    await w.stop();
    stopped = true;
    assert.ok(Date.now() - t0 < 3000, `the helper took ${Date.now() - t0} ms to end`);
    assert.match(w.api.state.local.reports.get(id)?.done?.message ?? '', /closed before the sign-in finished/);
  } finally { if (!stopped) await w.stop(); w.ctx.cleanup(); await w.api.close(); }
});


test('Ctrl+C never waits for a server that stopped answering: the helper ends at once', async () => {
  const { createServer } = await import('node:http');
  let hangAll = true;
  const claims: number[] = [];
  // Takes every call. Answers none, or only the call for this PC's sign-in (404), so the helper hangs in a claim.
  const hung = createServer((req, res) => {
    if (req.url === '/local/helper/claim') claims.push(Date.now());
    if (!hangAll && req.url === '/local/helper/token') { res.writeHead(404, { 'content-type': 'application/json' }); res.end('{"detail":"Not Found"}'); }
  });
  await new Promise<void>((r) => hung.listen(0, '127.0.0.1', r));
  const ctx = tempCtx();
  try {
    for (const all of [true, false]) { // during the first call (this PC's sign-in), then during a claim
      hangAll = all;
      const ac = new AbortController();
      const address = `http://127.0.0.1:${(hung.address() as { port: number }).port}`;
      savePlace(ctx, 'local', { api: address, web: address }); // as `up` does, so the first call is the one for this PC's sign-in
      const helper = runHelper(ctx, { api: address, token: MOCK_LOCAL_TOKEN, signal: ac.signal, pollMs: 10, keepSignIn: true });
      if (all) await new Promise((r) => setTimeout(r, 50)); else await waitFor(() => claims.length > 0);
      assert.equal(claims.length, all ? 0 : 1);
      const t0 = Date.now();
      ac.abort();
      await helper;
      assert.ok(Date.now() - t0 < 3000, `the helper took ${Date.now() - t0} ms to end`);
    }
  } finally { ctx.cleanup(); hung.closeAllConnections(); hung.close(); }
});

// ---- `scrutifai helper --api` (the helper alone) never touches the saved places -------------------------------------

const CONFIG_FILES: [string, ((api: string) => string) | null][] = [
  ['no settings file', null],
  ['an old one-place file', (api) => JSON.stringify({ api, web: 'http://localhost:5183', token: 'scr_one_place_token' })],
  ['a saved place for this same ScrutifAI, without a token', (api) => JSON.stringify({ places: { local: { api, web: api } } }, null, 2) + '\n'],
  ['a saved place for this same ScrutifAI, with a token the server refuses', (api) => JSON.stringify({ places: { local: { api, web: api, token: 'scr_revoked' } } })],
];
for (const [what, file] of CONFIG_FILES) {
  test(`scrutifai helper --api writes nothing to the settings file and asks for no sign-in of its own (${what})`, async () => {
    const api = await startMockApi();
    const ctx = tempCtx({ env: { SCRUTIFAI_LOCAL_TOKEN: MOCK_LOCAL_TOKEN } });
    const path = join(ctx.home, '.scrutifai', 'config.json');
    const before = file ? file(api.url) : null;
    if (before !== null) { mkdirSync(join(ctx.home, '.scrutifai'), { recursive: true }); writeFileSync(path, before); }
    try {
      const ac = new AbortController();
      const done = main(['helper', '--api', api.url], ctx, { signal: ac.signal });
      registerKind('test_alone', async () => 'ok');
      assert.deepEqual(await doneOf(api, askHelper(api, 'test_alone', {})), { ok: true, message: 'ok' });
      ac.abort();
      assert.equal(await done, 0);
      assert.equal(existsSync(path) ? readFileSync(path, 'utf8') : null, before);
      assert.equal(api.state.local.placeTokens, 0);
      assert.ok(!api.requests.some((r) => r.path.startsWith('/teams/')), 'no saved token is tried either');
    } finally { ctx.cleanup(); await api.close(); }
  });
}

test('`up` saves this PC\'s place before it runs the helper: a helper told to keep the sign-in makes no place of its own', async () => {
  const w = await running({ keep: true });
  await closing(w, async () => {
    registerKind('test_noplace', async () => 'ok');
    assert.deepEqual(await doneOf(w.api, askHelper(w.api, 'test_noplace', {})), { ok: true, message: 'ok' });
    assert.equal(w.api.state.local.placeTokens, 0);
    assert.ok(!existsSync(join(w.ctx.home, '.scrutifai', 'config.json')));
  });
});

test('up.ts hands the helper the job of keeping this PC\'s sign-in, the helper command does not', () => {
  const local = readFileSync(new URL('../src/local.ts', import.meta.url), 'utf8');
  assert.match(local, /runHelper\(ctx, \{ api: i\.url, token: i\.token, signal: o\.signal, keepSignIn: true \}\)/);
  const index = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
  assert.ok(!/keepSignIn/.test(index));
});
