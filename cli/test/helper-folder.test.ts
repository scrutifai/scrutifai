// The helper kind `open_folder` (src/helper_folder.ts): the team page's Open folder on the person's own PC. A stand-in
// server gives the list and the bytes (folder-stand-in.ts), the home folder is a scratch folder and the file manager is
// a stand-in. Nothing here touches the real home folder or a real ScrutifAI.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runHelper, type HelperCall } from '../src/helper.ts';
import { MAX_FILES, OPEN_FOLDER, SAY, openFolderKind, registerFolderKinds, setFolderDeps, sizeText } from '../src/helper_folder.ts';
import { BIG_BYTES } from '../src/folder/copy.ts';
import { tempCtx, type TestCtx } from './helpers.ts';
import { SIGNATURE, STAND_IN_TOKEN, startStandIn, type StandIn, type StandInFile } from './folder-stand-in.ts';

const T0 = Date.UTC(2026, 11, 30, 10, 0, 0);
const TEAM = '123e4567-e89b-12d3-a456-426614174000';
const f = (path: string, data: string | Buffer, more: Partial<StandInFile> = {}): StandInFile =>
  ({ path: path.split('/'), data: Buffer.isBuffer(data) ? data : Buffer.from(data), time: T0, ...more });

interface World { s: StandIn; ctx: TestCtx; call: HelperCall; opened: string[]; root: string }

async function world(files: StandInFile[], body: (w: World) => Promise<void>, o: { platform?: NodeJS.Platform; free?: number | null; bigBytes?: number; fileManager?: number | null } = {}): Promise<void> {
  const s = await startStandIn(files, { id: TEAM, name: 'Grants' });
  const ctx = tempCtx({ platform: o.platform ?? 'win32', onPath: ['xdg-open'], env: { SystemRoot: 'C:\\Windows' } });
  mkdirSync(ctx.home, { recursive: true });
  const opened: string[] = [];
  const before = setFolderDeps({
    start: async (_file, _args, x) => { opened.push(x.cwd); return o.fileManager === undefined ? 0 : o.fileManager; },
    free: async () => (o.free === undefined ? 500 * 1024 ** 3 : o.free), tellMs: 20, ...(o.bigBytes !== undefined ? { bigBytes: o.bigBytes } : {}),
  });
  const call: HelperCall = {
    ctx, id: 'req-1', api: s.url, token: STAND_IN_TOKEN, progress: async () => undefined,
    deps: { fetch: (...a) => fetch(...a), openTerminal: () => undefined, runTeam: async () => 0, loginTimeoutMs: 1, loginPollMs: 1 },
  };
  try { await body({ s, ctx, call, opened, root: join(ctx.home, 'ScrutifAI') }); } finally {
    setFolderDeps(before);
    await s.close();
    ctx.cleanup();
  }
}
const asObj = (r: unknown) => r as { ok?: boolean; message?: string; result?: Record<string, unknown>; gone?: boolean };

