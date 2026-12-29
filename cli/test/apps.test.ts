// `scrutifai apps`, `apps add` and `apps remove` (src/apps.ts), and the list the app's own page gets. Docker and the
// packs are stand-ins (image-world.ts): nothing here builds a real image or reads the real home folder.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { appsCommand, appsStatus, SAY as APPS_SAY } from '../src/apps.ts';
import { LOCAL_IMAGE, lockFileOf, readApps, saveApps } from '../src/image.ts';
import { main } from '../src/index.ts';
import { fail, pc, type Pc } from './image-world.ts';

const text = (p: Pc) => p.ctx.lines.join('\n');
const forget = (p: Pc) => { p.ctx.lines.length = 0; };
/** The stand-in Docker of image-world.ts, which also answers the questions `apps add` asks before it builds. */
const run = (p: Pc, ...args: string[]) => appsCommand(p.ctx, args);

test('apps: the list, by kind, with each pack\'s size, what is on the computers, and how to add and remove', async () => {
  const p = pc();
  try {
    await p.go({ apps: 'recommended' });
    assert.equal(await run(p), 0);
    assert.deepEqual(p.ctx.lines, [
      'The programs your computers can have. Your choice now: Recommended.',
      '',
      '3D, rendering and BIM',
      '  installed  beta   Beta (600 MB): A 3D program.',
      'Graphics and photo',
      '             addon  Addon (for Zeta) (40 MB): More brushes for Zeta. Needs Zeta.',
      '  installed  zeta   Zeta (1.4 GB): A drawing program.',
      'Office and documents',
      '             alpha  Alpha Calc (300 MB): A sums program.',
      '             deep   Deep: Needs two others. Needs Addon (for Zeta) and Alpha Calc. Not tested yet, it may fail.',
      '',
      'Every computer also has a browser, LibreOffice, Python and the everyday tools.',
      'Add a program:     npx scrutifai apps add <name>',
      'Remove a program:  npx scrutifai apps remove <name>',
      'More programs, made by other people: npx scrutifai apps community',
    ]);
    // listing changes nothing and builds nothing
    assert.equal(p.w.builds.length, 1);
  } finally { p.done(); }
});

test('apps: a pack that could not be installed, and one that is chosen but not built yet, say so', async () => {
  const p = pc();
  try {
    p.w.onBuild = (_b, n) => (n === 1 ? { out: '#7 [stage-0 4/9] RUN x bash /packs/zeta/install.sh\n#7 ERROR: process "/bin/sh -c bash /packs/zeta/install.sh" did not complete successfully: exit code: 1\n', result: fail() } : undefined);
    await p.go({ apps: 'recommended' });
    forget(p);
    await run(p);
    assert.ok(p.ctx.lines.includes('  installed  beta   Beta (600 MB): A 3D program.'));
    assert.ok(p.ctx.lines.includes('  failed     zeta   Zeta (1.4 GB): A drawing program.'));
    assert.ok(p.ctx.lines.includes('"failed" programs could not be installed the last time. Try one again with: npx scrutifai apps add <name>'));
    // the image is gone from Docker: nothing is installed, the chosen ones wait for the next start
    p.w.images.delete(LOCAL_IMAGE);
    forget(p);
    await run(p);
    assert.ok(p.ctx.lines.includes('  chosen     beta   Beta (600 MB): A 3D program.'));
    assert.ok(p.ctx.lines.includes('"chosen" programs are set up the next time ScrutifAI starts: npx scrutifai start'));
  } finally { p.done(); }
});

test('apps before ScrutifAI was ever started here: the list, nothing marked, and how to start', async () => {
  const p = pc();
  try {
    rmSync(join(p.inst.dir, '.env'));
    assert.equal(await run(p), 0);
    assert.equal(p.ctx.lines[0], 'The programs your computers can have.');
    assert.ok(p.ctx.lines.includes('             beta   Beta (600 MB): A 3D program.'));
    assert.equal(p.ctx.lines.at(-1), 'ScrutifAI is not set up on this PC yet. Start it and choose: npx scrutifai start');
    assert.equal(await run(p, 'add', 'beta'), 1);
    assert.equal(p.ctx.lines.at(-1), 'ScrutifAI is not set up on this PC. Start it with: npx scrutifai start');
  } finally { p.done(); }
});

