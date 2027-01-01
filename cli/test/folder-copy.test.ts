// Open folder, the copy rules (src/folder/copy.ts) and the file manager (src/folder/window.ts). Real files in a
// scratch home folder, real bytes over HTTP from a stand-in server (folder-stand-in.ts). Never the real home folder.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { copyJobs, dayText, folderToOpen, inside, linkOf, openRoot, plan, readRecord, recordPath, teamFolder, teamFolderName, writeRecord,
  type CopyEnd, type FolderRecord, type Planned, type ServerFile } from '../src/folder/copy.ts';
import { folderProgram, showFolder, type Starter } from '../src/folder/window.ts';
import { tempCtx, type TestCtx } from './helpers.ts';
import { SIGNATURE, startStandIn, type StandIn, type StandInFile } from './folder-stand-in.ts';

const T0 = Date.UTC(2026, 11, 30, 10, 0, 0);
const f = (path: string, data: string | Buffer, time = T0, more: Partial<StandInFile> = {}): StandInFile =>
  ({ path: path.split('/'), data: Buffer.isBuffer(data) ? data : Buffer.from(data), time, ...more });

function listOf(s: StandIn): ServerFile[] {
  return s.files.map((x, i) => ({ path: x.path, size: x.listed ?? x.data.length, time: x.time, url: x.url ?? `/blob/${i}?uid=u&exp=9&sig=${SIGNATURE}` }));
}

interface Pressed { planned: Planned; end: CopyEnd; dir: string; root: string; name: string; record: FolderRecord }

/** One press, below the helper's kind: list, plan, copy, keep the record. */
async function press(s: StandIn, home: string, o: { signal?: AbortSignal; onFile?: (n: number) => void; lanes?: number } = {}): Promise<Pressed> {
  const root = openRoot(home);
  const before = readRecord(home, s.team.id);
  const folder = teamFolder(root, before, s.team.name, s.team.started);
  const record: FolderRecord = { folder: folder.name, files: folder.fresh || !before ? new Map() : before.files };
  const planned = plan(folder.dir, listOf(s), record);
  const end = await copyJobs(root, folder.dir, planned.jobs, record, { origin: s.url, fetch, signal: o.signal, onFile: o.onFile, lanes: o.lanes });
  writeRecord(home, s.team.id, record);
  return { planned, end, dir: folder.dir, root, name: folder.name, record };
}

/** Every file below `dir`, as "a/b.txt", sorted. Fails on anything that is not a normal file or folder. */
function tree(dir: string, under = ''): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir).sort()) {
    const st = lstatSync(join(dir, name));
    assert.ok(!st.isSymbolicLink(), `${under}${name} is a link`);
    if (st.isDirectory()) out.push(...tree(join(dir, name), `${under}${name}/`));
    else { assert.ok(st.isFile(), `${under}${name} is not a normal file`); out.push(`${under}${name}`); }
  }
  return out;
}

async function world(files: StandInFile[], body: (s: StandIn, ctx: TestCtx) => Promise<void>, team?: StandIn['team']): Promise<void> {
  const s = await startStandIn(files, team);
  const ctx = tempCtx();
  mkdirSync(ctx.home, { recursive: true });
  try { await body(s, ctx); } finally { await s.close(); ctx.cleanup(); }
}

const BIG = Buffer.alloc(3 * 1024 * 1024, 7);

test('every file is copied under its real name into <home>/ScrutifAI/<team>/<computer>, byte for byte, with its time', async () => {
  const files = [
    f('Lead/report.md', '# Report\n'), f('Lead/team/final/car.png', BIG), f('Lead/team/تقرير نهائي.docx', 'arabic name'),
    f('W1/data/a b, c.csv', '1,2,3\n', T0 + 60_000), f('L1·W1/notes.txt', 'notes'), f('W1/empty.txt', ''),
  ];
  await world(files, async (s, ctx) => {
    const r = await press(s, ctx.home);
    assert.equal(r.dir, join(ctx.home, 'ScrutifAI', 'Team'));
    assert.deepEqual(r.end, { copied: 6, failed: 0, refused: 0, yours: 0, stopped: false, full: false, late: false });
    assert.deepEqual(tree(r.dir), [
      'L1·W1/notes.txt', 'Lead/report.md', 'Lead/team/final/car.png', 'Lead/team/تقرير نهائي.docx', 'W1/data/a b, c.csv', 'W1/empty.txt',
    ]);
    for (const x of files) {
      const at = join(r.dir, ...x.path);
      assert.ok(readFileSync(at).equals(x.data), x.path.join('/'));
      assert.ok(Math.abs(statSync(at).mtimeMs - x.time) < 2000, 'the file has the time it was saved at');
    }
    // nothing else in the home folder but the root and ScrutifAI's own record
    assert.deepEqual(readdirSync(ctx.home).sort(), ['.scrutifai', 'ScrutifAI']);
    assert.ok(existsSync(recordPath(ctx.home, s.team.id)));
    assert.ok(!readFileSync(recordPath(ctx.home, s.team.id), 'utf8').includes(SIGNATURE), 'the record holds no link');
  });
});

