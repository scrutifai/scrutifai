import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { decide } from '../src/helper-hook.ts';

const HOOK = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'helper-hook.ts');
const LIMIT = '2 subagents are running already, which is the most. Wait until one has finished.';
const TYPE = 'Only subagents of type helper may be started in this team.';

function slots(): { dir: string; done: () => void } {
  const dir = join(mkdtempSync(join(tmpdir(), 'helper-hook-')), 'helpers-w1');
  return { dir, done: () => rmSync(dirname(dir), { recursive: true, force: true }) };
}
const start = (id: string) => ({ hook_event_name: 'SubagentStart', agent_id: id, agent_type: 'helper' });
const stop = (id: string) => ({ hook_event_name: 'SubagentStop', agent_id: id, agent_type: 'helper' });
const agent = (type: unknown) => ({ hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_input: { subagent_type: type, description: 'x' } });

test('a start takes a slot and its stop gives it back', () => {
  const s = slots();
  try {
    assert.equal(decide(start('a1'), s.dir), null);
    assert.deepEqual(readdirSync(s.dir), ['a1']);
    assert.equal(decide(stop('a1'), s.dir), null);
    assert.deepEqual(readdirSync(s.dir), []);
    assert.equal(decide(stop('never-started'), s.dir), null);
  } finally { s.done(); }
});

test('only the helper type may be started', () => {
  const s = slots();
  try {
    assert.equal(decide(agent('helper'), s.dir), null);
    for (const type of ['general-purpose', 'Explore', '', undefined, 7]) assert.deepEqual(decide(agent(type), s.dir), { deny: TYPE });
  } finally { s.done(); }
});

test('a third helper is refused while 2 run, and allowed when one has finished', () => {
  const s = slots();
  try {
    for (const id of ['a1', 'a2']) {
      assert.equal(decide(agent('helper'), s.dir), null);
      decide(start(id), s.dir);
    }
    assert.deepEqual(decide(agent('helper'), s.dir), { deny: LIMIT });
    decide(stop('a2'), s.dir);
    assert.equal(decide(agent('helper'), s.dir), null);
  } finally { s.done(); }
});

test('a slot older than 2 hours does not count', () => {
  const s = slots();
  try {
    for (const id of ['a1', 'a2']) decide(start(id), s.dir);
    const now = Date.now();
    assert.deepEqual(decide(agent('helper'), s.dir, now + 119 * 60_000), { deny: LIMIT });
    assert.equal(decide(agent('helper'), s.dir, now + 121 * 60_000), null);
    const old = new Date(now - 3 * 3_600_000);
    utimesSync(join(s.dir, 'a1'), old, old);
    assert.equal(decide(agent('helper'), s.dir, now), null);
  } finally { s.done(); }
});

test('an id that is not a plain name writes nothing', () => {
  const s = slots();
  try {
    for (const id of ['../x', 'a/b', 'a\\b', '', 'x'.repeat(81), 5, null]) assert.equal(decide(start(id as string), s.dir), null);
    assert.ok(!existsSync(s.dir) || readdirSync(s.dir).length === 0);
    assert.ok(!existsSync(join(dirname(s.dir), 'x')));
  } finally { s.done(); }
});

test('other tools, other events and input that is no object are let through', () => {
  const s = slots();
  try {
    assert.equal(decide({ hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: {} }, s.dir), null);
    assert.equal(decide({ hook_event_name: 'Stop' }, s.dir), null);
    for (const bad of [null, 'text', 3, []]) assert.equal(decide(bad, s.dir), null);
  } finally { s.done(); }
});

const run = (input: string, dir: string) => spawnSync(process.execPath, [HOOK, dir], { input, encoding: 'utf8' });

test('as a program: a refusal is printed in the form Claude Code reads', () => {
  const s = slots();
  try {
    const r = run(JSON.stringify(agent('general-purpose')), s.dir);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout), { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: TYPE } });
    const ok = run(JSON.stringify(agent('helper')), s.dir);
    assert.equal(ok.status, 0);
    assert.equal(ok.stdout, '');
    assert.equal(run(JSON.stringify(start('a1')), s.dir).status, 0);
    assert.deepEqual(readdirSync(s.dir), ['a1']);
  } finally { s.done(); }
});

test('as a program: input that is not JSON lets the call through', () => {
  const s = slots();
  try {
    const r = run('not json', s.dir);
    assert.equal(r.status, 0);
    assert.equal(r.stdout, '');
  } finally { s.done(); }
});

test('as a program: an Agent call is refused when the slots cannot be read', () => {
  const s = slots();
  try {
    writeFileSync(s.dir, 'a file where the folder should be'); // the folder cannot be made or listed
    const r = run(JSON.stringify(agent('helper')), s.dir);
    assert.equal(r.status, 2);
    assert.ok(r.stderr.trim().length > 0);
    assert.equal(run(JSON.stringify(start('a1')), s.dir).status, 0); // another event never fails the agent
  } finally { s.done(); }
});