test('apps add: adds to the choice, builds, and says that running computers keep what they have', async () => {
  const p = pc();
  try {
    await p.go({ apps: 'recommended' });
    forget(p);
    assert.equal(await run(p, 'add', 'Alpha Calc'), 0);
    assert.deepEqual(readApps(p.inst.dir).choice, ['beta', 'zeta', 'alpha'], 'Recommended became a list of its own with the new one');
    assert.deepEqual(readApps(p.inst.dir).built?.packs, ['beta', 'zeta', 'alpha']);
    assert.equal(p.w.builds.length, 2);
    assert.deepEqual(p.ctx.lines, [
      'Setting up 3 programs for your computers, about 2.3 GB on your disk. This is done once. It downloads a lot and can take a long time.',
      'Your computers now have: Beta, Zeta, Alpha Calc.',
      'Computers that are running now keep the programs they started with. New computers get the new set.',
    ]);
    // several at once, and one that is there already
    forget(p);
    assert.equal(await run(p, 'add', 'zeta', 'addon'), 0);
    assert.deepEqual(readApps(p.inst.dir).choice, ['beta', 'zeta', 'alpha', 'addon']);
    forget(p);
    assert.equal(await run(p, 'add', 'beta'), 0);
    assert.deepEqual(p.ctx.lines, ['Beta is already on your computers.']);
    assert.equal(p.w.builds.length, 3);
  } finally { p.done(); }
});

test('apps add tries a pack that failed again', async () => {
  const p = pc();
  try {
    p.w.onBuild = (_b, n) => (n === 1 ? { out: '#7 [stage-0 4/9] RUN x bash /packs/zeta/install.sh\n#7 ERROR: process "/bin/sh -c bash /packs/zeta/install.sh" did not complete successfully: exit code: 1\n', result: fail() } : undefined);
    await p.go({ apps: 'recommended' });
    assert.deepEqual(readApps(p.inst.dir).built?.failed, ['zeta']);
    forget(p);
    assert.equal(await run(p, 'add', 'zeta'), 0);
    assert.deepEqual(readApps(p.inst.dir).built, { ...readApps(p.inst.dir).built!, packs: ['beta', 'zeta'], failed: [] });
    assert.equal(readApps(p.inst.dir).choice, 'recommended', 'the choice itself did not change');
    assert.equal(p.w.builds.length, 3);
    // and when it fails again the command says so with a failing exit code
    p.w.images.delete(LOCAL_IMAGE);
    p.w.onBuild = (b) => (b.dockerfile.includes('/packs/zeta/') ? { out: '#7 [stage-0 4/9] RUN x bash /packs/zeta/install.sh\n#7 ERROR: process "/bin/sh -c bash /packs/zeta/install.sh" did not complete successfully: exit code: 1\n', result: fail() } : undefined);
    forget(p);
    assert.equal(await run(p, 'add', 'zeta'), 1);
    assert.match(text(p), /Zeta could not be installed\. Your computers will work without it\./);
  } finally { p.done(); }
});

test('apps remove: takes it out of the choice and builds. A pack another one needs stays until that one goes', async () => {
  const p = pc();
  try {
    await p.go({ apps: ['addon', 'beta'] }); // addon needs zeta
    forget(p);
    assert.equal(await run(p, 'remove', 'zeta'), 1);
    assert.deepEqual(p.ctx.lines, ['Addon (for Zeta) needs Zeta. Remove Addon (for Zeta) first: npx scrutifai apps remove addon']);
    assert.equal(p.w.builds.length, 1);
    forget(p);
    assert.equal(await run(p, 'remove', 'alpha'), 0);
    assert.deepEqual(p.ctx.lines, ['Alpha Calc is not one of your programs.']);
    forget(p);
    assert.equal(await run(p, 'remove', 'addon'), 0);
    assert.deepEqual(readApps(p.inst.dir).choice, ['beta']);
    assert.deepEqual(readApps(p.inst.dir).built?.packs, ['beta']);
    assert.deepEqual(p.ctx.lines, [
      'Setting up 1 program for your computers, about 600 MB on your disk. This is done once. It downloads a lot and can take a long time.',
      'Your computers now have: Beta.',
      'Computers that are running now keep the programs they started with. New computers get the new set.',
    ]);
    // the last one: Basic
    assert.equal(await run(p, 'remove', 'beta'), 0);
    assert.equal(readApps(p.inst.dir).choice, 'basic');
  } finally { p.done(); }
});