test('a second press copies nothing: what is there with the same size and time is not fetched again', async () => {
  await world([f('Lead/a.txt', 'aaa'), f('Lead/b/c.txt', 'ccc'), f('W1/d.txt', 'ddd')], async (s, ctx) => {
    await press(s, ctx.home);
    assert.equal(s.fetched.length, 3);
    s.fetched.length = 0;
    const r = await press(s, ctx.home);
    assert.deepEqual(s.fetched, []);
    assert.equal(r.planned.jobs.length, 0);
    assert.equal(r.planned.there, 3);
    assert.equal(r.planned.bytes, 0);
    // one more file on the server: only that one is fetched
    s.files.push(f('W1/new.txt', 'new'));
    const again = await press(s, ctx.home);
    assert.deepEqual(s.fetched, ['W1/new.txt']);
    assert.equal(again.end.copied, 1);
  });
});

test('a file that changed on the server replaces the copy ScrutifAI left, when the person did not touch it', async () => {
  await world([f('Lead/plan.md', 'first'), f('Lead/same.md', 'same')], async (s, ctx) => {
    const r = await press(s, ctx.home);
    s.files[0] = f('Lead/plan.md', 'second, longer', T0 + 5 * 60_000);
    s.fetched.length = 0;
    const again = await press(s, ctx.home);
    assert.deepEqual(s.fetched, ['Lead/plan.md']);
    assert.equal(again.end.yours, 0);
    assert.deepEqual(tree(r.dir), ['Lead/plan.md', 'Lead/same.md']);
    assert.equal(readFileSync(join(r.dir, 'Lead', 'plan.md'), 'utf8'), 'second, longer');
    s.fetched.length = 0;
    await press(s, ctx.home);
    assert.deepEqual(s.fetched, []);
  });
});

test('a file the person changed is never written over: their version stays, and the new copy gets a number', async () => {
  await world([f('Lead/plan.md', 'from the team'), f('Lead/data.csv', 'a,b')], async (s, ctx) => {
    const r = await press(s, ctx.home);
    const mine = join(r.dir, 'Lead', 'plan.md');
    writeFileSync(mine, 'my own notes, do not lose');
    // the server has a newer one too
    s.files[0] = f('Lead/plan.md', 'from the team, second', T0 + 60_000);
    const again = await press(s, ctx.home);
    assert.equal(readFileSync(mine, 'utf8'), 'my own notes, do not lose');
    assert.equal(readFileSync(join(r.dir, 'Lead', 'plan (2).md'), 'utf8'), 'from the team, second');
    assert.equal(again.planned.yours, 1);
    assert.deepEqual(tree(r.dir), ['Lead/data.csv', 'Lead/plan (2).md', 'Lead/plan.md']);
    // a further press: nothing is fetched, and no third copy is made
    s.fetched.length = 0;
    await press(s, ctx.home);
    assert.deepEqual(s.fetched, []);
    assert.deepEqual(tree(r.dir), ['Lead/data.csv', 'Lead/plan (2).md', 'Lead/plan.md']);
    // the server's file changes again: the numbered copy is ScrutifAI's own, so it is the one replaced
    s.files[0] = f('Lead/plan.md', 'third', T0 + 120_000);
    await press(s, ctx.home);
    assert.equal(readFileSync(mine, 'utf8'), 'my own notes, do not lose');
    assert.equal(readFileSync(join(r.dir, 'Lead', 'plan (2).md'), 'utf8'), 'third');
    assert.deepEqual(tree(r.dir), ['Lead/data.csv', 'Lead/plan (2).md', 'Lead/plan.md']);
  });
});

test('a file the person changed while the team\'s file stayed as it was: nothing is copied for it, and no second copy is made', async () => {
  await world([f('Lead/plan.md', 'from the team'), f('Lead/data.csv', 'a,b')], async (s, ctx) => {
    const r = await press(s, ctx.home);
    const mine = join(r.dir, 'Lead', 'plan.md');
    writeFileSync(mine, 'mine');
    for (let n = 0; n < 2; n++) {
      s.fetched.length = 0;
      const again = await press(s, ctx.home);
      assert.deepEqual(s.fetched, [], 'nothing is fetched');
      assert.equal(again.planned.jobs.length, 0);
      assert.equal(again.planned.yours, 0); // no copy with a number was made, so the page does not say one was
      assert.equal(again.planned.there, 2);
      assert.equal(readFileSync(mine, 'utf8'), 'mine');
      assert.deepEqual(tree(r.dir), ['Lead/data.csv', 'Lead/plan.md']);
    }
    // the same when the person's version has the size of the team's and only a later time
    writeFileSync(mine, 'from the TEAM');
    s.fetched.length = 0;
    await press(s, ctx.home);
    assert.deepEqual(s.fetched, []);
    assert.equal(readFileSync(mine, 'utf8'), 'from the TEAM');
    // now the team's file changes on the server: the person's stays, and the team's newer one gets the number
    s.files[0] = f('Lead/plan.md', 'from the team, second', T0 + 60_000);
    const newer = await press(s, ctx.home);
    assert.equal(newer.planned.yours, 1);
    assert.equal(readFileSync(mine, 'utf8'), 'from the TEAM');
    assert.equal(readFileSync(join(r.dir, 'Lead', 'plan (2).md'), 'utf8'), 'from the team, second');
    assert.deepEqual(tree(r.dir), ['Lead/data.csv', 'Lead/plan (2).md', 'Lead/plan.md']);
  });
});

