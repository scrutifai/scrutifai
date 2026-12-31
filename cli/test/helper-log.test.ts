import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HelperLog, forReport } from '../src/agents/helper-log.ts';

// The lines as Claude Code 2.1.319 writes them (docs/superpowers/specs/2026-12-30-subagents-design.md, "Proven live").
const started = (id: string, description: unknown, more: Record<string, unknown> = {}) => JSON.stringify({
  type: 'system', subtype: 'task_started', task_id: id, tool_use_id: `toolu_${id}`, description, subagent_type: 'helper',
  is_backgrounded: false, spawn_depth: 1, task_type: 'local_agent', prompt: 'do it', ...more }) + '\n';
const updated = (id: string, status: string) => JSON.stringify({ type: 'system', subtype: 'task_updated', task_id: id, patch: { status, end_time: 1 } }) + '\n';
const notified = (id: string) => JSON.stringify({ type: 'system', subtype: 'task_notification', task_id: id, status: 'completed' }) + '\n';

test('three starts are numbered 1, 2 and 3 with their descriptions', () => {
  const log = new HelperLog();
  assert.deepEqual(log.list(), []);
  assert.equal(log.push(started('a', 'helper one') + started('b', 'helper two')), true);
  assert.equal(log.push(started('c', 'helper three')), true);
  assert.deepEqual(log.list(), [{ n: 1, text: 'helper one' }, { n: 2, text: 'helper two' }, { n: 3, text: 'helper three' }]);
});

test('an end frees its number, and the next start takes the lowest free one', () => {
  const log = new HelperLog();
  log.push(started('a', 'one') + started('b', 'two') + started('c', 'three'));
  assert.equal(log.push(updated('b', 'completed')), true);
  assert.deepEqual(log.list(), [{ n: 1, text: 'one' }, { n: 3, text: 'three' }]);
  assert.equal(log.push(notified('b')), false); // its second end line changes nothing
  log.push(started('d', 'four'));
  assert.deepEqual(log.list(), [{ n: 1, text: 'one' }, { n: 2, text: 'four' }, { n: 3, text: 'three' }]);
  assert.equal(log.push(notified('a')), true);
  for (const status of ['failed', 'killed']) {
    const one = new HelperLog();
    one.push(started('x', 'x'));
    assert.equal(one.push(updated('x', status)), true, status);
    assert.deepEqual(one.list(), []);
  }
});

test('ended names the subagents that ended since it was last asked, a stopped one too, each once', () => {
  const log = new HelperLog();
  log.push(started('a', 'one') + started('b', 'two') + started('c', 'three'));
  assert.deepEqual(log.ended(), []);
  log.push(updated('a', 'killed') + notified('a') + notified('b'));
  assert.deepEqual(log.ended(), ['a', 'b']);
  assert.deepEqual(log.ended(), []); // said once
  log.push(started('../x', 'not a file name') + notified('../x') + updated('c', 'running'));
  assert.deepEqual(log.ended(), []); // such an id is never passed on, and a subagent that still runs has not ended
  log.push(notified('c'));
  log.clear();
  assert.deepEqual(log.ended(), []); // clear forgets these too
});

test('a line split over two reads counts once, when its end arrives', () => {
  const log = new HelperLog();
  const line = started('a', 'split line');
  assert.equal(log.push(line.slice(0, 40)), false);
  assert.deepEqual(log.list(), []);
  assert.equal(log.push(line.slice(40)), true);
  assert.deepEqual(log.list(), [{ n: 1, text: 'split line' }]);
});

test('only subagents count: other tasks, a running update, other lines and broken lines change nothing', () => {
  const log = new HelperLog();
  assert.equal(log.push(started('bash1', 'a long command', { task_type: 'local_bash' })), false);
  assert.equal(log.push('not json at all\n{"type":"assistant","message":{"content":[]}}\n\n[1,2]\nnull\n"text"\n'), false);
  assert.equal(log.push(started('', 'no id')), false);
  assert.equal(log.push(started('a', 'one')), true);
  assert.equal(log.push(started('a', 'one again')), false); // the same task twice
  assert.equal(log.push(updated('a', 'running')), false);
  assert.equal(log.push(JSON.stringify({ type: 'system', subtype: 'task_updated', task_id: 'a', patch: {} }) + '\n'), false);
  assert.equal(log.push(updated('never-started', 'completed')), false);
  assert.deepEqual(log.list(), [{ n: 1, text: 'one' }]);
});

test('a description that is not text shows as empty', () => {
  const log = new HelperLog();
  log.push(started('a', undefined) + started('b', 7));
  assert.deepEqual(log.list(), [{ n: 1, text: '' }, { n: 2, text: '' }]);
});

test('clear forgets everything, the half line too, and says whether anything was running', () => {
  const log = new HelperLog();
  assert.equal(log.clear(), false);
  log.push(started('a', 'one') + started('b', 'half').slice(0, 30));
  assert.equal(log.clear(), true);
  assert.deepEqual(log.list(), []);
  assert.equal(log.push(started('b', 'half').slice(30)), false); // the rest of a forgotten line is no line
  assert.deepEqual(log.list(), []);
});

test('the list for a report fits what ScrutifAI takes: numbers 1 to 8 only, each text cut to 200 characters', () => {
  // ScrutifAI refuses a whole report with a ninth subagent or a text over 2,000 characters, and with it the squares
  // of all the others. An agent with the owner's own switch (no limit) can run more than 8.
  const log = new HelperLog();
  for (let i = 1; i <= 10; i++) log.push(started(`t${i}`, i === 2 ? 'x'.repeat(3000) : `helper ${i}`));
  assert.equal(log.list().length, 10);
  const said = forReport(log.list());
  assert.deepEqual(said.map((h) => h.n), [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.equal(said[0].text, 'helper 1');
  assert.equal(said[1].text, 'x'.repeat(200));
  assert.deepEqual(forReport([]), []);
  assert.equal(log.list()[1].text.length, 3000); // the log's own list is not changed
});