test('apps add and remove: a name that is no program, or no name at all, says so and changes nothing', async () => {
  const p = pc();
  try {
    await p.go({ apps: 'basic' });
    forget(p);
    assert.equal(await run(p, 'add', 'nothing'), 1);
    assert.deepEqual(p.ctx.lines, ['There is no program called "nothing". See the list with: npx scrutifai apps']);
    forget(p);
    assert.equal(await run(p, 'remove', 'beta\u001b[2J'), 1);
    assert.deepEqual(p.ctx.lines, ['There is no program called that name. See the list with: npx scrutifai apps']);
    forget(p);
    assert.equal(await run(p, 'add'), 1);
    assert.deepEqual(p.ctx.lines, ['Give the name of a program, for example: npx scrutifai apps add beta']);
    forget(p);
    assert.equal(await run(p, 'polish'), 1);
    assert.deepEqual(p.ctx.lines, ['The apps command takes add, remove or community, or nothing for the list: npx scrutifai apps']);
    assert.equal(readApps(p.inst.dir).choice, 'basic');
    assert.equal(p.w.builds.length, 1);
  } finally { p.done(); }
});

test('apps add without Docker, with an install that has a desktop image of its own, or before its first start: says what to do', async () => {
  const own = pc({ image: 'scrutifai-desktop:l1' });
  try {
    assert.equal(await run(own, 'add', 'beta'), 1);
    assert.deepEqual(own.ctx.lines, [APPS_SAY.ownImage('scrutifai-desktop:l1')]);
    assert.equal(APPS_SAY.ownImage('scrutifai-desktop:l1'),
      'This install uses a set of programs of its own (scrutifai-desktop:l1), so they are not chosen here. To choose them here, start it with: npx scrutifai start --apps recommended');
    forget(own);
    assert.equal(await run(own), 0);
    assert.equal(own.ctx.lines.at(-1), APPS_SAY.ownImage('scrutifai-desktop:l1'));
    assert.equal(own.w.builds.length, 0);
  } finally { own.done(); }
  const fresh = pc({ cert: null });
  try {
    rmSync(join(fresh.inst.dir, 'certs'), { recursive: true });
    assert.equal(await run(fresh, 'add', 'beta'), 1);
    assert.deepEqual(fresh.ctx.lines, ['ScrutifAI has not been started on this PC yet. Start it once first: npx scrutifai start --apps beta']);
  } finally { fresh.done(); }
  const p = pc();
  try {
    p.ctx.which = () => null;
    assert.equal(await run(p, 'add', 'beta'), 1);
    assert.match(text(p), /Docker is not installed on this PC/);
  } finally { p.done(); }
});

test('apps add while the programs are being set up in another window: says to wait', async () => {
  const p = pc();
  try {
    await p.go({ apps: 'basic' });
    forget(p);
    const { writeFileSync } = await import('node:fs');
    writeFileSync(lockFileOf(p.inst.dir), JSON.stringify({ pid: process.ppid, line: 'Getting Beta, 1 of 1' }));
    assert.equal(await run(p, 'add', 'beta'), 1);
    assert.deepEqual(p.ctx.lines, ['The programs for your computers are being set up in another window. Wait until that is done, then try again.']);
    assert.equal(readApps(p.inst.dir).choice, 'basic');
  } finally { p.done(); }
});