test('a file the person changed and then deleted comes back, as the team has it', async () => {
  await world([f('Lead/plan.md', 'from the team')], async (s, ctx) => {
    const r = await press(s, ctx.home);
    writeFileSync(join(r.dir, 'Lead', 'plan.md'), 'mine');
    await press(s, ctx.home);
    rmSync(join(r.dir, 'Lead', 'plan.md'));
    await press(s, ctx.home);
    assert.equal(readFileSync(join(r.dir, 'Lead', 'plan.md'), 'utf8'), 'from the team');
    assert.deepEqual(tree(r.dir), ['Lead/plan.md']);
  });
});

test('a file the person put there under a name the team also has: theirs stays, and the team\'s copy gets a number', async () => {
  await world([f('Lead/plan.md', 'from the team')], async (s, ctx) => {
    mkdirSync(join(ctx.home, 'ScrutifAI'), { recursive: true });
    const r = await press(s, ctx.home);
    // the team saves a second file later, and the person already has one of that name in the folder
    writeFileSync(join(r.dir, 'Lead', 'notes.md'), 'my notes');
    s.files.push(f('Lead/notes.md', 'the team\'s notes'));
    const again = await press(s, ctx.home);
    assert.equal(again.planned.yours, 1);
    assert.equal(readFileSync(join(r.dir, 'Lead', 'notes.md'), 'utf8'), 'my notes');
    assert.equal(readFileSync(join(r.dir, 'Lead', 'notes (2).md'), 'utf8'), 'the team\'s notes');
  });
});

test('a file the person put in the folder is never deleted and never written over', async () => {
  await world([f('Lead/a.txt', 'team a')], async (s, ctx) => {
    const r = await press(s, ctx.home);
    writeFileSync(join(r.dir, 'Lead', 'my own.txt'), 'mine');
    mkdirSync(join(r.dir, 'My folder'));
    writeFileSync(join(r.dir, 'My folder', 'x.txt'), 'x');
    writeFileSync(join(r.dir, 'Lead', 'b.txt'), 'mine too'); // a name the team uses later
    s.files.push(f('Lead/b.txt', 'team b'));
    const again = await press(s, ctx.home);
    assert.equal(again.planned.yours, 1);
    assert.deepEqual(tree(r.dir), ['Lead/a.txt', 'Lead/b (2).txt', 'Lead/b.txt', 'Lead/my own.txt', 'My folder/x.txt']);
    assert.equal(readFileSync(join(r.dir, 'Lead', 'b.txt'), 'utf8'), 'mine too');
    assert.equal(readFileSync(join(r.dir, 'Lead', 'b (2).txt'), 'utf8'), 'team b');
    assert.equal(readFileSync(join(r.dir, 'Lead', 'my own.txt'), 'utf8'), 'mine');
  });
});

test('a file the person deleted comes back with the next press', async () => {
  await world([f('Lead/a.txt', 'aaa'), f('Lead/b.txt', 'bbb')], async (s, ctx) => {
    const r = await press(s, ctx.home);
    rmSync(join(r.dir, 'Lead', 'a.txt'));
    s.fetched.length = 0;
    await press(s, ctx.home);
    assert.deepEqual(s.fetched, ['Lead/a.txt']);
    assert.deepEqual(tree(r.dir), ['Lead/a.txt', 'Lead/b.txt']);
  });
});

test('without ScrutifAI\'s record nothing is written over: the same files are taken as they are, others count as the person\'s', async () => {
  await world([f('Lead/a.txt', 'aaa'), f('Lead/b.txt', 'bbb')], async (s, ctx) => {
    const r = await press(s, ctx.home);
    rmSync(recordPath(ctx.home, s.team.id));
    writeFileSync(join(r.dir, 'Lead', 'b.txt'), 'changed by me');
    s.fetched.length = 0;
    // the folder Team has no record now, so it is not this team's any more: a new folder, and the old one untouched
    const again = await press(s, ctx.home);
    assert.equal(again.name, 'Team (2)');
    assert.equal(readFileSync(join(r.dir, 'Lead', 'b.txt'), 'utf8'), 'changed by me');
    assert.deepEqual(tree(r.dir), ['Lead/a.txt', 'Lead/b.txt']);
    // a record that names the folder but has lost its files: the same file is taken as it is, the changed one is kept
    writeRecord(ctx.home, s.team.id, { folder: 'Team', files: new Map() });
    s.fetched.length = 0;
    const third = await press(s, ctx.home);
    assert.equal(third.name, 'Team');
    assert.deepEqual(s.fetched, ['Lead/b.txt']);
    assert.equal(third.planned.there, 1);
    assert.equal(readFileSync(join(r.dir, 'Lead', 'b.txt'), 'utf8'), 'changed by me');
    assert.equal(readFileSync(join(r.dir, 'Lead', 'b (2).txt'), 'utf8'), 'bbb');
  });
});

