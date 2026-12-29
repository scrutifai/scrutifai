// The helper kinds `apps_status` and `apps_set`: the app's own page (and the desktop app's first screen) lists the
// programs a computer can have and sets the choice. Docker and the packs are stand-ins (image-world.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runHelper } from '../src/helper.ts';
import { APPS_SET, APPS_STATUS, appsSet, appsStatusKind, communityAdd, registerAppsKinds, SAY, TIMING } from '../src/helper_apps.ts';
import { LOCAL_IMAGE, readApps } from '../src/image.ts';
import { fail, pc, type Pc } from './image-world.ts';
import { askHelper, startMockApi, MOCK_LOCAL_TOKEN, type MockApi } from './mock-api.ts';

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

/** A mock server, a stand-in PC and a running helper, as `scrutifai up` runs it. */
async function running(o: Parameters<typeof pc>[0] = {}) {
  const api = await startMockApi();
  const p = pc(o);
  const ac = new AbortController();
  const helper = runHelper(p.ctx, { api: api.url, token: MOCK_LOCAL_TOKEN, signal: ac.signal, pollMs: 10 });
  return { api, p, stop: async () => { ac.abort(); await helper; } };
}
async function closing(w: { api: MockApi; p: Pc; stop: () => Promise<void> }, body: () => Promise<void>) {
  try { await body(); } finally { await w.stop(); w.p.done(); await w.api.close(); }
}
const zetaFails = '#7 [stage-0 4/9] RUN x bash /packs/zeta/install.sh\n#7 0.5 pack zeta: installing\n#7 ERROR: process "/bin/sh -c bash /packs/zeta/install.sh" did not complete successfully: exit code: 1\n';
const twoSteps = '#6 [stage-0 3/9] RUN x bash /packs/beta/install.sh\n#6 0.5 pack beta: installing\n#6 DONE 1.0s\n#7 [stage-0 4/9] RUN x bash /packs/zeta/install.sh\n#7 0.5 pack zeta: installing\n#7 DONE 1.0s\n';