test('the command line: scrutifai apps, apps add and apps remove, and --help names them', async () => {
  const p = pc();
  try {
    await p.go({ apps: 'basic' });
    forget(p);
    assert.equal(await main(['apps'], p.ctx), 0);
    assert.match(text(p), /^The programs your computers can have\. Your choice now: Basic\./);
    forget(p);
    assert.equal(await main(['apps', 'add', 'beta', 'zeta'], p.ctx), 0);
    assert.deepEqual(readApps(p.inst.dir).choice, ['beta', 'zeta']);
    assert.equal(await main(['apps', 'remove', 'zeta'], p.ctx), 0);
    assert.deepEqual(readApps(p.inst.dir).choice, ['beta']);
    forget(p);
    await main(['--help'], p.ctx);
    assert.match(text(p), /^ {2}apps +List the programs your computers can have/m);
    assert.match(text(p), /apps add <name>/);
    assert.match(text(p), /apps remove <name>/);
    assert.match(text(p), /--apps <choice>/);
  } finally { p.done(); }
});

// -- what the app's own page gets -------------------------------------------------------------------------------------

test('appsStatus: every pack with what a page shows, the choice, what is installed and what failed', async () => {
  const p = pc();
  try {
    await p.go({ apps: ['addon'] });
    const s = await appsStatus(p.ctx);
    assert.deepEqual({ ...s, packs: s.packs.length }, {
      available: true, reason: '', choice: 'custom', image: true, building: null, recommended_mb: 2000, packs: 5,
    });
    assert.deepEqual(s.packs.find((x) => x.id === 'addon'), {
      id: 'addon', name: 'Addon (for Zeta)', summary: 'More brushes for Zeta.', category: 'Graphics and photo', size_mb: 40,
      recommended: false, tested: true, needs: ['zeta'], chosen: true, installed: true, failed: false, community: false, author: '',
    });
    // a pack that came in because another needs it is chosen too
    assert.deepEqual(s.packs.filter((x) => x.chosen).map((x) => x.id), ['addon', 'zeta']);
    assert.deepEqual(s.packs.map((x) => x.id), ['beta', 'addon', 'zeta', 'alpha', 'deep'], 'by kind, then by name');
    assert.equal(s.packs.find((x) => x.id === 'deep')!.tested, false);
    // nothing in it is a path, a hash or a file's content
    assert.ok(!/sha256|[\\/]Users|scrutifai-cli-/.test(JSON.stringify(s)));
  } finally { p.done(); }
});

test('appsStatus: nothing chosen yet, a build under way, an install with an image of its own, no install', async () => {
  const p = pc();
  try {
    const first = await appsStatus(p.ctx);
    assert.deepEqual([first.available, first.choice, first.image, first.packs.some((x) => x.chosen || x.installed)], [true, null, false, false]);
    const { writeFileSync } = await import('node:fs');
    writeFileSync(lockFileOf(p.inst.dir), JSON.stringify({ pid: process.ppid, line: 'Getting Beta, 1 of 2' }));
    assert.deepEqual((await appsStatus(p.ctx)).building, { line: 'Getting Beta, 1 of 2' });
    rmSync(join(p.inst.dir, '.env'));
    const none = await appsStatus(p.ctx);
    assert.deepEqual([none.available, none.reason, none.packs.length], [false, 'ScrutifAI is not set up on this PC. Start it with: npx scrutifai start', 5]);
  } finally { p.done(); }
  const own = pc({ image: 'scrutifai-desktop:l1' });
  try {
    const s = await appsStatus(own.ctx);
    assert.deepEqual([s.available, s.reason], [false, APPS_SAY.ownImage('scrutifai-desktop:l1')]);
  } finally { own.done(); }
});

// -- review round H ---------------------------------------------------------------------------------------------

test('H2: apps remove takes a program that is no longer in the list off the choice', async () => {
  const p = pc();
  try {
    await p.go({ apps: ['alpha'] });
    const saved = readApps(p.inst.dir);
    saveApps(p.inst.dir, { ...saved, choice: ['alpha', 'gone'] });
    forget(p);
    assert.equal(await run(p, 'remove', 'gone'), 0);
    assert.ok(text(p).includes('gone is no longer in ScrutifAI\'s list. It was taken off your choice.'));
    assert.deepEqual(readApps(p.inst.dir).choice, ['alpha']);
    // a name that was never chosen and is no program is still refused
    forget(p);
    assert.equal(await run(p, 'remove', 'never'), 1);
    assert.ok(text(p).includes('There is no program called "never".'));
  } finally { p.done(); }
});