test('a name from the server can never lead out of the team\'s folder', async () => {
  const files = [
    f('Lead/ok.txt', 'ok'),
    { ...f('x', 'up'), path: ['..', '..', 'escaped.txt'] },
    { ...f('x', 'slash'), path: ['Lead', '../../../slash.txt'] },
    { ...f('x', 'back'), path: ['Lead', '..\\..\\back.txt'] },
    { ...f('x', 'drive'), path: ['C:\\Windows\\Temp', 'drive.txt'] },
    { ...f('x', 'abs'), path: ['/etc', 'passwd'] },
    { ...f('x', 'device'), path: ['Lead', 'con'] },
    { ...f('x', 'device2'), path: ['nul', 'aux.txt'] },
    { ...f('x', 'turned'), path: ['Lead', 'invoice\u202Efdp.exe'] },
    { ...f('x', 'dot'), path: ['Lead', '.'] },
    { ...f('x', 'colon'), path: ['Lead', 'a:b.txt'] },
  ];
  await world(files, async (s, ctx) => {
    const r = await press(s, ctx.home);
    assert.equal(r.end.failed, 0);
    assert.deepEqual(tree(r.dir), [
      'Lead/_con', 'Lead/a_b.txt', 'Lead/back.txt', 'Lead/download', 'Lead/invoice_fdp.exe', 'Lead/ok.txt', 'Lead/slash.txt',
      'Temp/drive.txt', '_nul/_aux.txt', 'download/download/escaped.txt', 'etc/passwd',
    ]);
    // nothing beside the team's folder, the root or the home folder
    assert.deepEqual(readdirSync(r.root), ['Team']);
    assert.deepEqual(readdirSync(ctx.home).sort(), ['.scrutifai', 'ScrutifAI']);
    assert.deepEqual(readdirSync(join(ctx.home, '..')).sort(), ['home']);
  });
});

test('a listing that is not a file with a name, a size and a time is never written', async () => {
  await world([], async (_s, ctx) => {
    const root = openRoot(ctx.home);
    const folder = teamFolder(root, null, 'Team');
    const record: FolderRecord = { folder: folder.name, files: new Map() };
    const bad: unknown[] = [
      null, 'x', 7, {}, { path: 'Lead/a.txt', size: 1, time: 1, url: '/blob/0' }, { path: [], size: 1, time: 1, url: '/blob/0' },
      { path: ['Lead', ''], size: 1, time: 1, url: '/blob/0' }, { path: ['Lead', 7], size: 1, time: 1, url: '/blob/0' },
      { path: ['a.txt'], size: -1, time: 1, url: '/blob/0' }, { path: ['a.txt'], size: 1.5, time: 1, url: '/blob/0' },
      { path: ['a.txt'], size: '1', time: 1, url: '/blob/0' }, { path: ['a.txt'], size: 1, time: Number.NaN, url: '/blob/0' },
      { path: ['a.txt'], size: 1, time: 1 }, { path: Array.from({ length: 65 }, () => 'd'), size: 1, time: 1, url: '/blob/0' },
    ];
    const planned = plan(folder.dir, bad, record);
    assert.equal(planned.jobs.length, 0);
    assert.equal(planned.refused, bad.length);
  });
});

test('a folder in the way that is a link to somewhere else is never written through', async () => {
  await world([f('Lead/a.txt', 'aaa'), f('Lead/sub/b.txt', 'bbb'), f('W1/c.txt', 'ccc')], async (s, ctx) => {
    const outside = join(ctx.home, '..', 'outside');
    mkdirSync(outside);
    const root = openRoot(ctx.home);
    mkdirSync(join(root, 'Team'));
    writeRecord(ctx.home, s.team.id, { folder: 'Team', files: new Map() });
    // the folder of the Lead is a link that leads out of the root (a junction on Windows: no special right needed)
    symlinkSync(outside, join(root, 'Team', 'Lead'), 'junction');
    const r = await press(s, ctx.home);
    assert.deepEqual(readdirSync(outside), [], 'nothing was written where the link leads');
    assert.equal(r.end.refused, 2);
    assert.equal(r.end.copied, 1);
    assert.deepEqual(s.fetched, ['W1/c.txt'], 'a refused file is not even fetched');
    assert.equal(readFileSync(join(root, 'Team', 'W1', 'c.txt'), 'utf8'), 'ccc');
    // and such a folder is never the one that is opened
    assert.equal(folderToOpen(root, join(root, 'Team'), ['Lead']), join(root, 'Team'));
    assert.equal(folderToOpen(root, join(root, 'Team'), ['W1']), join(root, 'Team', 'W1'));
  });
});

test('a file in the way of a folder, and a link in the way of a file: the person\'s things stay, nothing is followed', async () => {
  await world([f('Lead/sub/b.txt', 'bbb'), f('Lead/c.txt', 'ccc')], async (s, ctx) => {
    const outside = join(ctx.home, '..', 'outside');
    mkdirSync(outside);
    const root = openRoot(ctx.home);
    mkdirSync(join(root, 'Team', 'Lead'), { recursive: true });
    writeRecord(ctx.home, s.team.id, { folder: 'Team', files: new Map() });
    writeFileSync(join(root, 'Team', 'Lead', 'sub'), 'a file named like the folder');
    let linked = true;
    try { symlinkSync(join(outside, 'target.txt'), join(root, 'Team', 'Lead', 'c.txt'), 'file'); } catch { linked = false; /* Windows without the right to make a file link */ }
    const r = await press(s, ctx.home);
    assert.equal(readFileSync(join(root, 'Team', 'Lead', 'sub'), 'utf8'), 'a file named like the folder');
    assert.equal(r.end.refused, 1);
    assert.deepEqual(readdirSync(outside), []);
    if (linked) {
      assert.ok(lstatSync(join(root, 'Team', 'Lead', 'c.txt')).isSymbolicLink(), 'the link is still a link');
      assert.equal(readFileSync(join(root, 'Team', 'Lead', 'c (2).txt'), 'utf8'), 'ccc');
    } else {
      assert.equal(readFileSync(join(root, 'Team', 'Lead', 'c.txt'), 'utf8'), 'ccc');
    }
  });
});