test('the kinds are registered under their names, and index.ts loads them', () => {
  const seen: [string, unknown][] = [];
  registerAppsKinds((kind, handler) => { seen.push([kind, handler]); });
  assert.equal(APPS_STATUS, 'apps_status');
  assert.equal(APPS_SET, 'apps_set');
  assert.deepEqual(seen, [['apps_status', appsStatusKind], ['apps_set', appsSet], ['community_add', communityAdd]]);
  assert.match(readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8'), /import '\.\/helper_apps\.ts';/);
});

test('the exact words', () => {
  assert.equal(SAY.unknown, 'ScrutifAI does not know that program.');
  assert.equal(SAY.bad, 'Choose Recommended, Basic or programs from the list.');
  assert.equal(SAY.same, 'Your computers already have these programs.');
  assert.equal(SAY.done, 'Your computers have the programs you chose. Computers that are running now keep the programs they started with.');
  assert.equal(SAY.partly(['Zeta']), 'Zeta could not be installed. The other programs are ready. Computers that are running now keep the programs they started with.');
  assert.equal(SAY.partly(['Zeta', 'Addon (for Zeta)']), 'Zeta and Addon (for Zeta) could not be installed. The other programs are ready. Computers that are running now keep the programs they started with.');
  assert.equal(SAY.stopped, 'Setting up the programs was stopped. Start ScrutifAI again to go on.');
  assert.equal(SAY.noDocker, 'Docker is not running on this PC, so the programs cannot be set up.');
});

test('apps_status: the packs and the choice. It changes nothing, builds nothing and says nothing', async () => {
  const w = await running();
  await closing(w, async () => {
    await w.p.go({ apps: 'recommended' });
    w.p.ctx.ran.length = 0;
    const id = askHelper(w.api, APPS_STATUS, {});
    const done = await doneOf(w.api, id);
    assert.equal(done.ok, true);
    assert.equal(done.message, '');
    const r = done.result as { available: boolean; choice: string; image: boolean; building: null; recommended_mb: number; packs: { id: string; installed: boolean; chosen: boolean }[] };
    assert.deepEqual([r.available, r.choice, r.image, r.building, r.recommended_mb], [true, 'recommended', true, null, 2000]);
    assert.deepEqual(r.packs.filter((x) => x.installed).map((x) => x.id), ['beta', 'zeta']);
    assert.equal(w.p.w.builds.length, 1);
    assert.deepEqual(w.p.ctx.lines, []);
    // the one thing it ran is a look at the image
    assert.deepEqual(w.p.ctx.ran.map((x) => x.args.slice(0, 3)), [['info', '--format', '{{.ServerVersion}}'], ['image', 'inspect', LOCAL_IMAGE]], 'it only asks Docker');
  });
});

test('apps_set: sets the choice, builds, and sends each line of progress to the page and to the window', async () => {
  const w = await running();
  await closing(w, async () => {
    await w.p.go({ apps: 'basic' });
    w.p.ctx.lines.length = 0;
    w.p.w.onBuild = () => ({ out: twoSteps });
    const id = askHelper(w.api, APPS_SET, { apps: ['zeta', 'beta'] });
    const done = await doneOf(w.api, id);
    assert.deepEqual(done, { ok: true, message: SAY.done, result: { choice: 'custom', installed: ['beta', 'zeta'], failed: [], built: true } });
    const lines = [
      'Setting up 2 programs for your computers, about 2 GB on your disk. This is done once. It downloads a lot and can take a long time.',
      'Getting Beta, 1 of 2',
      'Getting Zeta, 2 of 2',
      'Your computers now have: Beta, Zeta.',
    ];
    assert.deepEqual(w.api.state.local.reports.get(id)!.progress, lines);
    assert.deepEqual(w.p.ctx.lines, [...lines, SAY.done]);
    assert.deepEqual(readApps(w.p.inst.dir).choice, ['zeta', 'beta']);
  });
});

test('apps_set: the two words, and a choice that is already there builds nothing', async () => {
  const w = await running();
  await closing(w, async () => {
    let id = askHelper(w.api, APPS_SET, { apps: 'recommended' });
    assert.deepEqual(await doneOf(w.api, id), { ok: true, message: SAY.done, result: { choice: 'recommended', installed: ['beta', 'zeta'], failed: [], built: true } });
    id = askHelper(w.api, APPS_SET, { apps: 'recommended' });
    assert.deepEqual(await doneOf(w.api, id), { ok: true, message: SAY.same, result: { choice: 'recommended', installed: ['beta', 'zeta'], failed: [], built: false } });
    id = askHelper(w.api, APPS_SET, { apps: 'basic' });
    assert.deepEqual(await doneOf(w.api, id), { ok: true, message: SAY.done, result: { choice: 'basic', installed: [], failed: [], built: true } });
    assert.equal(w.p.w.builds.length, 2);
  });
});

test('apps_set: a pack that fails is named, the rest is ready, and asking again tries it again', async () => {
  const w = await running();
  await closing(w, async () => {
    w.p.w.onBuild = (b) => (b.dockerfile.includes('/packs/zeta/') ? { out: zetaFails, result: fail() } : undefined);
    let id = askHelper(w.api, APPS_SET, { apps: 'recommended' });
    assert.deepEqual(await doneOf(w.api, id), { ok: true, message: SAY.partly(['Zeta']), result: { choice: 'recommended', installed: ['beta'], failed: ['zeta'], built: true } });
    assert.ok(w.api.state.local.reports.get(id)!.progress.includes('Zeta could not be installed. Your computers will work without it.'));
    w.p.w.onBuild = undefined;
    id = askHelper(w.api, APPS_SET, { apps: 'recommended' });
    assert.deepEqual(await doneOf(w.api, id), { ok: true, message: SAY.done, result: { choice: 'recommended', installed: ['beta', 'zeta'], failed: [], built: true } });
  });
});

test('apps_set: only the two words or ids of real packs are taken from the page. Anything else is refused and nothing is built', async () => {
  const w = await running();
  await closing(w, async () => {
    const bad: [unknown, string][] = [
      [['nothing'], SAY.unknown], [['../../etc'], SAY.unknown], [['beta\nRUN id'], SAY.unknown], [['Beta'], SAY.unknown],
      [['beta', 7], SAY.unknown], [[['beta']], SAY.unknown], [['recommended'], SAY.unknown],
      ['everything', SAY.bad], ['beta', SAY.bad], [undefined, SAY.bad], [{ id: 'beta' }, SAY.bad], [7, SAY.bad],
      [Array.from({ length: 201 }, () => 'beta'), SAY.bad],
    ];
    for (const [apps, message] of bad) {
      const id = askHelper(w.api, APPS_SET, apps === undefined ? {} : { apps });
      assert.deepEqual(await doneOf(w.api, id), { ok: false, message }, JSON.stringify(apps));
    }
    assert.equal(w.p.w.builds.length, 0);
    assert.deepEqual(readApps(w.p.inst.dir), {});
    assert.ok(!w.p.ctx.ran.some((x) => x.args[0] === 'build'));
  });
});

test('apps_set: the build fails, the base is missing, Docker is gone, the install has an image of its own', async () => {
  const w = await running();
  await closing(w, async () => {
    w.p.w.onBuild = () => ({ result: fail('ERROR: failed to solve: no space left on device') });
    let id = askHelper(w.api, APPS_SET, { apps: ['beta'] });
    let done = await doneOf(w.api, id);
    assert.equal(done.ok, false);
    assert.match(done.message, /^The programs for your computers could not be set up\. Docker said: .*no space left on device/);
    assert.equal(done.result, undefined);
    w.p.w.images.clear();
    id = askHelper(w.api, APPS_SET, { apps: ['beta'] });
    done = await doneOf(w.api, id);
    assert.equal(done.ok, false);
    assert.match(done.message, /^The starting set of programs for your computers \(scrutifai-desktop-base:dev\) is not on this PC yet\./);
    w.p.ctx.which = () => null;
    id = askHelper(w.api, APPS_SET, { apps: ['beta'] });
    assert.deepEqual(await doneOf(w.api, id), { ok: false, message: SAY.noDocker });
  });
  const own = await running({ image: 'scrutifai-desktop:l1' });
  await closing(own, async () => {
    const id = askHelper(own.api, APPS_SET, { apps: 'basic' });
    const done = await doneOf(own.api, id);
    assert.equal(done.ok, false);
    assert.match(done.message, /^This install uses a set of programs of its own \(scrutifai-desktop:l1\)/);
    assert.equal(own.p.w.builds.length, 0);
  });
});

test('apps_set: while one program takes long, the page is told every few minutes that the work goes on', async () => {
  // The page stops waiting for a request whose line does not change for 20 minutes (web/src/localAgents.ts).
  const w = await running();
  const before = TIMING.stillMs;
  TIMING.stillMs = 30;
  await closing(w, async () => {
    try {
      const run = w.p.ctx.run;
      w.p.ctx.run = async (file, args, o) => {
        if (args[0] === 'build') await new Promise((r) => setTimeout(r, 200));
        return run(file, args, o);
      };
      const id = askHelper(w.api, APPS_SET, { apps: ['beta'] });
      const done = await doneOf(w.api, id);
      assert.equal(done.ok, true);
      const progress = w.api.state.local.reports.get(id)!.progress;
      const first = 'Setting up 1 program for your computers, about 600 MB on your disk. This is done once. It downloads a lot and can take a long time.';
      assert.equal(progress[0], first);
      assert.ok(progress.includes(SAY.still(first, 0)), progress.join(' | '));
      assert.equal(SAY.still('Getting Beta, 1 of 2', 10), 'Getting Beta, 1 of 2. Still working: 10 minutes on this step.');
      assert.equal(SAY.still('Finishing up.', 1), 'Finishing up. Still working: 1 minute on this step.');
      // the window is not told again and again
      assert.ok(!w.p.ctx.lines.some((l) => l.includes('Still working')));
      const n = progress.length;
      await new Promise((r) => setTimeout(r, 120));
      assert.equal(w.api.state.local.reports.get(id)!.progress.length, n, 'nothing more after the end');
    } finally { TIMING.stillMs = before; }
  });
});

test('apps_set: two requests at once do not build at once: the second waits for the first', async () => {
  const w = await running();
  await closing(w, async () => {
    let inBuild = 0;
    let most = 0;
    w.p.w.onBuild = () => { inBuild += 1; most = Math.max(most, inBuild); inBuild -= 1; return undefined; };
    const a = askHelper(w.api, APPS_SET, { apps: ['beta'] });
    const b = askHelper(w.api, APPS_SET, { apps: ['zeta'] });
    const [da, db] = [await doneOf(w.api, a), await doneOf(w.api, b)];
    assert.deepEqual([da.ok, db.ok], [true, true]);
    assert.equal(most, 1);
    assert.deepEqual(readApps(w.p.inst.dir).choice, ['zeta'], 'the later choice is the one that stands');
    assert.equal(w.p.w.builds.length, 2);
  });
});

test('apps_set: ScrutifAI closing stops the build, and the request ends with a plain line', async () => {
  const w = await running();
  let stopped: Promise<void> | undefined;
  try {
    w.p.w.onBuild = (b) => { stopped = w.stop(); assert.ok(b.signal); return { result: fail('context canceled') }; };
    const id = askHelper(w.api, APPS_SET, { apps: ['beta'] });
    assert.deepEqual(await doneOf(w.api, id), { ok: false, message: SAY.stopped });
  } finally { await (stopped ?? w.stop()); w.p.done(); await w.api.close(); }
});

test('apps_set with a release to download from: the download of the starting set is a line for the page, and its failure is the message', async () => {
  const w = await running({ base: false });
  await closing(w, async () => {
    Object.assign(w.p.ctx.env, { SCRUTIFAI_REGISTRY: 'ghcr.io/scrutifai', SCRUTIFAI_VERSION: '1.2.0' });
    w.p.w.onPull = () => fail('write /var/lib/docker/x: no space left on device');
    const a = askHelper(w.api, APPS_SET, { apps: ['beta'] });
    assert.deepEqual(await doneOf(w.api, a), {
      ok: false,
      message: 'ScrutifAI could not be downloaded: there is not enough free disk space. Free some space on this PC, or give Docker more in its settings.',
    });
    const line = 'Downloading ScrutifAI, part 1 of 1: the starting set of programs for your computers. This is done once.';
    assert.deepEqual(w.api.state.local.reports.get(a)!.progress, [line]);
    w.p.w.onPull = undefined;
    const b = askHelper(w.api, APPS_SET, { apps: ['beta'] });
    assert.equal((await doneOf(w.api, b)).ok, true);
    assert.equal(w.api.state.local.reports.get(b)!.progress[0], line);
    assert.deepEqual(w.p.w.pulls, ['ghcr.io/scrutifai/scrutifai-desktop-base:1.2.0', 'ghcr.io/scrutifai/scrutifai-desktop-base:1.2.0']);
  });
});

// -- review round H ---------------------------------------------------------------------------------------------

test('H6: Docker installed but not running: apps_set and apps_status say so, and the choice is not saved', async () => {
  const w = await running();
  await closing(w, async () => {
    await w.p.go({ apps: ['beta'] });
    w.p.w.stopped = true;
    const a = askHelper(w.api, APPS_SET, { apps: ['zeta'] });
    assert.deepEqual(await doneOf(w.api, a), { ok: false, message: 'Docker is not running on this PC, so the programs cannot be set up.' });
    assert.deepEqual(readApps(w.p.inst.dir).choice, ['beta'], 'not saved as if the starting set were missing');
    const s = askHelper(w.api, APPS_STATUS, {});
    const status = (await doneOf(w.api, s)).result as { available: boolean; reason: string; image: boolean; choice: string; packs: { id: string; chosen: boolean; installed: boolean }[] };
    assert.equal(status.available, false);
    assert.equal(status.reason, 'Docker is not running on this PC. Start Docker, then choose the programs of your computers.');
    assert.equal(status.packs.length, 5, 'the list is still there');
    assert.equal(status.choice, 'custom');
    // running again: all as before
    w.p.w.stopped = false;
    const again = (await doneOf(w.api, askHelper(w.api, APPS_STATUS, {}))).result as typeof status;
    assert.equal(again.available, true);
    assert.equal(again.packs.find((p) => p.id === 'beta')!.installed, true);
  });
});

/** A build that waits until it is let go. */
function gate(w: Awaited<ReturnType<typeof running>>) {
  let open!: () => void;
  const opened = new Promise<void>((r) => { open = r; });
  const run = w.p.ctx.run;
  let builds = 0;
  w.p.ctx.run = async (file, args, o) => {
    if (args[0] === 'build') { builds += 1; if (builds === 1) await opened; }
    return run(file, args, o);
  };
  return { open, builds: () => builds };
}
const progressOf = (w: Awaited<ReturnType<typeof running>>, id: string) => w.api.state.local.reports.get(id)?.progress ?? [];

test('H7: a request that waits behind another says so to the page, again and again, and is set up when its turn comes', async () => {
  const w = await running();
  const before = TIMING.stillMs;
  TIMING.stillMs = 30;
  await closing(w, async () => {
    const g = gate(w);
    try {
      const a = askHelper(w.api, APPS_SET, { apps: ['beta'] });
      await waitFor(() => g.builds() === 1);
      const b = askHelper(w.api, APPS_SET, { apps: ['zeta'] });
      await waitFor(() => progressOf(w, b).length >= 3);
      assert.equal(progressOf(w, b)[0], 'Waiting for the programs that are being set up now.');
      assert.equal(progressOf(w, b)[1], 'Waiting for the programs that are being set up now. Still working: 0 minutes on this step.');
      assert.equal(g.builds(), 1, 'it does not build beside the first');
      g.open();
      assert.equal((await doneOf(w.api, a)).ok, true);
      assert.equal((await doneOf(w.api, b)).ok, true);
      assert.deepEqual(readApps(w.p.inst.dir).choice, ['zeta']);
      const n = progressOf(w, b).filter((l) => l.startsWith('Waiting')).length;
      await new Promise((r) => setTimeout(r, 100));
      assert.equal(progressOf(w, b).filter((l) => l.startsWith('Waiting')).length, n, 'no waiting line after its turn came');
    } finally { TIMING.stillMs = before; g.open(); }
  });
});

test('H7: at most one request waits: a newer one takes its place at once, so the last choice stands and nothing is built that the page gave up on', async () => {
  const w = await running();
  await closing(w, async () => {
    const g = gate(w);
    try {
      const a = askHelper(w.api, APPS_SET, { apps: ['beta'] });
      await waitFor(() => g.builds() === 1);
      const b = askHelper(w.api, APPS_SET, { apps: ['zeta'] });
      await waitFor(() => progressOf(w, b).length >= 1);
      const c = askHelper(w.api, APPS_SET, { apps: ['alpha'] });
      // the one that waited ends now, while the first still builds
      assert.deepEqual(await doneOf(w.api, b), { ok: false, message: 'A newer choice of programs was made, so this one was not set up.' });
      assert.equal(g.builds(), 1);
      g.open();
      assert.equal((await doneOf(w.api, a)).ok, true);
      assert.deepEqual((await doneOf(w.api, c)).result, { choice: 'custom', installed: ['alpha'], failed: [], built: true });
      assert.deepEqual(readApps(w.p.inst.dir).choice, ['alpha']);
      assert.equal(g.builds(), 2, 'the choice that was replaced was never built');
    } finally { g.open(); }
  });
});

test('M6: the request that waited takes its turn at once, also while a line of it is still on its way to the page: a newer request cannot be built before it', async () => {
  const p = pc();
  try {
    await p.go({ apps: 'basic' }); // the install has its image
    // the first build waits until it is let go
    let open!: () => void;
    const opened = new Promise<void>((r) => { open = r; });
    const order: string[] = [];
    const run = p.ctx.run;
    p.ctx.run = async (file, args, o) => {
      if (args[0] === 'build') { order.push(JSON.stringify(readApps(p.inst.dir).choice)); if (order.length === 1) await opened; }
      return run(file, args, o);
    };
    type Call = Parameters<typeof appsSet>[1];
    const call = (progress: (line: string) => Promise<void>) => ({ ctx: p.ctx, progress } as unknown as Call);
    const fine = async () => {};
    const a = appsSet({ apps: ['beta'] }, call(fine));
    await waitFor(() => order.length === 1);
    // the second request's line to the page does not come back for a while (a slow answer)
    let land!: () => void;
    const landed = new Promise<void>((r) => { land = r; });
    let asked = 0;
    const c = appsSet({ apps: ['zeta'] }, call(async () => { asked += 1; if (asked === 1) await landed; }));
    await waitFor(() => asked === 1);
    open();
    await a;
    // a newer request arrives in that very moment
    const d = appsSet({ apps: ['alpha'] }, call(fine));
    land();
    const [rc, rd] = await Promise.all([c, d]);
    assert.equal(rc.ok, true);
    assert.equal(rd.ok, true);
    assert.deepEqual(order, ['["beta"]', '["zeta"]', '["alpha"]'], 'in the order they were asked');
    assert.deepEqual(readApps(p.inst.dir).choice, ['alpha'], 'the newest choice is the one that stands');
  } finally { p.done(); }
});