test('the kind is registered as open_folder, and index.ts loads it', () => {
  const seen: [string, unknown][] = [];
  registerFolderKinds((kind, handler) => { seen.push([kind, handler]); });
  assert.deepEqual(seen, [[OPEN_FOLDER, openFolderKind]]);
  assert.equal(OPEN_FOLDER, 'open_folder');
  assert.match(readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8'), /import '\.\/helper_folder\.ts';/);
});

test('one press: the files are in <home>/ScrutifAI/<team name>/<computer> and that folder is opened', async () => {
  const files = [f('Lead/report.md', '# Report'), f('Lead/team/final/car.png', Buffer.alloc(70_000, 3)), f('W1/w1.txt', 'w1')];
  await world(files, async ({ s, call, opened, root }) => {
    const r = asObj(await openFolderKind({ team: TEAM, scope: 'all' }, call));
    assert.equal(r.ok, true, r.message);
    assert.deepEqual(readdirSync(root), ['Grants']);
    for (const x of files) assert.ok(readFileSync(join(root, 'Grants', ...x.path)).equals(x.data));
    assert.deepEqual(opened, [join(root, 'Grants')]);
    assert.deepEqual(r.result, { folder: 'ScrutifAI/Grants', files: 3, copied: 3, there: 0, kept: 0, failed: 0, opened: true });
    assert.equal(r.message, 'Opened the folder ScrutifAI/Grants of your user folder. 3 files copied.');
    assert.equal(s.progress[0], 'Looking at the files');
    assert.ok(s.progress.some((l) => /^Copying \d of 3 files$/.test(l)), s.progress.join(' | '));
    // the page's scope went to the server as the request's own: the helper asked by the request's id only
    assert.ok(s.calls.includes('GET /local/helper/req-1/files'));
    // a second press: nothing is fetched, and the folder opens again
    s.fetched.length = 0;
    const again = asObj(await openFolderKind({ team: TEAM, scope: 'all' }, call));
    assert.deepEqual(s.fetched, []);
    assert.deepEqual(again.result, { folder: 'ScrutifAI/Grants', files: 0, copied: 0, there: 3, kept: 0, failed: 0, opened: true });
    assert.equal(again.message, 'Opened the folder ScrutifAI/Grants of your user folder. Everything was there already.');
    assert.equal(opened.length, 2);
  });
});

test('a team with only the default name: the folder carries the day the team was started, made from the server\'s number', async () => {
  const started = Date.UTC(2026, 11, 30, 12, 0, 0);
  const d = new Date(started);
  const day = [d.getFullYear(), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')].join('-');
  await world([f('Lead/a.txt', 'a')], async ({ s, call, opened, root }) => {
    s.team = { id: TEAM, name: 'Team', started };
    const r = asObj(await openFolderKind({ team: TEAM, scope: 'all' }, call));
    assert.equal(r.ok, true, r.message);
    assert.deepEqual(readdirSync(root), [`Team ${day}`]);
    assert.equal(r.result?.folder, `ScrutifAI/Team ${day}`);
    assert.deepEqual(opened, [join(root, `Team ${day}`)]);
    // the next press finds the same folder, whatever the server says then
    s.team = { id: TEAM, name: 'Team', started: started + 40 * 86_400_000 };
    const again = asObj(await openFolderKind({ team: TEAM, scope: 'all' }, call));
    assert.equal(again.result?.folder, `ScrutifAI/Team ${day}`);
    assert.deepEqual(readdirSync(root), [`Team ${day}`]);
  });
  // a start that is not a number is never put in a name: the plain name stands
  await world([f('Lead/a.txt', 'a')], async ({ s, call, root }) => {
    s.team = { id: TEAM, name: 'Team', started: '..\\..\\outside' };
    const r = asObj(await openFolderKind({ team: TEAM, scope: 'all' }, call));
    assert.equal(r.ok, true, r.message);
    assert.deepEqual(readdirSync(root), ['Team']);
  });
  // a team with a name of its own keeps just that name
  await world([f('Lead/a.txt', 'a')], async ({ s, call, root }) => {
    s.team = { id: TEAM, name: 'Grants', started };
    asObj(await openFolderKind({ team: TEAM, scope: 'all' }, call));
    assert.deepEqual(readdirSync(root), ['Grants']);
  });
});

test('one computer or one folder: the folder that opens is that one, inside the team\'s own', async () => {
  await world([f('W1/docs/a.txt', 'a'), f('W1/docs/deep/b.txt', 'b')], async ({ s, call, opened, root }) => {
    s.open = ['W1', 'docs'];
    const r = asObj(await openFolderKind({ team: TEAM, scope: 'W1/docs' }, call));
    assert.deepEqual(opened, [join(root, 'Grants', 'W1', 'docs')]);
    assert.equal(r.result!.folder, 'ScrutifAI/Grants/W1/docs');
    // a place to open that is not there, or that tries to leave: the nearest real folder inside the team's own
    for (const open of [['W1', 'nothing-here'], ['..', '..'], ['W1', '../../..'], 'W1', [7], null]) {
      s.open = open as string[];
      opened.length = 0;
      await openFolderKind({ team: TEAM, scope: 'W1' }, call);
      assert.equal(opened.length, 1);
      assert.ok(opened[0] === join(root, 'Grants') || opened[0] === join(root, 'Grants', 'W1'), opened[0]);
    }
  });
});

test('pages of a long list are all read', async () => {
  const files = Array.from({ length: 23 }, (_, i) => f(`Lead/f${i}.txt`, `file ${i}`));
  await world(files, async ({ s, call, root }) => {
    s.pageSize = 5;
    const r = asObj(await openFolderKind({ team: TEAM, scope: 'all' }, call));
    assert.equal(r.result!.copied, 23);
    assert.equal(readdirSync(join(root, 'Grants', 'Lead')).length, 23);
    assert.equal(s.calls.filter((c) => c.startsWith('GET /local/helper/req-1/files')).length, 5);
  });
});

test('nothing the page sends is used as a name or a path, and a request that is not plain is refused before any call', async () => {
  await world([f('Lead/a.txt', 'a')], async ({ s, call, root, ctx }) => {
    for (const payload of [
      {}, { team: TEAM }, { scope: 'all' }, { team: '../../x', scope: 'all' }, { team: 'C:\\Users', scope: 'all' }, { team: 7, scope: 'all' },
      { team: TEAM, scope: '' }, { team: TEAM, scope: 7 }, { team: TEAM, scope: ['all'] }, { team: TEAM, scope: 'x'.repeat(1001) },
    ]) {
      const r = asObj(await openFolderKind(payload as Record<string, unknown>, call));
      assert.deepEqual([r.ok, r.message], [false, SAY.unknown], JSON.stringify(payload));
    }
    assert.deepEqual(s.calls, []);
    assert.ok(!existsSync(root));
    // a scope made to look like a path: it only ever goes to the server, which answers for the request's own scope
    const r = asObj(await openFolderKind({ team: TEAM, scope: '../../../Windows', folder: 'C:\\Windows', path: '/etc', name: undefined }, call));
    assert.equal(r.ok, true);
    assert.deepEqual(readdirSync(root), ['Grants']);
    assert.deepEqual(readdirSync(ctx.home).sort(), ['.scrutifai', 'ScrutifAI']);
    assert.ok(s.calls.every((c) => !c.includes('Windows') && !c.includes('etc')), 'the scope is not even sent: the server has it');
  });
});

test('the helper copies only from ScrutifAI on this PC', async () => {
  await world([f('Lead/a.txt', 'a')], async ({ s, call, root }) => {
    const r = asObj(await openFolderKind({ team: TEAM, scope: 'all' }, { ...call, api: 'https://files.example.com' }));
    assert.deepEqual([r.ok, r.message], [false, SAY.notThisPc]);
    assert.deepEqual(s.calls, []);
    assert.ok(!existsSync(root));
  });
});

test('before more than 2 GB is copied the person is asked once, and nothing is written until they say yes', async () => {
  assert.equal(BIG_BYTES, 2 * 1024 ** 3);
  // the list names big files: the question comes from the list alone, no byte is fetched
  const files = [f('Lead/film.mp4', 'x', { listed: 1.5 * 1024 ** 3 }), f('W1/model.blend', 'y', { listed: 1024 ** 3 }), f('W1/small.txt', 'small')];
  await world(files, async ({ s, call, root, opened }) => {
    const r = asObj(await openFolderKind({ team: TEAM, scope: 'all' }, call));
    assert.equal(r.ok, true);
    assert.deepEqual(r.result, { ask: 'big', files: 3, bytes: 2.5 * 1024 ** 3 + 5 });
    assert.equal(r.message, 'These are 3 files, 2.5 GB in all.');
    assert.deepEqual(s.fetched, []);
    assert.deepEqual(opened, []);
    assert.deepEqual(readdirSync(join(root, 'Grants')), [], 'no file is written before the answer');
  });
  // with the person's yes the copy runs (a small limit stands for 2 GB here)
  await world([f('Lead/a.bin', Buffer.alloc(4000, 1)), f('Lead/b.bin', Buffer.alloc(4000, 2))], async ({ s, call, root }) => {
    const asked = asObj(await openFolderKind({ team: TEAM, scope: 'all' }, call));
    assert.deepEqual(asked.result, { ask: 'big', files: 2, bytes: 8000 });
    assert.deepEqual(s.fetched, []);
    // only `true` is a yes
    for (const big of ['true', 1, {}]) assert.equal(asObj(await openFolderKind({ team: TEAM, scope: 'all', big }, call)).result!.ask, 'big');
    const r = asObj(await openFolderKind({ team: TEAM, scope: 'all', big: true }, call));
    assert.equal(r.result!.copied, 2);
    assert.equal(readdirSync(join(root, 'Grants', 'Lead')).length, 2);
    // what is there already does not count: a second press of a big team asks nothing
    const again = asObj(await openFolderKind({ team: TEAM, scope: 'all' }, call));
    assert.equal(again.result!.there, 2);
    assert.equal(again.result!.ask, undefined);
  }, { bigBytes: 5000 });
});

test('a copy the disk has no room for is not begun', async () => {
  await world([f('Lead/a.bin', Buffer.alloc(4000, 1))], async ({ s, call, root, opened }) => {
    const r = asObj(await openFolderKind({ team: TEAM, scope: 'all' }, call));
    assert.equal(r.ok, false);
    assert.equal(r.message, 'There is not enough room on this PC\'s disk. The files need 4 KB. 100 MB is free, and 200 MB of that must stay free.');
    assert.deepEqual(r.result, { room: { bytes: 4000, free: 100 * 1024 * 1024 + 1000 } });
    assert.deepEqual(s.fetched, []);
    assert.deepEqual(opened, []);
    assert.deepEqual(readdirSync(join(root, 'Grants')), []);
  }, { free: 100 * 1024 * 1024 + 1000 });
  // a PC that does not say how much room it has: the copy runs
  await world([f('Lead/a.bin', Buffer.alloc(4000, 1))], async ({ call }) => {
    assert.equal(asObj(await openFolderKind({ team: TEAM, scope: 'all' }, call)).result!.copied, 1);
  }, { free: null });
});

test('the page\'s Stop ends the copy: whole files stay, the rest is not fetched, and no end is reported', async () => {
  const files = Array.from({ length: 30 }, (_, i) => f(`Lead/f${String(i).padStart(2, '0')}.bin`, Buffer.alloc(20_000, i)));
  await world(files, async ({ s, call, root, opened, ctx }) => {
    s.delayMs = 40;
    s.stopAfterLines = 3; // "Looking at the files", then two lines of the count
    const r = asObj(await openFolderKind({ team: TEAM, scope: 'all' }, call));
    assert.equal(r.gone, true);
    assert.equal(r.ok, false);
    assert.equal(r.message, SAY.stopped);
    assert.deepEqual(opened, [], 'no folder is opened for a copy that was stopped');
    await new Promise((res) => setTimeout(res, 200));
    const left = readdirSync(join(root, 'Grants', 'Lead'));
    assert.ok(left.length < 30, `stopped after ${left.length}`);
    assert.ok(left.every((n) => /^f\d\d\.bin$/.test(n)), `only whole files: ${left.join(', ')}`);
    assert.ok(s.fetched.length < 30);
    assert.ok(ctx.lines.some((l) => l.startsWith('Open folder: stopped after ')));
    // the next press goes on from there
    s.stopped = false;
    s.stopAfterLines = undefined;
    s.delayMs = 0;
    s.fetched.length = 0;
    const again = asObj(await openFolderKind({ team: TEAM, scope: 'all' }, call));
    assert.equal(again.result!.there, left.length);
    assert.equal(again.result!.copied, 30 - left.length);
  });
});

test('a press that was stopped before the helper began does nothing', async () => {
  await world([f('Lead/a.txt', 'a')], async ({ s, call, root }) => {
    s.stopped = true;
    const r = asObj(await openFolderKind({ team: TEAM, scope: 'all' }, call));
    assert.equal(r.gone, true);
    assert.deepEqual(s.fetched, []);
    assert.ok(!existsSync(root));
  });
});

test('two presses for one team at once: the second is told to wait, another team is not held up', async () => {
  await world([f('Lead/a.bin', Buffer.alloc(1000, 1)), f('Lead/b.bin', Buffer.alloc(1000, 2))], async ({ s, call }) => {
    s.delayMs = 80;
    const first = openFolderKind({ team: TEAM, scope: 'all' }, call);
    const second = asObj(await openFolderKind({ team: TEAM.toUpperCase(), scope: 'Lead' }, call));
    assert.deepEqual([second.ok, second.message], [false, SAY.busy]);
    assert.equal(asObj(await first).result!.copied, 2);
    // free again afterwards
    assert.equal(asObj(await openFolderKind({ team: TEAM, scope: 'all' }, call)).ok, true);
  });
});

test('what the server says in plain words reaches the page, and anything else is one plain sentence', async () => {
  await world([f('Lead/a.txt', 'a')], async ({ s, call, root }) => {
    const notSaved = 'These files are not saved yet. Press Save files now, or stop the team, then try again.';
    s.listError = { status: 409, detail: notSaved };
    assert.deepEqual(asObj(await openFolderKind({ team: TEAM, scope: 'all' }, call)), { ok: false, message: notSaved });
    s.listError = { status: 404, detail: 'no such team' };
    assert.deepEqual(asObj(await openFolderKind({ team: TEAM, scope: 'all' }, call)), { ok: false, message: SAY.unknown });
    s.listError = { status: 500, detail: 'Traceback (most recent call last)' };
    assert.deepEqual(asObj(await openFolderKind({ team: TEAM, scope: 'all' }, call)), { ok: false, message: SAY.listFailed });
    assert.ok(!existsSync(root));
    s.listError = undefined;
    s.files.length = 0;
    assert.deepEqual(asObj(await openFolderKind({ team: TEAM, scope: 'all' }, call)), { ok: false, message: SAY.none });
    assert.ok(!existsSync(root), 'no empty folder is made for a team with no saved files');
  });
  assert.ok(MAX_FILES >= 100_000, 'a team can save over 100,000 files');
});

test('files that could not be copied and files of the person\'s that were kept are said at the end', async () => {
  const files = [f('Lead/a.txt', 'team a'), f('Lead/b.txt', 'b', { status: 404 }), f('Lead/c.txt', 'c', { url: 'https://elsewhere.example/c' })];
  await world(files, async ({ call, root }) => {
    mkdirSync(join(root, 'Grants', 'Lead'), { recursive: true });
    const r = asObj(await openFolderKind({ team: TEAM, scope: 'all' }, call));
    // the folder Grants was there and is not this team's: a new one
    assert.equal(r.result!.folder, 'ScrutifAI/Grants (2)');
    // the person changes a file, and the team's file changes on the server too
    writeFileSync(join(root, 'Grants (2)', 'Lead', 'a.txt'), 'my change');
    files[0] = f('Lead/a.txt', 'team a, second', { time: T0 + 60_000 });
    const again = asObj(await openFolderKind({ team: TEAM, scope: 'all' }, call));
    assert.deepEqual(again.result, { folder: 'ScrutifAI/Grants (2)', files: 3, copied: 1, there: 0, kept: 1, failed: 2, opened: true });
    assert.equal(again.message, 'Opened the folder ScrutifAI/Grants (2) of your user folder. 1 file copied. '
      + '1 file you changed was kept. The new copy has a number in its name. 2 files could not be copied. Press Open folder again.');
    assert.equal(readFileSync(join(root, 'Grants (2)', 'Lead', 'a.txt'), 'utf8'), 'my change');
    assert.equal(readFileSync(join(root, 'Grants (2)', 'Lead', 'a (2).txt'), 'utf8'), 'team a, second');
  });
});

test('a file the person changed while the team\'s file stayed as it was: the press copies nothing and says no copy was made', async () => {
  await world([f('Lead/a.txt', 'team a'), f('Lead/b.txt', 'team b')], async ({ s, call, root }) => {
    asObj(await openFolderKind({ team: TEAM, scope: 'all' }, call));
    writeFileSync(join(root, 'Grants', 'Lead', 'a.txt'), 'my change');
    s.fetched.length = 0;
    const again = asObj(await openFolderKind({ team: TEAM, scope: 'all' }, call));
    assert.deepEqual(s.fetched, []);
    assert.deepEqual(again.result, { folder: 'ScrutifAI/Grants', files: 0, copied: 0, there: 2, kept: 0, failed: 0, opened: true });
    assert.equal(again.message, 'Opened the folder ScrutifAI/Grants of your user folder. Everything was there already.');
    assert.equal(readFileSync(join(root, 'Grants', 'Lead', 'a.txt'), 'utf8'), 'my change');
    assert.deepEqual(readdirSync(join(root, 'Grants', 'Lead')).sort(), ['a.txt', 'b.txt']);
  });
});

test('a PC with no file manager: the files are copied and the person is told where they are', async () => {
  await world([f('Lead/a.txt', 'a')], async ({ call, opened }) => {
    const r = asObj(await openFolderKind({ team: TEAM, scope: 'all' }, call));
    assert.equal(r.ok, true);
    assert.equal(r.result!.opened, false);
    assert.equal(r.result!.copied, 1);
    assert.equal(r.message, 'The files are in the folder ScrutifAI/Grants of your user folder. ScrutifAI could not open it for you. 1 file copied.');
    assert.equal(opened.length, 1);
  }, { platform: 'linux', fileManager: 4 });
});

test('Linux: the same press, with xdg-open started inside the folder', async () => {
  await world([f('Lead/a.txt', 'a'), f('W1/b.txt', 'b')], async ({ call, opened, root }) => {
    const r = asObj(await openFolderKind({ team: TEAM, scope: 'all' }, call));
    assert.equal(r.result!.opened, true);
    assert.deepEqual(opened, [join(root, 'Grants')]);
    assert.equal(readFileSync(join(root, 'Grants', 'W1', 'b.txt'), 'utf8'), 'b');
  }, { platform: 'linux' });
});

test('no signed link and no signature is ever in the window, the page\'s lines, the answer or the record', async () => {
  const files = [f('Lead/a.txt', 'a'), f('Lead/b.txt', 'b', { status: 401 }), f('Lead/c.txt', 'c', { url: `https://elsewhere.example/c?sig=${SIGNATURE}` }),
    f('Lead/d.txt', 'dddd', { listed: 2 })];
  await world(files, async ({ s, call, ctx }) => {
    const r = await openFolderKind({ team: TEAM, scope: 'all' }, call);
    const said = JSON.stringify([r, s.progress, ctx.lines, readFileSync(join(ctx.home, '.scrutifai', 'folders', `${TEAM}.json`), 'utf8')]);
    for (const secret of [SIGNATURE, 'sig=', 'exp=', '/blob/', STAND_IN_TOKEN]) assert.ok(!said.includes(secret), `${secret} in ${said}`);
  });
});

test('through the helper itself: claimed, copied, opened and reported; a stopped one reports no end', async () => {
  await world([f('Lead/a.txt', 'aaa'), f('W1/b.txt', 'bbb')], async ({ s, ctx, root, opened }) => {
    const ac = new AbortController();
    const helper = runHelper(ctx, { api: s.url, token: STAND_IN_TOKEN, signal: ac.signal, pollMs: 10 });
    try {
      s.queue.push({ id: 'press-1', kind: 'open_folder', payload: { team: TEAM, scope: 'all' } });
      for (let n = 0; n < 400 && !s.done.has('press-1'); n++) await new Promise((r) => setTimeout(r, 15));
      const done = s.done.get('press-1');
      assert.ok(done, 'the helper reported the end');
      assert.equal(done.ok, true);
      assert.deepEqual(done.result, { folder: 'ScrutifAI/Grants', files: 2, copied: 2, there: 0, kept: 0, failed: 0, opened: true });
      assert.equal(readFileSync(join(root, 'Grants', 'W1', 'b.txt'), 'utf8'), 'bbb');
      assert.deepEqual(opened, [join(root, 'Grants')]);
      assert.ok(ctx.lines.includes('Opened the folder ScrutifAI/Grants of your user folder. 2 files copied.'));
      // a press the page stopped: the helper reports nothing for it, and says so in its own window only
      s.files.push(f('W1/c.txt', 'ccc'));
      s.stopped = true;
      const before = s.calls.length;
      s.queue.push({ id: 'press-2', kind: 'open_folder', payload: { team: TEAM, scope: 'all' } });
      for (let n = 0; n < 200 && !ctx.lines.includes(SAY.stopped); n++) await new Promise((r) => setTimeout(r, 15));
      assert.ok(ctx.lines.includes(SAY.stopped));
      await new Promise((r) => setTimeout(r, 100));
      assert.ok(!s.calls.slice(before).some((c) => c.includes('/press-2/done')), 'no end is sent for a request its asker ended');
      assert.ok(!ctx.lines.some((l) => l.includes('stopped waiting')), 'and the window does not say the app gave up');
    } finally { ac.abort(); await helper; }
  });
});

test('sizes as people read them', () => {
  assert.equal(sizeText(0), '0 KB');
  assert.equal(sizeText(4000), '4 KB');
  assert.equal(sizeText(5 * 1024 ** 2), '5 MB');
  assert.equal(sizeText(2.5 * 1024 ** 3), '2.5 GB');
  assert.equal(sizeText(300 * 1024 ** 3), '300 GB');
  assert.equal(SAY.copying(120, 3400), 'Copying 120 of 3,400 files');
  assert.equal(SAY.copying(1, 1), 'Copying 1 of 1 file');
});