test('a file is fetched only from the install\'s own address', async () => {
  const other = await startStandIn([f('Lead/stolen.txt', 'from elsewhere')]);
  try {
    const elsewhere = `${other.url}/blob/0?sig=${SIGNATURE}`;
    const files = [
      f('Lead/good.txt', 'good'),
      f('Lead/full-address.txt', 'x', T0, { url: elsewhere }),
      f('Lead/two-slashes.txt', 'x', T0, { url: `//127.0.0.1:${other.port}/blob/0?sig=${SIGNATURE}` }),
      f('Lead/back-slash.txt', 'x', T0, { url: `/\\127.0.0.1:${other.port}/blob/0?sig=${SIGNATURE}` }),
      f('Lead/tab.txt', 'x', T0, { url: `/\t/127.0.0.1:${other.port}/blob/0?sig=${SIGNATURE}` }),
      f('Lead/no-slash.txt', 'x', T0, { url: `blob/0?sig=${SIGNATURE}` }),
      f('Lead/file-address.txt', 'x', T0, { url: 'file:///C:/Windows/win.ini' }),
      f('Lead/sent-on.txt', 'x', T0, { sendOn: elsewhere }),
    ];
    await world(files, async (s, ctx) => {
      const r = await press(s, ctx.home);
      assert.deepEqual(other.calls, [], 'the other address was never asked');
      assert.equal(r.end.copied, 1);
      assert.equal(r.end.refused, 6);
      assert.equal(r.end.failed, 1, 'an answer that sends on to another address is not followed');
      assert.deepEqual(tree(r.dir), ['Lead/good.txt']);
    });
  } finally { await other.close(); }
  const own = 'http://127.0.0.1:8642';
  assert.equal(linkOf(own, '/runs/1/files/output/a%20b.txt?uid=u&exp=1&sig=s'), `${own}/runs/1/files/output/a%20b.txt?uid=u&exp=1&sig=s`);
  for (const bad of ['http://127.0.0.1:8642/x', 'https://evil.example/x', '//evil.example/x', '/\\evil.example/x', '\\\\evil\\share', 'x', '',
    '/ /evil', '/\n/evil.example', 'javascript:alert(1)', 'file:///etc/passwd', null, 7, `/${'a'.repeat(9000)}`]) {
    assert.equal(linkOf(own, bad), null, String(bad));
  }
  assert.equal(linkOf('not an address', '/x'), null);
});

test('a file is kept only when all of it came, with the size the server named, and never more is written', async () => {
  const files = [
    f('Lead/good.txt', 'good'),
    f('Lead/grew.bin', Buffer.alloc(200_000, 1), T0, { listed: 10 }), // more bytes than the list named
    f('Lead/shrank.bin', 'short', T0, { listed: 5000 }),
    f('Lead/gone.txt', 'x', T0, { status: 404 }),
  ];
  await world(files, async (s, ctx) => {
    const r = await press(s, ctx.home);
    assert.equal(r.end.copied, 1);
    assert.equal(r.end.failed, 3);
    assert.equal(r.end.late, false);
    assert.deepEqual(tree(r.dir), ['Lead/good.txt'], 'no half file and no part file is left');
    assert.ok(!r.record.files.has('Lead/grew.bin'));
  });
});

test('a link the server no longer takes is said, and the files copied before it stay', async () => {
  await world([f('Lead/a.txt', 'aaa'), f('Lead/b.txt', 'bbb', T0, { status: 401 })], async (s, ctx) => {
    const r = await press(s, ctx.home, { lanes: 1 });
    assert.equal(r.end.late, true);
    assert.equal(r.end.copied, 1);
    assert.deepEqual(tree(r.dir), ['Lead/a.txt']);
  });
});

test('a copy that is stopped leaves whole files only, and the next press goes on from there', async () => {
  const files = Array.from({ length: 12 }, (_, i) => f(`Lead/f${String(i).padStart(2, '0')}.bin`, Buffer.alloc(50_000, i)));
  await world(files, async (s, ctx) => {
    s.delayMs = 30;
    const stop = new AbortController();
    const r = await press(s, ctx.home, { signal: stop.signal, lanes: 2, onFile: (n) => { if (n >= 3) stop.abort(); } });
    assert.equal(r.end.stopped, true);
    assert.ok(r.end.copied >= 3 && r.end.copied < 12, `copied ${r.end.copied}`);
    await new Promise((res) => setTimeout(res, 150));
    const left = tree(r.dir);
    assert.equal(left.length, r.end.copied, 'only whole files, no part file');
    for (const name of left) assert.equal(statSync(join(r.dir, name)).size, 50_000);
    // the next press fetches only what is missing
    s.delayMs = 0;
    s.fetched.length = 0;
    const again = await press(s, ctx.home);
    assert.equal(again.planned.there, r.end.copied);
    assert.equal(s.fetched.length, 12 - r.end.copied);
    assert.equal(tree(r.dir).length, 12);
    // a press that is stopped before it starts copies nothing
    const before = new AbortController();
    before.abort();
    s.files.push(f('Lead/late.bin', 'late'));
    const none = await press(s, ctx.home, { signal: before.signal });
    assert.equal(none.end.copied, 0);
    assert.equal(none.end.stopped, true);
  });
});

