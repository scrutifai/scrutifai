import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { endAgentsOf, parseLayout, resolveModel, runTeam, runWorker, stopTeam, isAlive, killTree } from '../src/launcher.ts';
import { memberKey } from '../src/harnesses/index.ts';
import { main } from '../src/index.ts';
import { saveConfig, savePlace, saveTeamPlace, teamPlace, upLock } from '../src/config.ts';
import { saveProvider } from '../src/agents/store.ts';
import { startMockApi, MOCK_TOKEN, type MockApi } from './mock-api.ts';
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

function setup(env: Record<string, string> = {}): Promise<{ api: MockApi; ctx: TestCtx }> {
  return startMockApi().then((api) => {
    const ctx = tempCtx({ env: { SCRUTIFAI_API: api.url, SCRUTIFAI_WEB: 'http://web.test', SCRUTIFAI_FAKE_HARNESS: '1',
      SCRUTIFAI_FAKE_AGENT_MS: '60000', ...env } });
    saveConfig(ctx, { api: api.url, web: 'http://web.test', token: MOCK_TOKEN });
    return { api, ctx };
  });
}
const agentPosts = (api: MockApi, label: string) => api.requests.filter((r) => r.path.endsWith('/agents') && r.body.label === label && !r.body.activity);
const beats = (api: MockApi, label: string) => api.requests.filter((r) => r.path.endsWith('/agents') && r.body.label === label && r.body.activity === 'thinking');
const logLines = (dir: string, key: string) => {
  const p = join(dir, `${key}.jsonl`);
  return existsSync(p) ? readFileSync(p, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
};

test('team: Lead first, then each accepted worker gets its agent exactly once, exit when the team stops', async () => {
  const { api, ctx } = await setup();
  try {
    const done = runTeam(ctx, { task: 'Find UK grants for a robotics startup', pollMs: 20 });
    await waitFor(() => agentPosts(api, 'Lead').length > 0);
    const create = api.requests.find((r) => r.method === 'POST' && r.path === '/teams')!;
    assert.equal(create.body.workers, 0);
    assert.equal(create.body.task, 'Find UK grants for a robotics startup');
    assert.equal(create.body.lead_model, 'claude-opus-5-5'); // so the Lead's tag shows its model
    assert.deepEqual(create.body.models.map((m: any) => m.id), ['claude-opus-5-5', 'claude-opus-5-6', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2']);
    const team = [...api.state.teams.values()][0];
    // the watch link is the first thing printed, and opened
    assert.match(ctx.lines.find((l) => l.trim())!, new RegExp(`Watch your team: http://web.test/teams/${team.id}`));
    assert.deepEqual(ctx.opened, [`http://web.test/teams/${team.id}`]);
    // with the model it really runs, so the Lead's tag shows it
    assert.deepEqual(agentPosts(api, 'Lead')[0].body, { label: 'Lead', state: 'started', detail: null,
      model: { id: 'claude-opus-5-5', name: 'Opus 5.5', harness: 'claude' } });

    const logDir = join(ctx.cwd, '.scrutifai', `team-${team.id}`);
    const lead = await waitFor(() => logLines(logDir, 'lead')[0]);
    assert.ok(lead.args.includes('claude-opus-5-5'));
    assert.match(lead.prompt, /You are Lead/);
    assert.match(lead.prompt, /Find UK grants/);
    const leadCfg = JSON.parse(readFileSync(join(ctx.home, '.scrutifai', 'teams', team.id, 'mcp-lead.json'), 'utf8'));
    assert.equal(leadCfg.mcpServers['scrutifai-team'].headers['X-ScrutifAI-Member'], team.members[0].run_id);
    assert.equal(leadCfg.mcpServers['scrutifai-team'].url, 'http://web.test/mcp'); // the web address, as OAuth names it

    // the owner presses Start workers: a new member appears, running, with its model and task
    team.members.push({ label: 'W1', role: 'worker', run_id: 'run-w1', status: 'running', model: 'claude-sonnet-5-5',
      task: 'List ten grants with deadlines', agent: { state: 'none', detail: null } });
    await waitFor(() => agentPosts(api, 'W1').length > 0);
    const w1 = await waitFor(() => logLines(logDir, 'w1')[0]);
    assert.ok(w1.args.includes('claude-sonnet-5-5'));
    assert.match(w1.prompt, /List ten grants with deadlines/);
    assert.doesNotMatch(w1.prompt, /has not given you a task yet/);
    // a worker that started with the team has no task: it waits for the Lead and reads the brief as background only
    team.members.push({ label: 'W3', role: 'worker', run_id: 'run-w3', status: 'running', model: 'claude-sonnet-5-5',
      task: null, agent: { state: 'none', detail: null } });
    const w3 = await waitFor(() => logLines(logDir, 'w3')[0]);
    assert.match(w3.prompt, /has not given you a task yet\. Do not start any work\./);
    assert.match(w3.prompt, /For background only[^\n]*\n\nFind UK grants/);
    // several more polls: still one start
    const polls = api.requests.filter((r) => r.method === 'GET').length;
    await waitFor(() => api.requests.filter((r) => r.method === 'GET').length > polls + 5);
    assert.equal(agentPosts(api, 'W1').length, 1);
    assert.equal(logLines(logDir, 'w1').length, 1);

    // the agents' logs moved: one "thinking" report each, then at most one per 20 s however often the log grows
    await waitFor(() => beats(api, 'Lead').length > 0 && beats(api, 'W1').length > 0);
    assert.deepEqual(beats(api, 'W1')[0].body, { label: 'W1', state: 'started', activity: 'thinking' });
    for (let i = 0; i < 3; i++) {
      appendFileSync(join(logDir, 'lead.jsonl'), '{"type":"thinking"}\n');
      const n = api.requests.filter((r) => r.method === 'GET').length;
      await waitFor(() => api.requests.filter((r) => r.method === 'GET').length > n + 2);
    }
    assert.equal(beats(api, 'Lead').length, 1);

    // a worker whose model the team lists but this computer does not have: reported as failed, nothing started
    team.models.push({ id: 'gpt-x', name: 'GPT X', harness: 'codex' });
    team.members.push({ label: 'W2', role: 'worker', run_id: 'run-w2', status: 'running', model: 'gpt-x',
      task: 'x', agent: { state: 'none', detail: null } });
    await waitFor(() => agentPosts(api, 'W2').length > 0);
    assert.equal(agentPosts(api, 'W2')[0].body.state, 'failed');
    assert.match(agentPosts(api, 'W2')[0].body.detail, /gpt-x/);

    const pids = JSON.parse(readFileSync(join(ctx.home, '.scrutifai', 'teams', team.id, 'pids.json'), 'utf8'));
    const agentPids = pids.filter((p: any) => p.label !== 'launcher').map((p: any) => p.pid);
    assert.equal(agentPids.length, 3);
    assert.ok(agentPids.every(isAlive));

    team.stopped_at = new Date().toISOString();
    assert.equal(await done, 0);
    await waitFor(() => agentPids.every((p: number) => !isAlive(p)));
  } finally { ctx.cleanup(); await api.close(); }
});

test('team --no-agents: writes configs, prompts and the launch line, starts nothing', async () => {
  const { api, ctx } = await setup();
  try {
    assert.equal(await runTeam(ctx, { task: 'T', noAgents: true, workers: 1, pollMs: 20 }), 0);
    const team = [...api.state.teams.values()][0];
    assert.equal(api.requests.find((r) => r.path === '/teams')!.body.workers, 1);
    assert.equal(api.requests.filter((r) => r.path.endsWith('/agents')).length, 0);
    const priv = join(ctx.home, '.scrutifai', 'teams', team.id);
    assert.deepEqual(readdirSync(priv).sort(), ['launch-lead.txt', 'launch-w1.txt', 'mcp-lead.json', 'mcp-w1.json', 'place', 'prompt-lead.md', 'prompt-w1.md']);
    assert.match(readFileSync(join(priv, 'launch-w1.txt'), 'utf8'), /^claude -p --model claude-opus-5-5/);
    assert.ok(!readFileSync(join(priv, 'launch-lead.txt'), 'utf8').includes(MOCK_TOKEN));
  } finally { ctx.cleanup(); await api.close(); }
});

test('tree: a sub-Lead starts with the sublead prompt in its channel, its worker with the worker prompt naming its sub-Lead', async () => {
  const { api, ctx } = await setup();
  try {
    const done = runTeam(ctx, { task: 'Build a car model', pollMs: 20 });
    await waitFor(() => agentPosts(api, 'Lead').length > 0);
    const team = [...api.state.teams.values()][0];
    const logDir = join(ctx.cwd, '.scrutifai', `team-${team.id}`);
    team.members.push({ label: 'L1', role: 'sublead', run_id: 'run-l1', status: 'running', model: 'claude-sonnet-5-5',
      task: 'Body team: shell and doors', agent: { state: 'none', detail: null } });
    team.members.push({ label: 'L1·W1', role: 'worker', run_id: 'run-l1w1', status: 'running', model: 'claude-haiku-5-5',
      task: 'Front bumper', agent: { state: 'none', detail: null } });
    const l1 = await waitFor(() => logLines(logDir, 'l1')[0]);
    assert.ok(l1.args.includes('claude-sonnet-5-5'));
    assert.match(l1.prompt, /Your role: sub-Lead L1/);
    assert.match(l1.prompt, /Body team: shell and doors/);
    assert.match(l1.prompt, /Your group's channel is #L1/);
    assert.doesNotMatch(l1.prompt, /\{\{[A-Z_]+\}\}/);
    const w = await waitFor(() => logLines(logDir, 'l1-w1')[0]);
    assert.match(w.prompt, /Your role: worker L1·W1/);
    assert.match(w.prompt, /your Lead is the sub-Lead L1/);
    assert.match(w.prompt, /Your channel is #L1/);
    const cfg = JSON.parse(readFileSync(join(ctx.home, '.scrutifai', 'teams', team.id, 'mcp-l1-w1.json'), 'utf8'));
    assert.equal(cfg.mcpServers['scrutifai-team'].headers['X-ScrutifAI-Member'], 'run-l1w1');
    const lead = await waitFor(() => logLines(logDir, 'lead')[0]);
    assert.match(lead.prompt, /The owner named no layout/);
    assert.match(lead.prompt, /Auto start is off: workers start only when the owner presses \*\*Start workers\*\*/);
    assert.match(l1.prompt, /Auto start is off/);
    team.stopped_at = new Date().toISOString();
    assert.equal(await done, 0);
  } finally { ctx.cleanup(); await api.close(); }
});

test('team --layout 3x3 sends the layout, with --gpu inside it', async () => {
  const { api, ctx } = await setup();
  try {
    assert.equal(await main(['team', 'Car', '--layout', '3x3', '--gpu', '--no-agents'], ctx), 0);
    assert.deepEqual(api.requests.find((r) => r.path === '/teams')!.body.layout, { sub_leads: 3, workers_each: 3, lead_workers: 0, gpu: true });
    assert.equal(await main(['team', 'Car', '--layout', '4x1', '--no-agents'], ctx), 1);
    assert.deepEqual(parseLayout('2x2+1'), { sub_leads: 2, workers_each: 2, lead_workers: 1 });
    assert.equal(memberKey('L1·W2'), 'l1-w2');
  } finally { ctx.cleanup(); await api.close(); }
});

test('team --layout 2x1x2x3+1 sends the experimental third level: group Leads and their workers', async () => {
  const { api, ctx } = await setup();
  try {
    assert.deepEqual(parseLayout('3x3x3x3+3'), { sub_leads: 3, workers_each: 3, lead_workers: 3, group_leads: 3, group_workers: 3 });
    assert.deepEqual(parseLayout('1x0x2x2'), { sub_leads: 1, workers_each: 0, lead_workers: 0, group_leads: 2, group_workers: 2 });
    // no group Leads asked for: the shape is the ordinary one, so the server reads it as it always did
    assert.deepEqual(parseLayout('2x2x0x0+1'), { sub_leads: 2, workers_each: 2, lead_workers: 1 });
    assert.throws(() => parseLayout('2x2x4x1'), /0 to 3/);
    assert.throws(() => parseLayout('2x2x1'), /--layout is/);
    assert.throws(() => parseLayout('0x0x2x2'), /group Leads need at least 1 sub-Lead/);
    assert.throws(() => parseLayout('1x1x0x2'), /workers of a group Lead need at least 1 group Lead/);
    assert.equal(await main(['team', 'Car', '--layout', '2x1x2x3+1', '--no-agents'], ctx), 0);
    assert.deepEqual(api.requests.find((r) => r.path === '/teams')!.body.layout,
      { sub_leads: 2, workers_each: 1, lead_workers: 1, group_leads: 2, group_workers: 3, gpu: false });
    assert.equal(memberKey('L1·G2·W3'), 'l1-g2-w3');
  } finally { ctx.cleanup(); await api.close(); }
});

test('tree: a group Lead starts with the sublead prompt one level down, its worker names its group Lead', async () => {
  const { api, ctx } = await setup();
  try {
    const done = runTeam(ctx, { task: 'Build a car model', pollMs: 20,
      layout: { sub_leads: 1, workers_each: 1, lead_workers: 0, group_leads: 2, group_workers: 2 }, autoStart: false });
    await waitFor(() => agentPosts(api, 'Lead').length > 0);
    const team = [...api.state.teams.values()][0];
    const logDir = join(ctx.cwd, '.scrutifai', `team-${team.id}`);
    const add = (label: string, role: string, task: string) => team.members.push({ label, role, run_id: `run-${memberKey(label)}`,
      status: 'running', model: 'claude-haiku-5-5', task, agent: { state: 'none', detail: null } });
    add('L1', 'sublead', 'Body team: shell and doors');
    add('L1·G1', 'sublead', 'Doors group: four doors');
    add('L1·G1·W1', 'worker', 'Front left door');
    const lead = await waitFor(() => logLines(logDir, 'lead')[0]);
    assert.match(lead.prompt, /each sub-Lead may also propose up to 3 group Leads/);
    assert.doesNotMatch(lead.prompt, /at most 4 computers/);
    const l1 = await waitFor(() => logLines(logDir, 'l1')[0]);
    assert.match(l1.prompt, /Your role: sub-Lead L1/);
    assert.match(l1.prompt, /under the main Lead/);
    assert.match(l1.prompt, /you may propose\s+group Leads/);
    assert.match(l1.prompt, /L1·G1, L1·G2, L1·G3/);
    const g1 = await waitFor(() => logLines(logDir, 'l1-g1')[0]);
    assert.match(g1.prompt, /Your role: group Lead L1·G1/);
    assert.match(g1.prompt, /under the sub-Lead L1\./);
    assert.match(g1.prompt, /Your group's channel is #L1·G1/);
    assert.match(g1.prompt, /You are also in #L1 with the sub-Lead L1/);
    assert.match(g1.prompt, /Doors group: four doors/);
    assert.match(g1.prompt, /team_send to L1,/);
    assert.match(g1.prompt, /team_post with channel #L1\./);
    assert.doesNotMatch(g1.prompt, /the main Lead's proposal|team_send to Lead|propose\s+group Leads/);
    assert.doesNotMatch(g1.prompt, /\{\{[A-Z_]+\}\}/);
    const w = await waitFor(() => logLines(logDir, 'l1-g1-w1')[0]);
    assert.match(w.prompt, /Your role: worker L1·G1·W1/);
    assert.match(w.prompt, /your Lead is the group Lead L1·G1, not the main Lead/);
    assert.match(w.prompt, /Your channel is #L1·G1/);
    assert.match(w.prompt, /team_send to L1·G1\)/);
    const cfg = JSON.parse(readFileSync(join(ctx.home, '.scrutifai', 'teams', team.id, 'mcp-l1-g1-w1.json'), 'utf8'));
    assert.equal(cfg.mcpServers['scrutifai-team'].headers['X-ScrutifAI-Member'], 'run-l1-g1-w1');
    team.stopped_at = new Date().toISOString();
    assert.equal(await done, 0);
  } finally { ctx.cleanup(); await api.close(); }
});

test('tree: a team without the experimental choice says nothing of group Leads', async () => {
  const { api, ctx } = await setup();
  try {
    const done = runTeam(ctx, { task: 'Build a car model', pollMs: 20, layout: { sub_leads: 1, workers_each: 1, lead_workers: 0 } });
    await waitFor(() => agentPosts(api, 'Lead').length > 0);
    const team = [...api.state.teams.values()][0];
    const logDir = join(ctx.cwd, '.scrutifai', `team-${team.id}`);
    team.members.push({ label: 'L1', role: 'sublead', run_id: 'run-l1', status: 'running', model: 'claude-sonnet-5-5',
      task: 'Body team', agent: { state: 'none', detail: null } });
    const lead = await waitFor(() => logLines(logDir, 'lead')[0]);
    const l1 = await waitFor(() => logLines(logDir, 'l1')[0]);
    for (const p of [lead.prompt, l1.prompt]) {
      assert.doesNotMatch(p, /group Lead/);
      assert.doesNotMatch(p, /at most 4 computers/);
      assert.doesNotMatch(p, /\{\{[A-Z_]+\}\}/);
    }
    assert.match(lead.prompt, /at most 3 sub-Leads and 3 workers of your own \(6 when the owner asks for more\)/);
    team.stopped_at = new Date().toISOString();
    assert.equal(await done, 0);
  } finally { ctx.cleanup(); await api.close(); }
});

for (const autoStart of [true, false]) {
  test(`the Lead's and sub-Leads' prompts say auto start is ${autoStart ? 'on' : 'off'}`, async () => {
    const { api, ctx } = await setup();
    try {
      const done = runTeam(ctx, { task: 'Build a car model', pollMs: 20, layout: { sub_leads: 2, workers_each: 3, lead_workers: 0 }, autoStart });
      await waitFor(() => agentPosts(api, 'Lead').length > 0);
      const team = [...api.state.teams.values()][0];
      const logDir = join(ctx.cwd, '.scrutifai', `team-${team.id}`);
      team.members.push({ label: 'L1', role: 'sublead', run_id: 'run-l1', status: 'running', model: 'claude-sonnet-5-5',
        task: 'Body team', agent: { state: 'none', detail: null } });
      const lead = await waitFor(() => logLines(logDir, 'lead')[0]);
      const l1 = await waitFor(() => logLines(logDir, 'l1')[0]);
      for (const p of [lead.prompt, l1.prompt]) {
        if (autoStart) {
          assert.match(p, /Auto start is on/);
          assert.match(p, /fits that set-up .* starts by itself/);
          assert.match(p, /automatic reply/);
        } else {
          assert.match(p, /Auto start is off: workers start only when the owner presses \*\*Start workers\*\*/);
        }
        assert.doesNotMatch(p, /\{\{[A-Z_]+\}\}/);
      }
      team.stopped_at = new Date().toISOString();
      assert.equal(await done, 0);
    } finally { ctx.cleanup(); await api.close(); }
  });
}

test('team --layout turns auto start on, --no-auto-start keeps it off, no layout sends neither', async () => {
  const { api, ctx } = await setup();
  try {
    const bodies = () => api.requests.filter((r) => r.path === '/teams' && r.method === 'POST').map((r) => r.body);
    assert.equal(await main(['team', 'Car', '--layout', '2x3', '--gpu', '--no-agents'], ctx), 0);
    assert.equal(bodies().at(-1).auto_start, true);
    assert.match(ctx.lines.join('\n'), /Auto start is on/);
    assert.equal(await main(['team', 'Car', '--layout', '2x3', '--no-auto-start', '--no-agents'], ctx), 0);
    assert.equal(bodies().at(-1).auto_start, false);
    assert.equal(await main(['team', 'Car', '--no-agents'], ctx), 0);
    assert.equal('auto_start' in bodies().at(-1), false);
    const before = bodies().length;
    assert.equal(await main(['team', 'Car', '--no-auto-start', '--no-agents'], ctx), 1);
    assert.match(ctx.lines.join('\n'), /--no-auto-start needs --layout/);
    assert.equal(bodies().length, before); // no team made
  } finally { ctx.cleanup(); await api.close(); }
});

const helperPosts = (api: MockApi, label: string) => api.requests.filter((r) => r.path.endsWith('/agents') && r.body.label === label && 'helpers' in r.body);
const taskLine = (subtype: string, id: string, more: Record<string, unknown> = {}) => JSON.stringify({ type: 'system', subtype, task_id: id, ...more }) + '\n';

test('team --subagents sends the switch, with or without a layout, and nothing without it', async () => {
  const { api, ctx } = await setup();
  try {
    const bodies = () => api.requests.filter((r) => r.path === '/teams' && r.method === 'POST').map((r) => r.body);
    assert.equal(await main(['team', 'Car', '--subagents', '--no-agents'], ctx), 0);
    assert.equal(bodies().at(-1).subagents, true);
    assert.equal('layout' in bodies().at(-1), false);
    assert.equal(await main(['team', 'Car', '--layout', '2x3', '--subagents', '--no-agents'], ctx), 0);
    assert.equal(bodies().at(-1).subagents, true);
    assert.equal(await main(['team', 'Car', '--no-agents'], ctx), 0);
    assert.equal('subagents' in bodies().at(-1), false);
  } finally { ctx.cleanup(); await api.close(); }
});

test('a team with subagents on: a Claude Code member gets the helper type, the hooks and rule 7; a team without gets none', async () => {
  const { api, ctx } = await setup();
  try {
    assert.equal(await runTeam(ctx, { task: 'T', noAgents: true, workers: 1, subagents: true, pollMs: 20 }), 0);
    assert.equal(await runTeam(ctx, { task: 'T', noAgents: true, workers: 1, pollMs: 20 }), 0);
    const [on, off] = [...api.state.teams.values()];
    const privOn = join(ctx.home, '.scrutifai', 'teams', on.id);
    assert.deepEqual(readdirSync(privOn).sort(), ['agents-lead.json', 'agents-w1.json', 'launch-lead.txt', 'launch-w1.txt', 'mcp-lead.json',
      'mcp-w1.json', 'place', 'prompt-lead.md', 'prompt-w1.md', 'settings-lead.json', 'settings-w1.json']);
    const helper = JSON.parse(readFileSync(join(privOn, 'agents-w1.json'), 'utf8')).helper;
    assert.equal(helper.mcpServers[0]['scrutifai-helper'].headers['X-ScrutifAI-Member'], on.members[1].run_id);
    assert.equal(helper.mcpServers[0]['scrutifai-helper'].headers['X-ScrutifAI-Helper'], '1');
    const launch = readFileSync(join(privOn, 'launch-w1.txt'), 'utf8');
    assert.match(launch, /--agents /);
    assert.ok(!launch.includes(MOCK_TOKEN));
    for (const key of ['lead', 'w1']) {
      const prompt = readFileSync(join(privOn, `prompt-${key}.md`), 'utf8');
      assert.match(prompt, /^7\. You may start up to 2 subagents at a time with the Agent tool, type `helper`\./m);
      assert.ok(!prompt.includes('{{HELPERS}}'));
    }
    const privOff = join(ctx.home, '.scrutifai', 'teams', off.id);
    assert.ok(!readdirSync(privOff).some((f) => f.startsWith('agents-') || f.startsWith('settings-')));
    const plain = readFileSync(join(privOff, 'prompt-w1.md'), 'utf8');
    assert.ok(!plain.includes('subagent') && !plain.includes('{{HELPERS}}'));
  } finally { ctx.cleanup(); await api.close(); }
});

test('the launcher reports an agent\'s running subagents from its log, and that they ended', async () => {
  const { api, ctx } = await setup();
  try {
    const done = runTeam(ctx, { task: 'Find UK grants', subagents: true, pollMs: 20 });
    await waitFor(() => agentPosts(api, 'Lead').length > 0);
    const team = [...api.state.teams.values()][0];
    const log = join(ctx.cwd, '.scrutifai', `team-${team.id}`, 'lead.jsonl');
    await waitFor(() => beats(api, 'Lead').length > 0);
    assert.equal(helperPosts(api, 'Lead').length, 0); // no subagent yet: the report is as it always was

    appendFileSync(log, taskLine('task_started', 'a1', { task_type: 'local_agent', subagent_type: 'helper', description: 'helper one' }));
    await waitFor(() => helperPosts(api, 'Lead').length > 0);
    assert.deepEqual(helperPosts(api, 'Lead')[0].body, { label: 'Lead', state: 'started', activity: 'thinking', helpers: [{ n: 1, text: 'helper one' }] });
    appendFileSync(log, taskLine('task_started', 'a2', { task_type: 'local_agent', subagent_type: 'helper', description: 'helper two' }));
    await waitFor(() => helperPosts(api, 'Lead').at(-1)!.body.helpers.length === 2);

    appendFileSync(log, taskLine('task_notification', 'a1', { status: 'completed' }));
    await waitFor(() => helperPosts(api, 'Lead').at(-1)!.body.helpers.length === 1);
    assert.deepEqual(helperPosts(api, 'Lead').at(-1)!.body.helpers, [{ n: 2, text: 'helper two' }]);

    // the log was replaced by a shorter one: nothing of the old one is running any more
    writeFileSync(log, '');
    await waitFor(() => helperPosts(api, 'Lead').at(-1)!.body.helpers.length === 0);
    const n = helperPosts(api, 'Lead').length;
    const polls = api.requests.filter((r) => r.method === 'GET').length;
    await waitFor(() => api.requests.filter((r) => r.method === 'GET').length > polls + 5);
    assert.equal(helperPosts(api, 'Lead').length, n); // an empty list is said once

    team.stopped_at = new Date().toISOString();
    assert.equal(await done, 0);
  } finally { ctx.cleanup(); await api.close(); }
});

test('a subagent that was stopped gives its place back: the launcher removes the file the limit hook counts', async () => {
  const { api, ctx } = await setup();
  try {
    const done = runTeam(ctx, { task: 'Find UK grants', subagents: true, pollMs: 20 });
    await waitFor(() => agentPosts(api, 'Lead').length > 0);
    const team = [...api.state.teams.values()][0];
    const log = join(ctx.cwd, '.scrutifai', `team-${team.id}`, 'lead.jsonl');
    const slots = join(ctx.home, '.scrutifai', 'teams', team.id, 'helpers-lead');
    await waitFor(() => beats(api, 'Lead').length > 0);
    // As the hook leaves them when a subagent starts. Claude Code runs no stop hook for one that was stopped
    // (live 2026-12-31, Claude Code 2.1.355), so its file would count as running for two hours.
    mkdirSync(slots, { recursive: true });
    for (const id of ['a1', 'a2']) writeFileSync(join(slots, id), '');
    appendFileSync(log, taskLine('task_started', 'a1', { task_type: 'local_agent', subagent_type: 'helper', description: 'one' })
      + taskLine('task_started', 'a2', { task_type: 'local_agent', subagent_type: 'helper', description: 'two' }));
    await waitFor(() => helperPosts(api, 'Lead').at(-1)?.body.helpers.length === 2);
    assert.deepEqual(readdirSync(slots).sort(), ['a1', 'a2']);

    appendFileSync(log, taskLine('task_updated', 'a1', { patch: { status: 'killed', end_time: 1 } }) + taskLine('task_notification', 'a1', { status: 'stopped' }));
    await waitFor(() => !existsSync(join(slots, 'a1')));
    assert.deepEqual(readdirSync(slots), ['a2']); // the one that still runs keeps its place

    team.stopped_at = new Date().toISOString();
    assert.equal(await done, 0);
  } finally { ctx.cleanup(); await api.close(); }
});

test('an agent that stops with an error while its subagents are listed stays reported as failed', async () => {
  const { api, ctx } = await setup({ SCRUTIFAI_FAKE_AGENT_MS: '1500', SCRUTIFAI_FAKE_AGENT_EXIT: '3' });
  try {
    const done = runTeam(ctx, { task: 'Find UK grants', subagents: true, pollMs: 20 });
    await waitFor(() => agentPosts(api, 'Lead').length > 0);
    const team = [...api.state.teams.values()][0];
    appendFileSync(join(ctx.cwd, '.scrutifai', `team-${team.id}`, 'lead.jsonl'), taskLine('task_started', 'a1', { task_type: 'local_agent', description: 'helper one' }));
    await waitFor(() => helperPosts(api, 'Lead').length > 0);
    // what the agent's tool wrote before it stopped: an error that starting again does not cure
    appendFileSync(join(ctx.cwd, '.scrutifai', `team-${team.id}`, 'lead.err.log'), 'usage limit reached\n');
    const all = () => api.requests.filter((r) => r.path.endsWith('/agents') && r.body.label === 'Lead');
    await waitFor(() => all().some((r) => r.body.state === 'failed'));
    const polls = api.requests.filter((r) => r.method === 'GET').length;
    await waitFor(() => api.requests.filter((r) => r.method === 'GET').length > polls + 5);
    // ScrutifAI clears the list itself when an agent is reported failed: a later "started" would hide the failure
    assert.equal(all().at(-1)!.body.state, 'failed');
    team.stopped_at = new Date().toISOString();
    assert.equal(await done, 0);
  } finally { ctx.cleanup(); await api.close(); }
});

test('an agent that ends by itself while its subagents are listed: the list is cleared once, with no Thinking', async () => {
  const { api, ctx } = await setup({ SCRUTIFAI_FAKE_AGENT_MS: '1500' });
  try {
    const done = runTeam(ctx, { task: 'Find UK grants', subagents: true, pollMs: 20 });
    await waitFor(() => agentPosts(api, 'Lead').length > 0);
    const team = [...api.state.teams.values()][0];
    appendFileSync(join(ctx.cwd, '.scrutifai', `team-${team.id}`, 'lead.jsonl'), taskLine('task_started', 'a1', { task_type: 'local_agent', description: 'helper one' }));
    await waitFor(() => helperPosts(api, 'Lead').length > 0);
    await waitFor(() => helperPosts(api, 'Lead').at(-1)!.body.helpers.length === 0, 5000);
    assert.deepEqual(helperPosts(api, 'Lead').at(-1)!.body, { label: 'Lead', state: 'started', helpers: [] });
    const n = helperPosts(api, 'Lead').length;
    const polls = api.requests.filter((r) => r.method === 'GET').length;
    await waitFor(() => api.requests.filter((r) => r.method === 'GET').length > polls + 5);
    assert.equal(helperPosts(api, 'Lead').length, n);
    team.stopped_at = new Date().toISOString();
    assert.equal(await done, 0);
  } finally { ctx.cleanup(); await api.close(); }
});

test('the launcher never reports more subagents than ScrutifAI takes', async () => {
  const { api, ctx } = await setup();
  try {
    const done = runTeam(ctx, { task: 'Find UK grants', subagents: true, pollMs: 20 });
    await waitFor(() => agentPosts(api, 'Lead').length > 0);
    const team = [...api.state.teams.values()][0];
    let lines = '';
    for (let i = 1; i <= 10; i++) lines += taskLine('task_started', `t${i}`, { task_type: 'local_agent', description: 'y'.repeat(3000) });
    appendFileSync(join(ctx.cwd, '.scrutifai', `team-${team.id}`, 'lead.jsonl'), lines);
    await waitFor(() => helperPosts(api, 'Lead').length > 0);
    for (const post of helperPosts(api, 'Lead')) {
      assert.ok(post.body.helpers.length <= 8);
      for (const h of post.body.helpers) assert.ok(h.n <= 8 && h.text.length <= 200);
    }
    assert.equal(helperPosts(api, 'Lead').at(-1)!.body.helpers.length, 8);
    team.stopped_at = new Date().toISOString();
    assert.equal(await done, 0);
  } finally { ctx.cleanup(); await api.close(); }
});

test('subagent lines that were in the log before the agent started are not read', async () => {
  const { api, ctx } = await setup();
  try {
    // The mock gives its first team this id; the launcher adds to an agent's log, it never empties it.
    const logDir = join(ctx.cwd, '.scrutifai', 'team-00000000-0000-4000-8000-000000000001');
    mkdirSync(logDir, { recursive: true });
    writeFileSync(join(logDir, 'lead.jsonl'), taskLine('task_started', 'old', { task_type: 'local_agent', description: 'from the last start' }));
    const done = runTeam(ctx, { task: 'Find UK grants', subagents: true, pollMs: 20 });
    await waitFor(() => beats(api, 'Lead').length > 0);
    const team = [...api.state.teams.values()][0];
    assert.equal(team.id, '00000000-0000-4000-8000-000000000001');
    appendFileSync(join(logDir, 'lead.jsonl'), taskLine('task_started', 'new', { task_type: 'local_agent', description: 'this start' }));
    await waitFor(() => helperPosts(api, 'Lead').length > 0);
    assert.deepEqual(helperPosts(api, 'Lead')[0].body.helpers, [{ n: 1, text: 'this start' }]);
    team.stopped_at = new Date().toISOString();
    assert.equal(await done, 0);
  } finally { ctx.cleanup(); await api.close(); }
});

test('team --gpu asks for a GPU for W1 of the workers up front, and sends nothing without it', async () => {
  const { api, ctx } = await setup();
  try {
    assert.equal(await main(['team', 'Render the scene', '--workers', '1', '--gpu', '--no-agents'], ctx), 0);
    assert.equal(api.requests.find((r) => r.path === '/teams')!.body.gpu, true);
    assert.equal(await runTeam(ctx, { task: 'T', noAgents: true, pollMs: 20 }), 0);
    assert.equal(api.requests.filter((r) => r.path === '/teams' && r.method === 'POST')[1].body.gpu, undefined);
  } finally { ctx.cleanup(); await api.close(); }
});

test('team --attach: never starts the Lead (the caller is the Lead), starts the workers', async () => {
  const { api, ctx } = await setup();
  try {
    await fetch(`${api.url}/teams`, { method: 'POST', headers: { authorization: `Bearer ${MOCK_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Mine', workers: 0 }) });
    const team = [...api.state.teams.values()][0];
    team.members[0].status = 'running';
    team.members.push({ label: 'W1', role: 'worker', run_id: 'run-w1', status: 'running', model: 'claude-haiku-5-5', task: 'do it',
      agent: { state: 'none', detail: null } });
    const done = runTeam(ctx, { attach: team.id, pollMs: 20 });
    await waitFor(() => agentPosts(api, 'W1').length > 0);
    assert.equal(agentPosts(api, 'Lead').length, 0);
    assert.equal(api.requests.filter((r) => r.method === 'POST' && r.path === '/teams').length, 1);
    team.stopped_at = new Date().toISOString();
    assert.equal(await done, 0);
  } finally { ctx.cleanup(); await api.close(); }
});

// A team made over MCP (start_team) has no models: the server records the caller's tool (claude, codex, gemini) as the
// Lead's model, and its Lead names models freely or not at all. The launcher runs a worker with no model on the Lead's
// tool, resolves a named model here or says why it cannot, and reports the model it runs so the tag shows it.
async function hostedTeam(api: MockApi, leadTool: string | null, workers: [string, string | null][]) {
  await fetch(`${api.url}/teams`, { method: 'POST', headers: { authorization: `Bearer ${MOCK_TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Hosted', workers: 0, models: [] }) });
  const team = [...api.state.teams.values()][0];
  team.members[0].status = 'running';
  team.members[0].model = leadTool;
  for (const [label, model] of workers) {
    team.members.push({ label, role: 'worker', run_id: `run-${label}`, status: 'running', model, task: 'do it', agent: { state: 'none', detail: null } });
  }
  return team;
}

test('team --attach, Codex-only computer: a worker with no model runs Codex and says so; a Claude model fails with the reason', async () => {
  const { api, ctx } = await setup({ SCRUTIFAI_FAKE_HARNESS: 'codex' });
  try {
    const team = await hostedTeam(api, 'codex', [['W1', null], ['L1', 'claude-sonnet-5-5']]);
    const done = runTeam(ctx, { attach: team.id, pollMs: 20 });
    await waitFor(() => agentPosts(api, 'W1').length > 0 && agentPosts(api, 'L1').length > 0);
    const [w1] = agentPosts(api, 'W1');
    assert.equal(w1.body.state, 'started');
    assert.deepEqual(w1.body.model, { id: 'codex', name: 'Codex (default model)', harness: 'codex' });
    assert.equal(team.members.find((m) => m.label === 'W1')!.model, 'codex');
    const [l1] = agentPosts(api, 'L1');
    assert.equal(l1.body.state, 'failed'); // never Codex in place of the Sonnet the owner approved
    assert.match(l1.body.detail, /claude-sonnet-5-5 is not connected on the launcher's computer \(connected: codex\)/);
    team.stopped_at = new Date().toISOString();
    assert.equal(await done, 0);
  } finally { ctx.cleanup(); await api.close(); }
});

test('team --attach, Claude Code and Codex on one computer: a Codex Lead\'s workers run Codex unless one names a Claude model', async () => {
  const { api, ctx } = await setup({ SCRUTIFAI_FAKE_HARNESS: 'claude,codex' });
  try {
    const team = await hostedTeam(api, 'codex', [['W1', null], ['W2', 'sonnet'], ['W3', 'gpt-5']]);
    const done = runTeam(ctx, { attach: team.id, pollMs: 20 });
    await waitFor(() => ['W1', 'W2', 'W3'].every((l) => agentPosts(api, l).length > 0));
    assert.equal(agentPosts(api, 'W1')[0].body.model.id, 'codex');
    assert.equal(agentPosts(api, 'W2')[0].body.model.id, 'claude-sonnet-5-5'); // "sonnet" is one model here
    assert.equal(agentPosts(api, 'W3')[0].body.state, 'failed');
    assert.match(agentPosts(api, 'W3')[0].body.detail, /gpt-5 is not connected/);
    team.stopped_at = new Date().toISOString();
    assert.equal(await done, 0);
  } finally { ctx.cleanup(); await api.close(); }
});

test('team --attach, two tools and no word on the Lead\'s tool: a worker with no model fails and names --model', async () => {
  const { api, ctx } = await setup({ SCRUTIFAI_FAKE_HARNESS: 'claude,codex' });
  try {
    const team = await hostedTeam(api, null, [['W1', null]]);
    const done = runTeam(ctx, { attach: team.id, pollMs: 20 });
    await waitFor(() => agentPosts(api, 'W1').length > 0);
    assert.equal(agentPosts(api, 'W1')[0].body.state, 'failed');
    assert.match(agentPosts(api, 'W1')[0].body.detail, /--model/);
    team.stopped_at = new Date().toISOString();
    assert.equal(await done, 0);
  } finally { ctx.cleanup(); await api.close(); }
});

test('resolveModel: exact id or name, or one family word of letters; never a near miss', () => {
  const models = [
    { id: 'claude-opus-5-5', name: 'Opus 5.5', harness: 'claude' }, { id: 'claude-sonnet-5-5', name: 'Sonnet 5.5', harness: 'claude' },
    { id: 'gpt-5-codex', name: 'gpt-5-codex (Codex)', harness: 'codex' },
  ];
  assert.equal(resolveModel('claude-sonnet-5-5', models)?.id, 'claude-sonnet-5-5');
  assert.equal(resolveModel('Sonnet 5.5', models)?.id, 'claude-sonnet-5-5');
  assert.equal(resolveModel('SONNET', models)?.id, 'claude-sonnet-5-5');
  assert.equal(resolveModel('codex', models)?.id, 'gpt-5-codex');
  assert.equal(resolveModel('claude', models), undefined); // two models
  assert.equal(resolveModel('gpt-5', models), undefined); // not gpt-5-codex
  assert.equal(resolveModel('sonnet-4', models), undefined);
  assert.equal(resolveModel('son', models), undefined);
});

test('resolveModel: "default" and "model" never pick a tool whose name says "(default model)"', () => {
  const models = [
    { id: 'claude-opus-5-5', name: 'Opus 5.5', harness: 'claude' }, { id: 'claude-sonnet-5-5', name: 'Sonnet 5.5', harness: 'claude' },
    { id: 'codex', name: 'Codex (default model)', harness: 'codex' },
  ];
  for (const word of ['default', 'model', 'Default', 'MODEL']) assert.equal(resolveModel(word, models), undefined, word);
  assert.equal(resolveModel('codex', models)?.id, 'codex');
  assert.equal(resolveModel('Codex (default model)', models)?.id, 'codex'); // the whole name still matches
});

test('team --attach: a model the team lists but this computer lacks still fails, with the reason', async () => {
  const { api, ctx } = await setup({ SCRUTIFAI_FAKE_HARNESS: 'codex' });
  try {
    await fetch(`${api.url}/teams`, { method: 'POST', headers: { authorization: `Bearer ${MOCK_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Mixed', workers: 0, models: [{ id: 'claude-sonnet-5-5', name: 'Sonnet 5.5', harness: 'claude' }] }) });
    const team = [...api.state.teams.values()][0];
    team.members[0].status = 'running';
    team.members.push({ label: 'W1', role: 'worker', run_id: 'run-w1', status: 'running', model: 'claude-sonnet-5-5', task: 'do it',
      agent: { state: 'none', detail: null } });
    const done = runTeam(ctx, { attach: team.id, pollMs: 20 });
    const [post] = await waitFor(() => agentPosts(api, 'W1').length > 0 && agentPosts(api, 'W1'));
    assert.equal(post.body.state, 'failed');
    assert.match(post.body.detail, /claude-sonnet-5-5 is not connected/);
    team.stopped_at = new Date().toISOString();
    assert.equal(await done, 0);
  } finally { ctx.cleanup(); await api.close(); }
});

test('worker: starts one member\'s agent in the foreground and returns its exit code', async () => {
  const { api, ctx } = await setup({ SCRUTIFAI_FAKE_AGENT_MS: '0', SCRUTIFAI_FAKE_AGENT_EXIT: '3' });
  try {
    await fetch(`${api.url}/teams`, { method: 'POST', headers: { authorization: `Bearer ${MOCK_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Mine', workers: 1 }) });
    const team = [...api.state.teams.values()][0];
    for (const m of team.members) m.status = 'running';
    team.members[1].task = 'Count to ten';
    assert.equal(await runWorker(ctx, { team: team.id, label: 'W1' }), 3);
    assert.equal(agentPosts(api, 'W1')[0].body.state, 'started');
    const log = logLines(join(ctx.cwd, '.scrutifai', `team-${team.id}`), 'w1')[0];
    assert.match(log.prompt, /Count to ten/);
  } finally { ctx.cleanup(); await api.close(); }
});

test('stop: ends the agents this computer started, then stops the team', async () => {
  const { api, ctx } = await setup();
  try {
    const done = runTeam(ctx, { task: 'T', pollMs: 20 });
    await waitFor(() => agentPosts(api, 'Lead').length > 0);
    const team = [...api.state.teams.values()][0];
    const pids = JSON.parse(readFileSync(join(ctx.home, '.scrutifai', 'teams', team.id, 'pids.json'), 'utf8'));
    const lead = pids.find((p: any) => p.label === 'Lead').pid;
    assert.ok(isAlive(lead));
    await stopTeam(ctx, team.id, { killLauncher: false });
    assert.ok(api.requests.some((r) => r.method === 'POST' && r.path === `/teams/${team.id}/stop`));
    await waitFor(() => !isAlive(lead));
    assert.equal(await done, 0);
  } finally { ctx.cleanup(); await api.close(); }
});

test('team run from the home folder: the agents read only the team folder', async () => {
  const { api, ctx } = await setup({ SCRUTIFAI_FAKE_AGENT_MS: '0' });
  try {
    ctx.cwd = ctx.home;
    assert.equal(await runTeam(ctx, { task: 'T', noAgents: true, pollMs: 20 }), 0);
    const team = [...api.state.teams.values()][0];
    const line = readFileSync(join(ctx.home, '.scrutifai', 'teams', team.id, 'launch-lead.txt'), 'utf8');
    const rule = (p: string) => `Read(${p.replace(/\\/g, '/').replace(/^([A-Za-z]):/, (_m, d) => '//' + d.toLowerCase())}/**)`;
    assert.ok(line.includes(rule(join(ctx.home, 'scrutifai-teams', `team-${team.id}`))), line);
    assert.ok(!line.includes(`"${rule(ctx.home)}"`));
  } finally { ctx.cleanup(); await api.close(); }
});

// Open edition (2026-12-22): the app's Start a team form names the tool and model of every member.
const MIXED = [
  { label: 'Lead', tool: 'claude', model: 'claude-sonnet-5-5' },
  { label: 'W1', tool: 'codex', model: 'codex' },
  { label: 'W2', tool: 'gemini', model: 'gemini' },
  { label: 'W3', tool: 'opencode', model: 'ollama/llama3.2' },
];

test('team with members: each member runs the tool and model chosen for it, mixed in one team', async () => {
  const { api, ctx } = await setup({ SCRUTIFAI_FAKE_HARNESS: 'claude,codex,gemini,opencode' });
  try {
    await saveProvider(ctx, 'ollama', { model: 'llama3.2' });
    const created: { id: string; watchUrl: string }[] = [];
    const done = runTeam(ctx, { task: 'Compare three laptops', workers: 3, model: 'claude-sonnet-5-5', members: MIXED, pollMs: 20,
      open: false, onCreated: (t) => { created.push(t); } });
    await waitFor(() => ['Lead', 'W1', 'W2', 'W3'].every((l) => agentPosts(api, l).length > 0));
    const create = api.requests.find((r) => r.method === 'POST' && r.path === '/teams')!;
    assert.equal(create.body.workers, 3);
    assert.equal(create.body.lead_model, 'claude-sonnet-5-5');
    assert.ok(create.body.models.some((m: any) => m.id === 'ollama/llama3.2' && m.harness === 'opencode'));
    const team = [...api.state.teams.values()][0];
    assert.deepEqual(created, [{ id: team.id, watchUrl: `http://web.test/teams/${team.id}` }]);
    assert.deepEqual(ctx.opened, []); // the app is already open: no second browser tab
    for (const l of ['Lead', 'W1', 'W2', 'W3']) assert.deepEqual(agentPosts(api, l)[0].body, { label: l, state: 'started', detail: null });

    const logDir = join(ctx.cwd, '.scrutifai', `team-${team.id}`);
    const [lead, w1, w2, w3] = await Promise.all(['lead', 'w1', 'w2', 'w3'].map((k) => waitFor(() => logLines(logDir, k)[0])));
    assert.equal(lead.file, 'claude');
    assert.ok(lead.args.includes('claude-sonnet-5-5'));
    assert.equal(w1.file, 'codex');
    assert.equal(w1.args[0], 'exec');
    assert.ok(!w1.args.includes('-m')); // Codex's own default model
    assert.equal(w2.file, 'gemini');
    assert.equal(w2.env.GEMINI_CLI_TRUST_WORKSPACE, 'true');
    assert.ok(w2.cwd.toLowerCase().endsWith('gemini-w2-cwd'), w2.cwd);
    assert.ok(existsSync(join(w2.cwd, '.gemini', 'settings.json')));
    assert.equal(w3.file, 'opencode');
    assert.deepEqual(w3.args, ['run', '--pure', '--format', 'json', '--model', 'ollama/llama3.2']);
    assert.ok(w3.env.OPENCODE_CONFIG.endsWith('opencode-w3.json'));
    assert.equal(w3.env.OPENCODE_DISABLE_PROJECT_CONFIG, '1');
    assert.match(w3.prompt, /You are W3/);
    team.stopped_at = new Date().toISOString();
    assert.equal(await done, 0);
  } finally { ctx.cleanup(); await api.close(); }
});

test('team with a place: the given address and token are used, not the saved sign-in', async () => {
  const api = await startMockApi('http://local.test');
  const ctx = tempCtx({ env: { SCRUTIFAI_FAKE_HARNESS: '1', SCRUTIFAI_FAKE_AGENT_MS: '60000' } });
  try {
    // nothing saved: without the place this is "not signed in"
    await assert.rejects(runTeam(ctx, { task: 'T', pollMs: 20, open: false }), /not signed in/);
    const done = runTeam(ctx, { task: 'T', pollMs: 20, open: false, conn: { api: api.url, web: 'http://local.test', token: MOCK_TOKEN } });
    await waitFor(() => agentPosts(api, 'Lead').length > 0);
    const team = [...api.state.teams.values()][0];
    const cfg = JSON.parse(readFileSync(join(ctx.home, '.scrutifai', 'teams', team.id, 'mcp-lead.json'), 'utf8'));
    assert.equal(cfg.mcpServers['scrutifai-team'].url, 'http://local.test/mcp');
    assert.equal(cfg.mcpServers['scrutifai-team'].headers.Authorization, `Bearer ${MOCK_TOKEN}`);
    team.stopped_at = new Date().toISOString();
    assert.equal(await done, 0);
  } finally { ctx.cleanup(); await api.close(); }
});

test('a member whose agent cannot be set up is reported failed, and the others still start', async () => {
  const { api, ctx } = await setup({ SCRUTIFAI_FAKE_HARNESS: 'claude,opencode' });
  try {
    // W1 is to run opencode on a provider nobody connected (no keys.json)
    const done = runTeam(ctx, { task: 'T', workers: 2, pollMs: 20, open: false, members: [
      { label: 'Lead', tool: 'claude', model: 'claude-haiku-5-5' }, { label: 'W1', tool: 'opencode', model: 'openai/gpt-x' },
      { label: 'W2', tool: 'codex', model: 'codex' }] });
    await waitFor(() => agentPosts(api, 'W1').length > 0 && agentPosts(api, 'W2').length > 0);
    assert.equal(agentPosts(api, 'Lead')[0].body.state, 'started');
    assert.equal(agentPosts(api, 'W1')[0].body.state, 'failed');
    assert.match(agentPosts(api, 'W1')[0].body.detail, /OpenAI is not connected/);
    assert.equal(agentPosts(api, 'W2')[0].body.state, 'failed'); // Codex is not on this computer
    assert.match(agentPosts(api, 'W2')[0].body.detail, /Codex is not installed/);
    const team = [...api.state.teams.values()][0];
    team.stopped_at = new Date().toISOString();
    assert.equal(await done, 0);
  } finally { ctx.cleanup(); await api.close(); }
});

test('a long list of connected models never stops a team: at most 20 are sent, the members\' own first', async () => {
  const { api, ctx } = await setup({ SCRUTIFAI_FAKE_HARNESS: 'claude,codex,gemini,opencode' });
  try {
    for (let i = 0; i < 30; i++) await saveProvider(ctx, 'ollama', { model: `model-${i}` });
    const members = [{ label: 'Lead', tool: 'opencode', model: 'ollama/model-29' }, { label: 'W1', tool: 'opencode', model: 'ollama/model-27' }];
    const done = runTeam(ctx, { task: 'T', workers: 1, model: 'ollama/model-29', members, pollMs: 20, open: false });
    await waitFor(() => agentPosts(api, 'Lead').length > 0 && agentPosts(api, 'W1').length > 0);
    const create = api.requests.find((r) => r.method === 'POST' && r.path === '/teams')!;
    assert.equal(create.body.models.length, 20); // the server takes no more (api/routes/teams.py)
    assert.deepEqual(create.body.models.slice(0, 2).map((m: any) => m.id), ['ollama/model-29', 'ollama/model-27']);
    assert.equal(create.body.lead_model, 'ollama/model-29');
    assert.equal(agentPosts(api, 'Lead')[0].body.state, 'started');
    assert.equal(agentPosts(api, 'W1')[0].body.state, 'started');
    // the agents are told the same list the server holds
    const team = [...api.state.teams.values()][0];
    const prompt = readFileSync(join(ctx.home, '.scrutifai', 'teams', team.id, 'prompt-lead.md'), 'utf8');
    assert.ok(prompt.includes('ollama/model-27') && !prompt.includes('ollama/model-26 '));
    team.stopped_at = new Date().toISOString();
    assert.equal(await done, 0);
  } finally { ctx.cleanup(); await api.close(); }
});

test('a member whose model name is not plain never starts an agent, whoever asked for it', async () => {
  const { api, ctx } = await setup({ SCRUTIFAI_FAKE_HARNESS: 'claude' });
  try {
    // straight to the launcher, past the helper's own checks
    const done = runTeam(ctx, { task: 'T', workers: 1, pollMs: 20, open: false, members: [
      { label: 'Lead', tool: 'claude', model: 'claude-haiku-5-5' }, { label: 'W1', tool: 'claude', model: 'x"&echo>INJECTED.txt&"' }] });
    await waitFor(() => agentPosts(api, 'W1').length > 0);
    assert.equal(agentPosts(api, 'W1')[0].body.state, 'failed');
    assert.match(agentPosts(api, 'W1')[0].body.detail, /that model name cannot be used/);
    const team = [...api.state.teams.values()][0];
    assert.ok(!existsSync(join(ctx.home, '.scrutifai', 'teams', team.id, 'launch-w1.txt')));
    team.stopped_at = new Date().toISOString();
    assert.equal(await done, 0);
  } finally { ctx.cleanup(); await api.close(); }
});

test('team and worker from the command line: a tool on PATH is not started, its pinned copy is installed first', async () => {
  const api = await startMockApi();
  const ctx = tempCtx({ onPath: ['npm', 'codex'], env: { SCRUTIFAI_API: api.url, SCRUTIFAI_WEB: 'http://web.test' },
    run: () => ({ code: 1, stdout: '', stderr: 'npm ERR! offline' }) });
  saveConfig(ctx, { api: api.url, web: 'http://web.test', token: MOCK_TOKEN });
  try {
    // the install fails here, so no tool may be used: the copy on PATH is never a fallback
    await assert.rejects(runTeam(ctx, { task: 'T', pollMs: 20, open: false }), /no agent tool found/);
    const installs = () => ctx.ran.filter((r) => r.args.includes('install')).map((r) => r.args.at(-1));
    assert.deepEqual(installs(), ['@openai/codex@0.179.0']);
    assert.ok(ctx.lines.includes('ScrutifAI runs its own copy of Codex (version 0.179.0), with your sign-in.'), ctx.lines.join('\n'));
    assert.equal(api.state.teams.size, 0);
    await assert.rejects(runWorker(ctx, { team: 'none', label: 'W1' }));
    assert.deepEqual(installs(), ['@openai/codex@0.179.0', '@openai/codex@0.179.0']);
    // --no-agents starts nothing, so it installs nothing
    const before = ctx.ran.length;
    assert.equal(await runTeam(ctx, { task: 'T', noAgents: true, pollMs: 20, open: false }), 0);
    assert.equal(ctx.ran.length, before);
  } finally { ctx.cleanup(); await api.close(); }
});

// Fix round 7 (X1): what `stop` and `down` may end on this PC.
/** A program of this test that only waits. `end()` stops the ones still running. */
function programs() {
  const pids: number[] = [];
  const noted = new Map<number, number>();
  const one = (): number => {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
    pids.push(child.pid!);
    noted.set(child.pid!, Date.now()); // what the launcher writes down next to the number
    return child.pid!;
  };
  /** A pids.json entry as the launcher writes it for a program it started. */
  const entry = (label: string, pid: number) => ({ label, pid, at: noted.get(pid)! });
  return { one, entry, end: () => { for (const p of pids) killTree(p); } };
}
const privOf = (ctx: TestCtx, id: string) => join(ctx.home, '.scrutifai', 'teams', id);
function savePids(ctx: TestCtx, id: string, list: { label: string; pid: number; at?: unknown }[]): void {
  mkdirSync(privOf(ctx, id), { recursive: true });
  writeFileSync(join(privOf(ctx, id), 'pids.json'), JSON.stringify(list));
}
async function mockTeam(api: MockApi): Promise<string> {
  const r = await fetch(`${api.url}/teams`, { method: 'POST', headers: { authorization: `Bearer ${MOCK_TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Mine', workers: 0 }) });
  return (await r.json() as { id: string }).id;
}

test('stop never ends a running `up`, also when an older version saved it as the team\'s launcher', async () => {
  const { api, ctx } = await setup();
  const p = programs();
  try {
    const [up, agent, launcher, agent2] = [p.one(), p.one(), p.one(), p.one()];
    mkdirSync(join(ctx.home, '.scrutifai', 'local'), { recursive: true });
    writeFileSync(upLock(ctx), String(up));
    const mine = await mockTeam(api);
    savePids(ctx, mine, [p.entry('launcher', up), p.entry('Lead', agent)]);
    await stopTeam(ctx, mine);
    await waitFor(() => !isAlive(agent));
    assert.ok(isAlive(up), 'stop ended the program that runs ScrutifAI');
    assert.ok(!ctx.lines.some((l) => /stopped the launcher/.test(l)));
    assert.ok(api.requests.some((r) => r.method === 'POST' && r.path === `/teams/${mine}/stop`));
    assert.deepEqual(JSON.parse(readFileSync(join(privOf(ctx, mine), 'pids.json'), 'utf8')), []);

    // a team started with the `team` command in another window: its launcher is not `up`, and is ended as before
    const other = await mockTeam(api);
    savePids(ctx, other, [p.entry('launcher', launcher), p.entry('Lead', agent2)]);
    await stopTeam(ctx, other);
    await waitFor(() => !isAlive(launcher) && !isAlive(agent2));
    assert.ok(isAlive(up));
  } finally { p.end(); ctx.cleanup(); await api.close(); }
});

test('stop never ends the program it runs in', async () => {
  const { api, ctx } = await setup();
  const p = programs();
  try {
    const agent = p.one();
    const mine = await mockTeam(api);
    savePids(ctx, mine, [{ label: 'launcher', pid: process.pid, at: Date.now() - Math.round(process.uptime() * 1000) }, p.entry('Lead', agent)]);
    await stopTeam(ctx, mine); // this test would not get past this line
    await waitFor(() => !isAlive(agent));
  } finally { p.end(); ctx.cleanup(); await api.close(); }
});

test('a team the helper runs saves no launcher, and ends with no failure said when its agents were stopped from another window', async () => {
  const { api, ctx } = await setup();
  const giveUp = new AbortController(); // a launcher that did not end by itself is ended with the test
  try {
    const done = runTeam(ctx, { task: 'T', pollMs: 20, hosted: true, open: false, signal: giveUp.signal });
    await waitFor(() => agentPosts(api, 'Lead').length > 0);
    const team = [...api.state.teams.values()][0];
    const pids = JSON.parse(readFileSync(join(privOf(ctx, team.id), 'pids.json'), 'utf8'));
    assert.deepEqual(pids.map((x: any) => x.label), ['Lead']);
    // `stop` in another window ends the agents first. Its call to the server fails here (a drop), so the team is
    // not stopped there: the launcher must still end, and must not call the agent it lost a failure or start it again.
    api.state.down = true;
    await assert.rejects(stopTeam(ctx, team.id));
    await waitFor(() => !isAlive(pids[0].pid));
    api.state.down = false;
    assert.equal(await Promise.race([done, new Promise((r) => setTimeout(() => r('still running'), 8000))]), 0);
    assert.deepEqual(agentPosts(api, 'Lead').map((r) => r.body.state), ['started']);
    assert.ok(!ctx.lines.some((l) => /agent stopped|lost its connection/.test(l)), ctx.lines.join('\n'));
    // the launcher's own last line (in this test `stop` writes into the same list, and its line about the agent
    // comes once the agent is seen to be gone)
    assert.equal(ctx.lines.filter((l) => !/^stopped the /.test(l)).at(-1), 'Team stopped.');
  } finally { giveUp.abort(); ctx.cleanup(); await api.close(); }
});

test('a new launcher for a team is not ended by a stop that was asked for before it started', async () => {
  const { api, ctx } = await setup();
  const giveUp = new AbortController(); // a launcher that did not end by itself is ended with the test
  const ac = new AbortController();
  try {
    const first = runTeam(ctx, { task: 'T', pollMs: 20, hosted: true, open: false, signal: giveUp.signal });
    await waitFor(() => agentPosts(api, 'Lead').length > 0);
    const team = [...api.state.teams.values()][0];
    api.state.down = true;
    await assert.rejects(stopTeam(ctx, team.id));
    api.state.down = false;
    assert.equal(await Promise.race([first, new Promise((r) => setTimeout(() => r('still running'), 8000))]), 0);
    // the team still runs on the server (the stop never reached it): attach, and start its Lead again
    team.members[0].agent = { state: 'none', detail: null };
    const again = runTeam(ctx, { attach: team.id, model: 'claude-opus-5-5', pollMs: 20, signal: ac.signal });
    await waitFor(() => agentPosts(api, 'Lead').length > 1);
    await new Promise((r) => setTimeout(r, 200));
    ac.abort();
    assert.equal(await again, 130);
  } finally { giveUp.abort(); ac.abort(); ctx.cleanup(); await api.close(); }
});

test('down ends the agents of this PC\'s own teams only: never a launcher, never a team on ScrutifAI\'s servers', async () => {
  const { api, ctx } = await setup();
  const p = programs();
  try {
    const [up, here, launcher, there, placeless] = [p.one(), p.one(), p.one(), p.one(), p.one()];
    savePids(ctx, '11111111-1111-4111-8111-111111111111', [p.entry('launcher', launcher), p.entry('Lead', here)]);
    saveTeamPlace(ctx, '11111111-1111-4111-8111-111111111111', 'local');
    savePids(ctx, '22222222-2222-4222-8222-222222222222', [p.entry('Lead', there)]);
    saveTeamPlace(ctx, '22222222-2222-4222-8222-222222222222', 'cloud');
    savePids(ctx, '33333333-3333-4333-8333-333333333333', [p.entry('Lead', placeless)]); // from before places: not known to be this PC's
    savePids(ctx, '44444444-4444-4444-8444-444444444444', []);
    saveTeamPlace(ctx, '44444444-4444-4444-8444-444444444444', 'local');
    assert.deepEqual(await endAgentsOf(ctx, 'local'), { teams: 1, notEnded: [] });
    assert.ok(!isAlive(here), 'down said the agent was stopped while it still ran');
    for (const pid of [up, launcher, there, placeless]) assert.ok(isAlive(pid));
    // the launcher of that team is told by a file, and ends itself
    assert.ok(existsSync(join(privOf(ctx, '11111111-1111-4111-8111-111111111111'), 'stop-asked')));
    assert.deepEqual(JSON.parse(readFileSync(join(privOf(ctx, '11111111-1111-4111-8111-111111111111'), 'pids.json'), 'utf8')), [p.entry('launcher', launcher)]);
    for (const id of ['22222222-2222-4222-8222-222222222222', '33333333-3333-4333-8333-333333333333', '44444444-4444-4444-8444-444444444444']) assert.ok(!existsSync(join(privOf(ctx, id), 'stop-asked')), id);
    assert.deepEqual(await endAgentsOf(ctx, 'local'), { teams: 0, notEnded: [] });
    assert.equal(api.requests.length, 0);
  } finally { p.end(); ctx.cleanup(); await api.close(); }
});

// Fix round 8, H-1. A number in pids.json is ended only while it is still the program ScrutifAI started: the file
// says when that was, and the system says when the program that has the number now was started. A file outlives a
// crash, a closed window and a restart of the PC, and Windows gives the numbers of ended programs to new ones.
const HOUR = 3_600_000;
test('stop and down never end a program that only has the number of an agent that is gone', async () => {
  const { api, ctx } = await setup();
  const p = programs();
  try {
    const [bystander, old, later, agent, agent2] = [p.one(), p.one(), p.one(), p.one(), p.one()];
    const stale = [
      { label: 'W1', pid: bystander, at: Date.now() - HOUR },      // the agent that had this number ended an hour ago
      { label: 'W2', pid: old, at: Date.now() - 30 * 24 * HOUR },  // a file that is a month old
      { label: 'W3', pid: later, at: Date.now() + HOUR },          // a clock that was wrong when the file was written
    ];
    const mine = await mockTeam(api);
    savePids(ctx, mine, [...stale, p.entry('Lead', agent)]);
    await stopTeam(ctx, mine);
    assert.ok(!isAlive(agent), 'the team\'s own agent still runs');
    for (const pid of [bystander, old, later]) assert.ok(isAlive(pid), 'stop ended a program that is not an agent of ScrutifAI');
    assert.deepEqual(ctx.lines.filter((l) => /^stopped the /.test(l)), [`stopped the Lead agent (pid ${agent})`]);
    assert.deepEqual(JSON.parse(readFileSync(join(privOf(ctx, mine), 'pids.json'), 'utf8')), [], 'a number that is another program now is forgotten');

    const local = '11111111-1111-4111-8111-111111111111';
    savePids(ctx, local, [...stale, p.entry('Lead', agent2)]);
    saveTeamPlace(ctx, local, 'local');
    assert.deepEqual(await endAgentsOf(ctx, 'local'), { teams: 1, notEnded: [] });
    assert.ok(!isAlive(agent2), 'the team\'s own agent still runs');
    for (const pid of [bystander, old, later]) assert.ok(isAlive(pid), 'down ended a program that is not an agent of ScrutifAI');
  } finally { p.end(); ctx.cleanup(); await api.close(); }
});

test('stop and down never end `up` or the program they run in, under any label', async () => {
  const { api, ctx } = await setup();
  const p = programs();
  try {
    const [up, agent, agent2] = [p.one(), p.one(), p.one()];
    mkdirSync(join(ctx.home, '.scrutifai', 'local'), { recursive: true });
    writeFileSync(upLock(ctx), String(up));
    const self = { pid: process.pid, at: Date.now() - Math.round(process.uptime() * 1000) };
    // the right start time each: only the number can spare them
    const wrong = [p.entry('W1', up), p.entry('Launcher', up), p.entry('Lead ', up), { label: 'W2', ...self }, { label: 'LAUNCHER', ...self }];
    const mine = await mockTeam(api);
    savePids(ctx, mine, [...wrong, p.entry('Lead', agent)]);
    await stopTeam(ctx, mine); // this test would not get past this line
    assert.ok(!isAlive(agent));
    assert.ok(isAlive(up), 'stop ended the program that runs ScrutifAI');
    assert.deepEqual(ctx.lines.filter((l) => /^stopped the /.test(l)), [`stopped the Lead agent (pid ${agent})`]);

    const local = '11111111-1111-4111-8111-111111111111';
    savePids(ctx, local, [...wrong, p.entry('Lead', agent2)]);
    saveTeamPlace(ctx, local, 'local');
    assert.deepEqual(await endAgentsOf(ctx, 'local'), { teams: 1, notEnded: [] });
    assert.ok(!isAlive(agent2));
    assert.ok(isAlive(up), 'down ended the program that runs ScrutifAI');
  } finally { p.end(); ctx.cleanup(); await api.close(); }
});

test('a file from an older version, with no start times: down ends nothing, and stop says that the agent could not be checked', async () => {
  const { api, ctx } = await setup();
  const p = programs();
  try {
    const [agent, launcher] = [p.one(), p.one()];
    const local = await mockTeam(api);
    // a start time that is no time at all counts as none (the same number twice here: only one label is kept below)
    const old: { label: string; pid: number; at?: unknown }[] = [{ label: 'launcher', pid: launcher }, { label: 'Lead', pid: agent, at: 'yesterday' }, { label: 'W1', pid: 4_000_000 }];
    savePids(ctx, local, old);
    saveTeamPlace(ctx, local, 'local');
    assert.deepEqual(await endAgentsOf(ctx, 'local'), { teams: 0, notEnded: [] });
    assert.ok(isAlive(agent) && isAlive(launcher), 'down ended a program it could not check');

    await stopTeam(ctx, local);
    assert.ok(isAlive(agent) && isAlive(launcher), 'stop ended a program it could not check');
    const win = process.platform === 'win32';
    const said = (pid: number, what: string) => `ScrutifAI could not check that process ${pid} is still the ${what} of this team, so it was left alone. `
      + `It may still be running. Look what process ${pid} is first (${win ? `Task Manager, Details, PID ${pid}` : `ps -p ${pid}`}). `
      + `If it is the ${what}, end it with: ${win ? `taskkill /PID ${pid} /T /F` : `kill ${pid}`}`;
    assert.deepEqual(ctx.lines.filter((l) => /could not check/.test(l)), [said(launcher, 'launcher'), said(agent, 'Lead agent')]);
    assert.ok(!ctx.lines.some((l) => /^stopped the /.test(l)));
    // the team itself is still stopped on the server, and the numbers stay in the file for a later look
    assert.ok(api.requests.some((r) => r.method === 'POST' && r.path === `/teams/${local}/stop`));
    assert.deepEqual(JSON.parse(readFileSync(join(privOf(ctx, local), 'pids.json'), 'utf8')), [{ label: 'launcher', pid: launcher }, { label: 'Lead', pid: agent }]);
  } finally { p.end(); ctx.cleanup(); await api.close(); }
});

// H-3. "stopped" is said and counted only for a program that really ended.
test('an agent that does not end is not called stopped: stop and down say so, with the way to end it by hand', async () => {
  const { api, ctx } = await setup();
  const p = programs();
  try {
    const [stubborn, agent] = [p.one(), p.one()];
    const local = await mockTeam(api);
    savePids(ctx, local, [p.entry('Lead', stubborn), p.entry('W1', agent)]);
    saveTeamPlace(ctx, local, 'local');
    const kill = (pid: number) => { if (pid !== stubborn) killTree(pid); }; // the system refuses to end this one
    const by = process.platform === 'win32' ? `taskkill /PID ${stubborn} /T /F` : `kill -9 ${stubborn}`;
    const line = `The Lead agent (process ${stubborn}) did not end. You can end it yourself with: ${by}`;
    assert.deepEqual(await endAgentsOf(ctx, 'local', { kill, endWaitMs: 300 }), { teams: 1, notEnded: [line] });
    assert.ok(!isAlive(agent) && isAlive(stubborn));
    assert.deepEqual(JSON.parse(readFileSync(join(privOf(ctx, local), 'pids.json'), 'utf8')), [p.entry('Lead', stubborn)], 'it is kept for the next try');

    await stopTeam(ctx, local, { kill, endWaitMs: 300 });
    assert.ok(ctx.lines.includes(line), ctx.lines.join('\n'));
    assert.ok(!ctx.lines.some((l) => l.startsWith('stopped the Lead agent')));
    await stopTeam(ctx, local); // and the next try ends it
    assert.ok(!isAlive(stubborn));
    assert.ok(ctx.lines.includes(`stopped the Lead agent (pid ${stubborn})`));
  } finally { p.end(); ctx.cleanup(); await api.close(); }
});

test('a team\'s file holds when each program was started, and the launcher\'s own agents are ended by stop', async () => {
  const { api, ctx } = await setup();
  try {
    const before = Date.now();
    const done = runTeam(ctx, { task: 'T', pollMs: 20 });
    await waitFor(() => agentPosts(api, 'Lead').length > 0);
    const team = [...api.state.teams.values()][0];
    const pids = JSON.parse(readFileSync(join(privOf(ctx, team.id), 'pids.json'), 'utf8')) as { label: string; pid: number; at: number }[];
    assert.deepEqual(pids.map((x) => x.label), ['launcher', 'Lead']);
    assert.equal(pids[0].pid, process.pid);
    assert.ok(pids[0].at <= before && pids[0].at > before - 24 * HOUR, 'the launcher\'s own start');
    assert.ok(pids[1].at >= before && pids[1].at <= Date.now(), 'the agent\'s start');
    await stopTeam(ctx, team.id, { killLauncher: false });
    assert.ok(!isAlive(pids[1].pid));
    assert.ok(ctx.lines.includes(`stopped the Lead agent (pid ${pids[1].pid})`));
    assert.equal(await done, 0);
  } finally { ctx.cleanup(); await api.close(); }
});

// Fix round 8, H-2. A team is this PC's only when the address its launcher talks to is this PC's own. SCRUTIFAI_API
// changes the address and not the name of the place in use: on the owner's PC the prototype is used exactly so.
test('a team at another address than this PC\'s own (SCRUTIFAI_API at the prototype) gets no local mark, and down never ends its agents', async () => {
  const proto = await startMockApi();
  const ctx = tempCtx({ env: { SCRUTIFAI_API: proto.url, SCRUTIFAI_WEB: 'http://proto-web.test', SCRUTIFAI_FAKE_HARNESS: '1', SCRUTIFAI_FAKE_AGENT_MS: '60000' } });
  // ScrutifAI is set up on this PC too, so `local` is the place in use
  savePlace(ctx, 'local', { api: 'http://127.0.0.1:18642', web: 'http://127.0.0.1:18642', token: MOCK_TOKEN });
  const giveUp = new AbortController();
  try {
    const done = runTeam(ctx, { task: 'T', pollMs: 20, open: false, signal: giveUp.signal });
    await waitFor(() => agentPosts(proto, 'Lead').length > 0);
    const team = [...proto.state.teams.values()][0];
    assert.equal(teamPlace(ctx, team.id), undefined, 'a team at the prototype was marked as a team of this PC');
    const pids = JSON.parse(readFileSync(join(privOf(ctx, team.id), 'pids.json'), 'utf8')) as { label: string; pid: number }[];
    const lead = pids.find((x) => x.label === 'Lead')!.pid;
    assert.deepEqual(await endAgentsOf(ctx, 'local'), { teams: 0, notEnded: [] });
    assert.ok(isAlive(lead), 'down ended the agent of a team at another address');
    assert.ok(!existsSync(join(privOf(ctx, team.id), 'stop-asked')));
    // an old mark is taken away too: the team is attached to at the other address
    saveTeamPlace(ctx, team.id, 'local');
    giveUp.abort();
    assert.equal(await done, 130);
    const ac = new AbortController();
    team.members[0].agent = { state: 'none', detail: null };
    const again = runTeam(ctx, { attach: team.id, model: 'claude-opus-5-5', pollMs: 20, signal: ac.signal });
    await waitFor(() => agentPosts(proto, 'Lead').length > 1);
    assert.equal(teamPlace(ctx, team.id), undefined);
    ac.abort();
    assert.equal(await again, 130);
  } finally { giveUp.abort(); ctx.cleanup(); await proto.close(); }
});

test('a team at this PC\'s own address is marked local, and one at the servers\' own address cloud', async () => {
  for (const place of ['local', 'cloud'] as const) {
    const api = await startMockApi();
    const ctx = tempCtx({ env: { SCRUTIFAI_FAKE_HARNESS: '1', SCRUTIFAI_FAKE_AGENT_MS: '60000' } });
    savePlace(ctx, place, { api: `${api.url}/`, web: 'http://web.test', token: MOCK_TOKEN });
    const giveUp = new AbortController();
    try {
      const done = runTeam(ctx, { task: 'T', pollMs: 20, open: false, signal: giveUp.signal });
      await waitFor(() => agentPosts(api, 'Lead').length > 0);
      assert.equal(teamPlace(ctx, [...api.state.teams.values()][0].id), place);
      giveUp.abort();
      assert.equal(await done, 130);
    } finally { giveUp.abort(); ctx.cleanup(); await api.close(); }
  }
});

// Proof 4, P2. Ctrl+C in the window of `up` ends the agents, and `up` then stops and saves the computers itself:
// the launcher's last line must not say that the computers keep running.
test('Ctrl+C: inside up the last line says only that the agents stopped; a team command still says how to stop the computers', async () => {
  for (const insideUp of [true, false]) {
    const { api, ctx } = await setup();
    const ac = new AbortController();
    try {
      if (insideUp) {
        mkdirSync(join(ctx.home, '.scrutifai', 'local'), { recursive: true });
        writeFileSync(upLock(ctx), String(process.pid)); // `up` runs the helper, and the helper this launcher
      }
      const done = runTeam(ctx, { task: 'T', pollMs: 20, open: false, hosted: insideUp, signal: ac.signal });
      await waitFor(() => agentPosts(api, 'Lead').length > 0);
      const team = [...api.state.teams.values()][0];
      ac.abort();
      assert.equal(await done, 130);
      assert.equal(ctx.lines.at(-1), insideUp ? 'Agents stopped.' : `Agents stopped. The computers keep running: npx scrutifai stop ${team.id}`);
    } finally { ac.abort(); ctx.cleanup(); await api.close(); }
  }
});

// O-5 (round 7): the team id comes from the server and becomes a folder name.
test('a team id that is not the shape ScrutifAI gives is refused before anything is written or started', async () => {
  const { api, ctx } = await setup();
  try {
    const bad = ['..\\..\\x', '../x', 'a/b', '.', '', 'C:\\Users\\Public', 'team 1', 'x'.repeat(200)];
    for (const id of bad) {
      await assert.rejects(stopTeam(ctx, id), /That is not a team id\./, JSON.stringify(id));
      await assert.rejects(runWorker(ctx, { team: id, label: 'W1' }), /./, JSON.stringify(id));
    }
    // a server that answers with such an id for a new team, and for a team that is attached to
    const { createServer } = await import('node:http');
    for (const id of ['..\\..\\evil', '../evil', 'a/../b']) {
      const server = createServer((req, res) => {
        res.writeHead(req.method === 'POST' ? 201 : 200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id, name: 'T', watch_url: 'http://web.test/teams/x', stopped_at: null,
          members: [{ label: 'Lead', role: 'lead', run_id: 'run-1', status: 'running' }] }));
      });
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      const conn = { api: url, web: 'http://web.test', token: MOCK_TOKEN };
      try {
        await assert.rejects(runTeam(ctx, { task: 'T', conn, pollMs: 20, open: false }), /ScrutifAI gave this team an id that cannot be used on this PC\. Nothing was started here\./);
        await assert.rejects(runTeam(ctx, { attach: 'some-team', conn, pollMs: 20, open: false }), /ScrutifAI gave this team an id that cannot be used on this PC\. Nothing was started here\./);
      } finally { server.closeAllConnections(); await new Promise((r) => server.close(r)); }
    }
    assert.equal(existsSync(join(ctx.home, '.scrutifai', 'teams')), false, 'a folder was made for a bad id');
    assert.equal(existsSync(join(ctx.home, 'evil')), false);
    assert.deepEqual(readdirSync(ctx.home).sort(), ['.scrutifai']);
    assert.deepEqual(ctx.opened, []);
  } finally { ctx.cleanup(); await api.close(); }
});