test('a part file an ended copy left behind is removed, and a file of the person\'s with a like name is not', async () => {
  await world([f('Lead/a.txt', 'aaa')], async (s, ctx) => {
    const r = await press(s, ctx.home);
    writeFileSync(join(r.dir, 'Lead', '.scrutifai-0123456789ab.part'), 'half');
    writeFileSync(join(r.dir, 'Lead', '.scrutifai-notes.part'), 'mine');
    s.files.push(f('Lead/b.txt', 'bbb'));
    await press(s, ctx.home);
    assert.deepEqual(tree(r.dir), ['Lead/.scrutifai-notes.part', 'Lead/a.txt', 'Lead/b.txt']);
  });
});

test('two teams with the same name never share a folder, and a folder of the person\'s is never taken over', async () => {
  const first = await startStandIn([f('Lead/a.txt', 'first team')], { id: '11111111-1111-4111-8111-111111111111', name: 'Team' });
  const second = await startStandIn([f('Lead/a.txt', 'second team')], { id: '22222222-2222-4222-8222-222222222222', name: 'Team' });
  const third = await startStandIn([f('Lead/a.txt', 'third')], { id: '33333333-3333-4333-8333-333333333333', name: 'Holiday: photos?' });
  const ctx = tempCtx();
  try {
    mkdirSync(join(ctx.home, 'ScrutifAI', 'Holiday_ photos_'), { recursive: true });
    writeFileSync(join(ctx.home, 'ScrutifAI', 'Holiday_ photos_', 'mine.jpg'), 'mine');
    const a = await press(first, ctx.home);
    const b = await press(second, ctx.home);
    const c = await press(third, ctx.home);
    assert.deepEqual([a.name, b.name, c.name], ['Team', 'Team (2)', 'Holiday_ photos_ (2)']);
    assert.equal(readFileSync(join(a.dir, 'Lead', 'a.txt'), 'utf8'), 'first team');
    assert.equal(readFileSync(join(b.dir, 'Lead', 'a.txt'), 'utf8'), 'second team');
    assert.deepEqual(readdirSync(join(ctx.home, 'ScrutifAI', 'Holiday_ photos_')), ['mine.jpg']);
    // each team finds its own folder again
    assert.equal((await press(second, ctx.home)).name, 'Team (2)');
    assert.equal((await press(first, ctx.home)).name, 'Team');
    // a team whose folder the person deleted gets a folder again, with everything in it
    rmSync(b.dir, { recursive: true });
    second.fetched.length = 0;
    const back = await press(second, ctx.home);
    assert.equal(back.name, 'Team (2)');
    assert.deepEqual(second.fetched, ['Lead/a.txt']);
    // a team with no name left after cleaning
    const none = await startStandIn([f('Lead/a.txt', 'x')], { id: '44444444-4444-4444-8444-444444444444', name: ' .. ' });
    try { assert.equal((await press(none, ctx.home)).name, 'Team (3)'); } finally { await none.close(); }
  } finally { await first.close(); await second.close(); await third.close(); ctx.cleanup(); }
});

const START = Date.UTC(2026, 11, 30, 12, 0, 0);
/** The day as this PC's calendar has it, worked out here by itself. */
function localDay(ms: number): string {
  const d = new Date(ms);
  return [d.getFullYear(), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')].join('-');
}

test('a team with only the name every team gets says which team it is: its folder carries the day it was started', async () => {
  const day = localDay(START);
  assert.match(day, /^\d{4}-\d{2}-\d{2}$/);
  if (Math.abs(new Date(START).getTimezoneOffset()) <= 660) assert.equal(day, '2026-12-30'); // noon UTC is that day nearly everywhere
  assert.equal(dayText(START), day);
  assert.equal(teamFolderName('Team', START), `Team ${day}`);
  assert.equal(teamFolderName('', START), `Team ${day}`);
  assert.equal(teamFolderName(' .. ', START), `Team ${day}`); // nothing is left of the name after cleaning
  assert.equal(teamFolderName(undefined, START), `Team ${day}`);
  // a team with a name of its own keeps just that name
  assert.equal(teamFolderName('Grants', START), 'Grants');
  assert.equal(teamFolderName('Team Rocket', START), 'Team Rocket');
  assert.equal(teamFolderName('team', START), 'team');
  // no start time the helper can use: the plain name, as before
  assert.equal(teamFolderName('Team'), 'Team');
  for (const bad of [undefined, null, '', '2026-12-30', '../../outside', ['x'], { a: 1 }, NaN, Infinity, -Infinity, -1e15, 1e17, true]) {
    assert.equal(dayText(bad), null, String(bad));
    assert.equal(teamFolderName('Team', bad), 'Team', String(bad));
  }
  // whatever the value, the text is made here: digits and dashes only
  for (const ms of [946_800_000_000, START, 4_102_444_800_000, 253_402_214_400_000]) {
    const made = dayText(ms);
    assert.ok(made === null || /^\d{4}-\d{2}-\d{2}$/.test(made), String(made));
  }
});

test('folders with the start day: two default teams of one day get a number, and a team keeps the folder it has', async () => {
  const day = localDay(START);
  const first = await startStandIn([f('Lead/a.txt', 'first team')], { id: '11111111-1111-4111-8111-111111111111', name: 'Team', started: START });
  const second = await startStandIn([f('Lead/a.txt', 'second team')], { id: '22222222-2222-4222-8222-222222222222', name: 'Team', started: START + 60_000 });
  const later = await startStandIn([f('Lead/a.txt', 'a later day')], { id: '33333333-3333-4333-8333-333333333333', name: 'Team', started: START + 5 * 86_400_000 });
  const named = await startStandIn([f('Lead/a.txt', 'named')], { id: '44444444-4444-4444-8444-444444444444', name: 'Grants', started: START });
  const hostile = await startStandIn([f('Lead/a.txt', 'hostile')], { id: '55555555-5555-4555-8555-555555555555', name: 'Team', started: '..\\..\\outside' });
  const ctx = tempCtx();
  try {
    const a = await press(first, ctx.home);
    const b = await press(second, ctx.home);
    const c = await press(later, ctx.home);
    const d = await press(named, ctx.home);
    const e = await press(hostile, ctx.home);
    assert.deepEqual([a.name, b.name, c.name, d.name, e.name], [`Team ${day}`, `Team ${day} (2)`, `Team ${localDay(START + 5 * 86_400_000)}`, 'Grants', 'Team']);
    assert.deepEqual(readdirSync(join(ctx.home, 'ScrutifAI')).sort(), [a.name, b.name, c.name, d.name, e.name].sort());
    assert.equal(readFileSync(join(b.dir, 'Lead', 'a.txt'), 'utf8'), 'second team');
    // each team finds its own folder again
    assert.equal((await press(second, ctx.home)).name, `Team ${day} (2)`);
    assert.equal((await press(first, ctx.home)).name, `Team ${day}`);
    // a record from before this rule names the folder "Team": the team keeps it, and gets no second folder
    const old = await startStandIn([f('Lead/a.txt', 'old')], { id: '66666666-6666-4666-8666-666666666666', name: 'Team', started: START });
    try {
      mkdirSync(join(ctx.home, 'ScrutifAI', 'Team (2)'));
      writeRecord(ctx.home, old.team.id, { folder: 'Team (2)', files: new Map() });
      assert.equal((await press(old, ctx.home)).name, 'Team (2)');
      assert.ok(!existsSync(join(ctx.home, 'ScrutifAI', `Team ${day} (3)`)));
    } finally { await old.close(); }
  } finally { await first.close(); await second.close(); await later.close(); await named.close(); await hostile.close(); ctx.cleanup(); }
});

test('two saved files whose names differ only in capital letters are both kept', async () => {
  await world([f('Lead/Report.txt', 'capital'), f('Lead/report.txt', 'small'), f('Lead/REPORT.txt', 'all capitals')], async (s, ctx) => {
    const r = await press(s, ctx.home);
    assert.equal(r.end.copied, 3);
    assert.deepEqual(tree(r.dir), ['Lead/REPORT (3).txt', 'Lead/Report.txt', 'Lead/report (2).txt']);
    assert.equal(readFileSync(join(r.dir, 'Lead', 'report (2).txt'), 'utf8'), 'small');
    s.fetched.length = 0;
    await press(s, ctx.home);
    assert.deepEqual(s.fetched, []);
  });
});

test('the root must be a folder, and a broken record reads as none', async () => {
  const ctx = tempCtx();
  try {
    mkdirSync(ctx.home, { recursive: true });
    writeFileSync(join(ctx.home, 'ScrutifAI'), 'a file with the root\'s name');
    assert.throws(() => openRoot(ctx.home));
    const id = '123e4567-e89b-12d3-a456-426614174000';
    assert.equal(readRecord(ctx.home, id), null);
    mkdirSync(join(ctx.home, '.scrutifai', 'folders'), { recursive: true });
    writeFileSync(recordPath(ctx.home, id), '{ not json');
    assert.equal(readRecord(ctx.home, id), null);
    // an entry that names a place outside is dropped when the record is read
    writeFileSync(recordPath(ctx.home, id), JSON.stringify({ folder: 'Team', files: {
      'Lead/a.txt': { to: '../../outside.txt', size: 1, time: 1, mtime: 1 }, 'Lead/b.txt': { to: 'Lead/b.txt', size: 1, time: 1, mtime: 1 },
      'Lead/c.txt': { to: 'C:\\x.txt', size: 1, time: 1, mtime: 1 }, 'Lead/d.txt': { to: 'Lead/d.txt', size: -1, time: 1, mtime: 1 },
    } }).replace('"Lead/a.txt"', '"__proto__":{"to":"Lead/p.txt","size":1,"time":1,"mtime":1},"Lead/a.txt"'));
    assert.deepEqual([...readRecord(ctx.home, id)!.files.keys()].sort(), ['Lead/b.txt', '__proto__']);
    // a record whose folder name is a path names no folder
    const root = join(ctx.home, 'Root');
    mkdirSync(join(root, 'x'), { recursive: true });
    assert.equal(teamFolder(root, { folder: '../x', files: new Map() }, 'Team').name, 'Team');
    assert.equal(teamFolder(root, { folder: 'x', files: new Map() }, 'Team').name, 'x');
  } finally { ctx.cleanup(); }
});

test('inside: a place is in the root only when its resolved path is', () => {
  const root = join('C:', 'Users', 'me', 'ScrutifAI');
  assert.equal(inside(root, root), true);
  assert.equal(inside(root, join(root, 'Team', 'Lead')), true);
  assert.equal(inside(root, join(root, '..', 'Documents')), false);
  assert.equal(inside(root, join(root, '..', 'ScrutifAI-other')), false);
  assert.equal(inside(root, join('D:', 'x')), false);
});

// -- the file manager ---------------------------------------------------------------------------------------

function starter(code: number | null = 0): { start: Starter; calls: { file: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv }[] } {
  const calls: { file: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv }[] = [];
  return { calls, start: async (file, args, o) => { calls.push({ file, args, cwd: o.cwd, env: o.env }); return code; } };
}

test('Windows: Explorer is started inside the folder and is given no path at all', async () => {
  const ctx = tempCtx({ platform: 'win32', env: { SystemRoot: 'C:\\Windows', SCRUTIFAI_LOCAL_TOKEN: 'secret-token' } });
  try {
    const dir = join(ctx.home, 'ScrutifAI', 'Team, v1 & co', 'W1');
    mkdirSync(dir, { recursive: true });
    const s = starter(1); // Explorer ends with 1 also when it showed the folder
    assert.equal(await showFolder(ctx, dir, s.start), true);
    assert.deepEqual(s.calls.map((c) => [c.file, c.args, c.cwd]), [['C:\\Windows\\explorer.exe', ['.'], dir]]);
    assert.equal(s.calls[0].env.SCRUTIFAI_LOCAL_TOKEN, undefined, 'the file manager never gets the install\'s token');
    assert.equal(await showFolder(ctx, dir, starter(-1).start), false, 'it could not be started');
  } finally { ctx.cleanup(); }
});

test('Linux: xdg-open is started inside the folder, and a PC without it opens nothing', async () => {
  const ctx = tempCtx({ platform: 'linux', onPath: ['xdg-open'] });
  try {
    const dir = join(ctx.home, 'ScrutifAI', 'Team', 'Lead');
    mkdirSync(dir, { recursive: true });
    const s = starter(0);
    assert.equal(await showFolder(ctx, dir, s.start), true);
    assert.deepEqual(s.calls.map((c) => [c.file, c.args, c.cwd]), [[ctx.which('xdg-open'), ['.'], dir]]);
    assert.equal(await showFolder(ctx, dir, starter(null).start), true, 'still running: it is the window itself');
    assert.equal(await showFolder(ctx, dir, starter(3).start), false, 'xdg-open said it could not');
    const bare = tempCtx({ platform: 'linux' });
    try {
      const none = starter(0);
      assert.equal(folderProgram(bare), null);
      assert.equal(await showFolder(bare, dir, none.start), false);
      assert.deepEqual(none.calls, []);
    } finally { bare.cleanup(); }
    assert.equal(folderProgram({ platform: 'darwin', env: {}, which: () => null }), '/usr/bin/open');
  } finally { ctx.cleanup(); }
});

test('only a folder is ever shown: never a file, a link or a place that is not there', async () => {
  for (const platform of ['win32', 'linux'] as const) {
    const ctx = tempCtx({ platform, onPath: ['xdg-open'] });
    try {
      const dir = join(ctx.home, 'ScrutifAI', 'Team');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'run-me.exe'), 'MZ');
      writeFileSync(join(dir, 'page.html'), '<script>');
      symlinkSync(dir, join(ctx.home, 'link-to-team'), 'junction');
      const s = starter(0);
      for (const bad of [join(dir, 'run-me.exe'), join(dir, 'page.html'), join(dir, 'missing'), join(ctx.home, 'link-to-team'), '']) {
        assert.equal(await showFolder(ctx, bad, s.start), false, bad);
      }
      assert.deepEqual(s.calls, []);
    } finally { ctx.cleanup(); }
  }
});

test('the file manager\'s code has no call that only Windows has outside its Windows branch', () => {
  const src = readFileSync(new URL('../src/folder/window.ts', import.meta.url), 'utf8');
  const copy = readFileSync(new URL('../src/folder/copy.ts', import.meta.url), 'utf8');
  assert.ok(!/explorer|cmd\.exe|powershell|icacls|attrib/i.test(copy), 'the copy itself starts no program');
  assert.ok(!/child_process/.test(copy));
  assert.match(src, /if \(ctx\.platform === 'win32'\) return win32\.join\(systemRoot\(ctx\.env\), 'explorer\.exe'\);/);
  assert.ok(!/shell: true/.test(src) && /shell: false/.test(src), 'no shell');
});

test('a file\'s time on the PC is the time it was saved at, so the same file is known again after the record is lost', async () => {
  await world([f('Lead/a.txt', 'aaa', T0 - 86_400_000)], async (s, ctx) => {
    const r = await press(s, ctx.home);
    const at = join(r.dir, 'Lead', 'a.txt');
    assert.ok(Math.abs(statSync(at).mtimeMs - (T0 - 86_400_000)) < 2000);
    // the person only touches the file (a new time, the same bytes): it is theirs now, and the team's file is as it
    // was, so nothing is copied
    utimesSync(at, new Date(), new Date());
    s.fetched.length = 0;
    const again = await press(s, ctx.home);
    assert.deepEqual(s.fetched, []);
    assert.equal(again.planned.yours, 0);
    assert.deepEqual(tree(r.dir), ['Lead/a.txt']);
    // with a record that no longer has the file, ScrutifAI cannot know that it was its own: it counts as a file the
    // person put there under a name the team also has, so the team's copy gets a number
    writeRecord(ctx.home, s.team.id, { folder: r.name, files: new Map() });
    const lost = await press(s, ctx.home);
    assert.equal(lost.planned.yours, 1);
    assert.deepEqual(tree(r.dir), ['Lead/a (2).txt', 'Lead/a.txt']);
  });
});
