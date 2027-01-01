// `scrutifai up`, `down`, `update`, `open` and the local part of `status` (src/local.ts), with a fake docker command
// and a small server that stands in for the app. Nothing here touches this PC's Docker or the real ~/.scrutifai.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { uptime, userInfo } from 'node:os';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { enterPressed, main, stopOnInput } from '../src/index.ts';
import { loadConfig, loadLocalPlace, saveConfig, saveLocalPlace, saveTeamPlace, upLock } from '../src/config.ts';
import { registerKind, runHelper } from '../src/helper.ts';
import {
  DEFAULTS, DOCKER_URL, down, interruptAction, localDir, localPhase, localStatus, openApp, parseEnv, signInCode,
  slotsForMemory, up, update,
} from '../src/local.ts';
import { childEnv, type RunOptions, type RunResult } from '../src/env.ts';
import { SHORTCUT_PS } from '../src/shortcut.ts';
import { CERT_FILES, CERT_SCRIPT } from '../src/cert.ts';
import { buildDirOf, readApps, saveApps } from '../src/image.ts';
import { tempCtx as plainCtx, type TestCtx } from './helpers.ts';
import { standInImages } from './stand-in-images.ts';

/** A temp PC whose list of programs is the stand-in one (stand-in-images.ts), never the repo's real packs. */
const tempCtx = (o: Parameters<typeof plainCtx>[0] = {}): TestCtx => plainCtx({ ...o, env: { SCRUTIFAI_IMAGES_DIR: standInImages(), SCRUTIFAI_REGISTRY: 'none', ...(o.env ?? {}) } }); // none: whatever this copy was published as

const GB = 2 ** 30;
const REPO_COMPOSE = fileURLToPath(new URL('../../deploy/open/docker-compose.yml', import.meta.url));
const ok = (stdout = ''): RunResult => ({ code: 0, stdout, stderr: '' });
const fail = (stderr = 'failed'): RunResult => ({ code: 1, stdout: '', stderr });

/** What the fake Docker holds. Tests change it while a command runs. */
interface World {
  mem?: number; running?: boolean; missing?: string[]; volumes?: string[]; version?: string;
  /** false: Docker does not show this install's server container as running. */
  serverRunning?: boolean;
  /** `<id> <name>` lines of containers and networks that carry the run label. */
  runs?: string[]; nets?: string[];
  /** `docker compose ps --format json` text. */
  ps?: string;
  composeUp?: RunResult | (() => RunResult); composeDown?: RunResult;
  /** Called on every `docker ps` (the list of computers). */
  onList?: () => void;
  /** `docker ps` fails: Docker does not say which computers run. */
  listFails?: boolean;
  /** false: Docker does not show the computer starter's container as running. null: Docker does not say. */
  starterRunning?: boolean | null;
  /** What a download does (`docker pull <name>`). Default: it works, and the part is on the PC from then on. */
  onPull?: (ref: string) => RunResult | undefined;
  /** The kernel `docker info` names. Default: not a WSL 2 one, so no graphics card check container is started. */
  kernel?: string;
  /** What the graphics card check container does (`docker run ... --gpus all ...`). Default: Docker refuses it. */
  graphics?: RunResult;
}
const WSL_KERNEL = '6.6.87.2-microsoft-standard-WSL2';

function fakeDocker(w: World = {}) {
  return (_file: string, args: string[]): RunResult => {
    const a = args.join(' ');
    if (args[0] === 'info' && w.running !== false && a.includes('{{.KernelVersion}}')) return ok(`${w.kernel ?? '6.8.0-52-generic'}\n`);
    if (args[0] === 'info') return w.running === false ? fail('Cannot connect to the Docker daemon') : ok(`${w.mem ?? 16 * GB} ${w.version ?? ''}\n`);
    if (args[0] === 'run' && args.includes('--gpus')) return w.graphics ?? fail('could not select device driver "" with capabilities: [[gpu]]');
    if (a === 'compose version') return ok('Docker Compose version v2.30.0\n');
    if (args[0] === 'image' && args[1] === 'inspect') {
      if ((w.missing ?? []).includes(args[2]!)) return fail('No such image');
      return ok(args.includes('{{.Id}}') ? `sha256:${'a'.repeat(64)}\n` : '[]');
    }
    if (args[0] === 'pull' || args[0] === 'tag') {
      const r = (args[0] === 'pull' ? w.onPull?.(args[1]!) : undefined) ?? ok();
      const got = args[args.length - 1]!;
      if (r.code === 0) w.missing = (w.missing ?? []).filter((m) => m !== got);
      return r;
    }
    if (args[0] === 'volume' && args[1] === 'inspect') return (w.volumes ?? []).includes(args[2]!) ? ok('[]') : fail('no such volume');
    if (args[0] === 'compose' && args.includes('up')) return typeof w.composeUp === 'function' ? w.composeUp() : (w.composeUp ?? ok());
    if (args[0] === 'compose' && args.includes('down')) return w.composeDown ?? ok();
    if (args[0] === 'compose' && args.includes('ps')) return ok(w.ps ?? '');
    const named = args[0] === 'ps' ? args.find((x) => x.startsWith('name=')) : undefined; // is this container running?
    if (named?.endsWith('-host-agent') && w.starterRunning === null) return fail('request returned 500 Internal Server Error');
    if (named?.endsWith('-host-agent')) return ok(w.starterRunning === false ? '' : `${named.slice(5)}\n`);
    if (named) return ok(w.serverRunning === false ? '' : `${named.slice(5)}\n`);
    if (args[0] === 'ps') { w.onList?.(); return w.listFails ? fail('request returned 500 Internal Server Error') : ok((w.runs ?? []).join('\n')); }
    if (args[0] === 'rm') { w.runs = (w.runs ?? []).filter((l) => !args.slice(2).includes(l.split(' ')[0]!)); return ok(); }
    if (args[0] === 'network' && args[1] === 'ls') return ok((w.nets ?? []).join('\n'));
    return ok();
  };
}

interface App {
  port: number; url: string; hits: () => number; close: () => Promise<void>;
  /** What the app saw: the code of each sign-in, and each stop call. */
  seen: { codes: string[]; tried: string[]; stops: { team: string; cookie?: string; origin?: string }[]; lists: number;
    /** The path of every request, in order. */
    paths: string[] };
  /** The server's clock now, in milliseconds. */
  now: () => number;
}

/** A stand-in for the app: /health, the sign-in link (contract C2: a code that works once), the team list and the
 * team stop. `signIn`: 'missing' is a server without the route (404), 'refused' one that takes no code (401). */
async function appServer(o: { healthy?: boolean; signIn?: 'ok' | 'missing' | 'refused';
  teams?: { id: string; live: boolean; stopped_at?: string | null }[]; onStop?: (team: string) => void;
  /** The server's clock against this PC's, in seconds (Docker's clock can fall behind), and no Date header at all. */
  clock?: number; noDate?: boolean } = {}): Promise<App> {
  let hits = 0;
  const serverNow = () => Date.now() / 1000 + (o.clock ?? 0);
  const seen: App['seen'] = { codes: [], tried: [], stops: [], lists: 0, paths: [] };
  const session = 'scrutifai_session=sess1';
  const server: Server = createServer((req, res) => {
    hits += 1;
    if (o.noDate) res.sendDate = false; else res.setHeader('date', new Date(serverNow() * 1000).toUTCString());
    const url = new URL(req.url ?? '/', 'http://x');
    seen.paths.push(url.pathname);
    const json = (code: number, body: unknown) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    const signedIn = (req.headers.cookie ?? '').split(/;\s*/).includes(session);
    if (url.pathname === '/health') return o.healthy === false ? json(503, {}) : json(200, { ok: true });
    if (url.pathname === '/auth/local' && req.method === 'GET') {
      if ((o.signIn ?? 'missing') === 'missing') return json(404, { detail: 'Not Found' });
      const code = url.searchParams.get('code'); // `?token=` is refused: the link never carries the token
      // the server's rule: signed (not checked here), not used before, and in its time by the server's own clock
      if (code) seen.tried.push(code);
      const exp = Number(code?.split('.')[0]);
      const inTime = serverNow() < exp && exp <= serverNow() + 600;
      if (o.signIn === 'refused' || !code || seen.codes.includes(code) || !inTime) return json(401, { detail: 'This link does not work.' });
      seen.codes.push(code);
      res.writeHead(303, { location: '/', 'set-cookie': [`${session}; HttpOnly; Path=/; SameSite=lax`] });
      return res.end();
    }
    if (url.pathname === '/teams' && req.method === 'GET') {
      if (!signedIn) return json(401, { detail: 'not signed in' });
      seen.lists += 1;
      return json(200, (o.teams ?? []).map((t) => ({ ...t, name: t.id, members: 1 })));
    }
    const stop = /^\/teams\/([^/]+)\/stop$/.exec(url.pathname);
    if (stop && req.method === 'POST') {
      if (!signedIn) return json(401, { detail: 'not signed in' });
      seen.stops.push({ team: stop[1]!, cookie: req.headers.cookie, origin: req.headers.origin });
      o.onStop?.(stop[1]!);
      return json(200, { id: stop[1], stopped_at: 'now' });
    }
    return json(404, { detail: 'Not Found' });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  return { port, url: `http://127.0.0.1:${port}`, hits: () => hits, seen, now: () => serverNow() * 1000,
    close: () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }) };
}

const KEY_PEM = '-----BEGIN RSA PRIVATE KEY-----\nNOT-A-REAL-KEY\n-----END RSA PRIVATE KEY-----\n';
const CERT_PEM = '-----BEGIN CERTIFICATE-----\nNOT-A-REAL-CERTIFICATE\n-----END CERTIFICATE-----\n';

/** A folder with the two proxy certificate files, as `--certs` takes. */
function certsFolder(ctx: TestCtx): string {
  const d = join(ctx.cwd, 'certs');
  mkdirSync(d, { recursive: true });
  writeFileSync(join(d, 'mitmproxy-ca.pem'), KEY_PEM + CERT_PEM);
  writeFileSync(join(d, 'mitmproxy-ca-cert.pem'), CERT_PEM);
  return d;
}

const aborted = () => { const ac = new AbortController(); ac.abort(); return ac.signal; };
/** Ctrl+C once ScrutifAI runs: the signal aborts when `up` opens the browser, just before the helper. */
function ctrlCWhenRunning(ctx: TestCtx): AbortSignal {
  const ac = new AbortController();
  ctx.openUrl = (u: string) => { ctx.opened.push(u); ac.abort(); };
  return ac.signal;
}
const noSleep = async () => {};
const envOf = (ctx: TestCtx) => parseEnv(readFileSync(join(localDir(ctx), '.env'), 'utf8'));
const dockerCalls = (ctx: TestCtx) => ctx.ran.filter((r) => /docker/.test(r.file)).map((r) => r.args.join(' '));
const text = (ctx: TestCtx) => ctx.lines.join('\n');
const forget = (ctx: TestCtx) => { ctx.ran.length = 0; ctx.lines.length = 0; ctx.opened.length = 0; };

/** A code is right when it is signed with the install's token, ends 5 minutes from now and has a 32-hex nonce. */
function assertCode(code: string, token: string, clock = 0): void {
  const m = /^(\d+)\.([0-9a-f]{32})\.([0-9a-f]{64})$/.exec(code);
  assert.ok(m, `the shape of ${code.slice(0, 20)}...`);
  const exp = Number(m[1]);
  const now = Math.floor(Date.now() / 1000) + clock; // the server's clock: `clock` seconds from this PC's
  assert.ok(exp <= now + 301 && exp > now + 240, `ends 5 minutes from the server's now (${exp - now} s)`);
  assert.equal(code, signInCode(token, exp - 300, m[2]!));
}
const codeOf = (link: string) => new URL(link).searchParams.get('code') ?? '';

/** A temp home with a fake docker over `w`, and an install made by one `up` that was stopped with Ctrl+C. */
async function installed(app: App, w: World = {}, env: Record<string, string> = {}): Promise<TestCtx> {
  const ctx = tempCtx({ onPath: ['docker'], run: fakeDocker(w), env });
  assert.equal(await up(ctx, { port: app.port, certs: certsFolder(ctx), totalMem: 64 * GB, signal: ctrlCWhenRunning(ctx), sleep: noSleep }), 0);
  forget(ctx);
  app.seen.codes.length = 0;
  app.seen.tried.length = 0;
  return ctx;
}

const RUNS = ['aaa scrutifai-local-run-1', 'bbb scrutifai-local-run-2', 'ccc other-run-9'];
const NETS = ['n1 scrutifai-local-runnet-1', 'n9 other-runnet-9'];

// -- slots ------------------------------------------------------------------------------------------

test('slots: 3 GB per computer after leaving 4 GB for the system, at least 1', () => {
  assert.equal(slotsForMemory(4 * GB), 1);
  assert.equal(slotsForMemory(8 * GB), 1);
  assert.equal(slotsForMemory(15.6 * GB), 3);
  assert.equal(slotsForMemory(16 * GB), 4);
  assert.equal(slotsForMemory(32 * GB), 9);
  assert.equal(slotsForMemory(64 * GB), 20);
  assert.equal(slotsForMemory(0), 1);
});

// -- the sign-in code (contract C2) ---------------------------------------------------------------------

test('the sign-in code: <exp>.<nonce>.<sig>, exp 5 minutes on, sig an HMAC-SHA256 of the token over the fixed text', () => {
  const token = '0123456789abcdef'.repeat(4);
  // the value Python gives: hmac.new(token, b'scrutifai-local-sign-in:1700000300.<nonce>', sha256).hexdigest()
  assert.equal(signInCode(token, 1700000000, '00112233445566778899aabbccddeeff'),
    '1700000300.00112233445566778899aabbccddeeff.be28e2c07a88dea50817043add3ae2dfe406c25512f6fbc0e6015424633ae717');
  assert.equal(signInCode(token, 1700000000.9, '00112233445566778899aabbccddeeff').split('.')[0], '1700000300');
  assert.notEqual(signInCode(token + 'x', 1700000000, '00112233445566778899aabbccddeeff').split('.')[2],
    'be28e2c07a88dea50817043add3ae2dfe406c25512f6fbc0e6015424633ae717');
});

// -- up: Docker ---------------------------------------------------------------------------------------

test('up without Docker: says so in plain words with the download page, starts nothing', async () => {
  const ctx = tempCtx();
  try {
    assert.equal(await up(ctx, {}), 1);
    const out = text(ctx);
    assert.match(out, /Docker is not installed/);
    assert.ok(out.includes(DOCKER_URL));
    assert.equal(DOCKER_URL, 'https://docs.docker.com/get-docker/');
    assert.match(out, /Docker Desktop/);
    assert.equal(ctx.ran.length, 0);
    assert.ok(!existsSync(localDir(ctx)));
  } finally { ctx.cleanup(); }
});

test('up on Linux without Docker names Docker Engine', async () => {
  const ctx = tempCtx({ platform: 'linux' });
  try {
    assert.equal(await up(ctx, {}), 1);
    assert.match(text(ctx), /Docker Engine/);
  } finally { ctx.cleanup(); }
});

test('up with Docker installed but not running: says to start it, starts nothing', async () => {
  // Linux and Mac. On Windows, start starts Docker Desktop itself and waits (test/docker-desktop.test.ts).
  for (const [platform, how] of [['darwin', /Start Docker Desktop/], ['linux', /sudo systemctl start docker/]] as const) {
    const ctx = tempCtx({ onPath: ['docker'], platform, run: fakeDocker({ running: false }) });
    try {
      assert.equal(await up(ctx, {}), 1);
      const out = text(ctx);
      assert.match(out, /not running/);
      assert.match(out, how);
      assert.deepEqual(dockerCalls(ctx), ['info --format {{.MemTotal}} {{.ServerVersion}}']);
      assert.ok(!existsSync(localDir(ctx)));
    } finally { ctx.cleanup(); }
  }
});

test('up on Windows with Docker installed but not running, and a Docker that never answers: nothing of ScrutifAI is started or written', async () => {
  const ctx = tempCtx({ onPath: ['docker'], run: fakeDocker({ running: false }) });
  try {
    assert.equal(await up(ctx, { sleep: async () => {}, dockerTries: 3 }), 1);
    const out = text(ctx);
    assert.match(out, /Docker is installed, but it is not running\./);
    assert.match(out, /Starting Docker Desktop and waiting until it is ready\./);
    assert.match(out, /Docker did not get ready\..* Then run this again: npx scrutifai start$/);
    assert.ok(dockerCalls(ctx).includes('desktop start --detach'));
    assert.ok(!dockerCalls(ctx).some((c) => c.startsWith('compose')));
    assert.ok(!existsSync(localDir(ctx)));
  } finally { ctx.cleanup(); }
});

test('up on Linux with a Docker older than 28 says that a machine on the same network could reach the port', async () => {
  const app = await appServer();
  const old = tempCtx({ platform: 'linux', onPath: ['docker'], run: fakeDocker({ version: '27.5.1' }) });
  const fine = tempCtx({ platform: 'linux', onPath: ['docker'], run: fakeDocker({ version: '28.0.1' }) });
  const desktop = tempCtx({ onPath: ['docker'], run: fakeDocker({ version: '27.5.1' }) });
  try {
    for (const ctx of [old, fine, desktop]) {
      assert.equal(await up(ctx, { port: app.port, certs: certsFolder(ctx), totalMem: 64 * GB, signal: ctrlCWhenRunning(ctx), sleep: noSleep }), 0);
    }
    assert.match(text(old), /Docker on this PC is older than version 28/);
    assert.match(text(old), /4 computers at once/, 'the memory is still read');
    assert.ok(!/older than version 28/.test(text(fine)));
    assert.ok(!/older than version 28/.test(text(desktop)), 'only said on Linux, where Docker Engine publishes the port itself');
  } finally { old.cleanup(); fine.cleanup(); desktop.cleanup(); await app.close(); }
});

// -- up: the install folder ---------------------------------------------------------------------------

test('up, first time: writes the install folder with new secrets and a slot count from the memory', async () => {
  const app = await appServer();
  const ctx = tempCtx({ onPath: ['docker'], run: fakeDocker({ mem: 16 * GB }), env: { USERNAME: 'sam' } });
  try {
    assert.equal(await up(ctx, { port: app.port, certs: certsFolder(ctx), totalMem: 64 * GB, signal: ctrlCWhenRunning(ctx), sleep: noSleep }), 0);
    const dir = localDir(ctx);
    assert.equal(dir, join(ctx.home, '.scrutifai', 'local'));
    assert.equal(readFileSync(join(dir, 'docker-compose.yml'), 'utf8'), readFileSync(REPO_COMPOSE, 'utf8'));
    const env = envOf(ctx);
    for (const k of ['SCRUTIFAI_DB_PASSWORD', 'SCRUTIFAI_LOCAL_TOKEN', 'SCRUTIFAI_HOST_TOKEN', 'SCRUTIFAI_FILE_LINK_SECRET']) {
      assert.match(env[k]!, /^[0-9a-f]{64}$/, k); // the local token must be 32 characters or more
    }
    assert.equal(new Set([env.SCRUTIFAI_DB_PASSWORD, env.SCRUTIFAI_LOCAL_TOKEN, env.SCRUTIFAI_HOST_TOKEN, env.SCRUTIFAI_FILE_LINK_SECRET]).size, 4);
    assert.equal(env.SCRUTIFAI_SLOTS, '4'); // Docker has 16 GB, less than the PC's 64
    assert.equal(env.SCRUTIFAI_PORT, String(app.port));
    assert.equal(env.SCRUTIFAI_WEB_URL, `http://127.0.0.1:${app.port}`); // the address the owner opens
    assert.equal(env.SCRUTIFAI_ALLOWED_HOSTS, 'server'); // the name other containers call the server by
    assert.equal(env.SCRUTIFAI_PROJECT, 'scrutifai-local');
    assert.equal(env.SCRUTIFAI_RUN_LABEL, 'scrutifai.local.run');
    assert.equal(env.SCRUTIFAI_DESKTOP_IMAGE, 'scrutifai-desktop:local');
    assert.equal(readFileSync(join(dir, 'certs', 'mitmproxy-ca.pem'), 'utf8'), KEY_PEM + CERT_PEM);
    assert.equal(readFileSync(join(dir, 'certs', 'mitmproxy-ca-cert.pem'), 'utf8'), CERT_PEM);
    // readable only by the user: file mode where the system has modes, the access list on Windows
    if (process.platform !== 'win32') assert.equal(statSync(join(dir, '.env')).mode & 0o777, 0o600);
    // The file is written under another name, made private, and only then given its name: never half written.
    const acl = ctx.ran.find((r) => /icacls/.test(r.file) && /\.env/.test(r.args[0]!));
    assert.ok(acl, 'icacls ran for the .env file');
    // by its full path: a bare `icacls` is looked for in the folder ScrutifAI was started in first
    assert.equal(acl.file, 'C:\\Windows\\System32\\icacls.exe');
    assert.deepEqual(acl.args, [join(dir, '.env.tmp'), '/inheritance:r', '/grant:r', 'sam:F']);
    assert.ok(!existsSync(join(dir, '.env.tmp')));
  } finally { ctx.cleanup(); await app.close(); }
});

test('up: starts Compose, waits for the API, opens the browser with a one-time code, says what to do next, writes the local place, runs the helper, then stops', async () => {
  const app = await appServer();
  const ctx = tempCtx({ onPath: ['docker'], run: fakeDocker() });
  try {
    assert.equal(await up(ctx, { port: app.port, certs: certsFolder(ctx), totalMem: 64 * GB, signal: ctrlCWhenRunning(ctx), sleep: noSleep }), 0);
    const dir = localDir(ctx);
    const token = envOf(ctx).SCRUTIFAI_LOCAL_TOKEN!;
    const compose = `compose -p scrutifai-local --env-file ${join(dir, '.env')} -f ${join(dir, 'docker-compose.yml')}`;
    const calls = dockerCalls(ctx);
    assert.ok(calls.includes(`${compose} up -d`), calls.join('\n'));
    assert.ok(app.hits() >= 1);
    assert.equal(ctx.opened.length, 1);
    const link = ctx.opened[0]!;
    assert.ok(link.startsWith(`http://127.0.0.1:${app.port}/auth/local?code=`));
    assertCode(codeOf(link), token);
    const out = text(ctx);
    assert.ok(out.includes(link));
    // the token itself is never shown, never in the link and never on a command line
    assert.ok(!out.includes(token) && !/token=/.test(out));
    assert.ok(!ctx.ran.some((r) => r.args.join(' ').includes(token)));
    assert.match(out, /works once, for 5 minutes/);
    assert.ok(out.includes('To open ScrutifAI again, run: npx scrutifai open'));
    // E4: no second command to run. The rest is done in the app
    assert.ok(!/scrutifai connect|second window/.test(out), out);
    assert.ok(ctx.lines.includes('Do the rest in your browser: pick your AI there, then start a team.'));
    assert.match(out, /4 computers at once/);
    // no icon unless the command asks for one (index.ts passes its own entry file), and no window of its own on a PC without a program for one
    assert.ok(!/icon/i.test(out) && !existsSync(join(dir, 'icon-made')));
    assert.deepEqual(ctx.windows, []);
    assert.ok(out.includes('Keep this window open while you use ScrutifAI. Press Ctrl+C to stop.'));
    assert.deepEqual(loadLocalPlace(ctx), { api: `http://127.0.0.1:${app.port}`, web: `http://127.0.0.1:${app.port}` });
    // the signal ended the helper: the services are stopped
    const upAt = calls.indexOf(`${compose} up -d`);
    const downAt = calls.indexOf(`${compose} down`);
    assert.ok(downAt > upAt, calls.join('\n'));
    assert.match(out, /ScrutifAI is stopped\./);
    assert.match(out, /Your saved files and settings are kept/);
    assert.equal(localPhase(), 'idle');
  } finally { ctx.cleanup(); await app.close(); }
});

test('up again: keeps the secrets, the slot count and the token of the local place; --slots changes only the slots', async () => {
  const app = await appServer();
  const ctx = tempCtx({ onPath: ['docker'], run: fakeDocker() });
  try {
    const o = () => ({ port: app.port, signal: ctrlCWhenRunning(ctx), sleep: noSleep });
    assert.equal(await up(ctx, { ...o(), certs: certsFolder(ctx) }), 0);
    const first = envOf(ctx);
    saveLocalPlace(ctx, { ...loadLocalPlace(ctx)!, token: 'scr_local' });
    assert.equal(await up(ctx, { ...o(), totalMem: 8 * GB }), 0);
    assert.deepEqual(envOf(ctx), first);
    assert.equal(loadLocalPlace(ctx)!.token, 'scr_local');
    assert.equal(await up(ctx, { ...o(), slots: 2 }), 0);
    assert.deepEqual(envOf(ctx), { ...first, SCRUTIFAI_SLOTS: '2' });
  } finally { ctx.cleanup(); await app.close(); }
});

test('up keeps a setting the owner added to the .env file', async () => {
  const app = await appServer();
  const ctx = await installed(app);
  try {
    const p = join(localDir(ctx), '.env');
    writeFileSync(p, readFileSync(p, 'utf8') + 'PROXY_RATE_PER_MIN=900\n');
    assert.equal(await up(ctx, { signal: ctrlCWhenRunning(ctx), sleep: noSleep }), 0);
    assert.equal(envOf(ctx).PROXY_RATE_PER_MIN, '900');
  } finally { ctx.cleanup(); await app.close(); }
});

test('up keeps graphics card computers that were turned on by hand in a settings file from before the setting', async () => {
  const app = await appServer();
  const w: World = {};
  const ctx = await installed(app, w);
  try {
    // as an earlier version left it, with the two lines its owner wrote: no SCRUTIFAI_GRAPHICS_CARD line
    const p = join(localDir(ctx), '.env');
    const old = readFileSync(p, 'utf8').split('\n').filter((l) => !l.startsWith('SCRUTIFAI_GRAPHICS_CARD=')).join('\n');
    writeFileSync(p, `${old}SCRUTIFAI_GPU_SLOTS=3\nSCRUTIFAI_WSL_GPU=1\n`);
    // also on a PC that does not pass the check: what was written by hand is not second-guessed
    assert.equal(await up(ctx, { signal: ctrlCWhenRunning(ctx), sleep: noSleep }), 0);
    const env = envOf(ctx);
    assert.deepEqual([env.SCRUTIFAI_GRAPHICS_CARD, env.SCRUTIFAI_GPU_SLOTS, env.SCRUTIFAI_WSL_GPU], ['on', '3', '1']);
    assert.ok(ctx.lines.includes('Graphics card computers are on. This PC did not pass the graphics card check, so a graphics card computer may not work.'), text(ctx));
    // and on one that does
    Object.assign(w, { kernel: WSL_KERNEL, graphics: ok() });
    forget(ctx);
    assert.equal(await up(ctx, { signal: ctrlCWhenRunning(ctx), sleep: noSleep }), 0);
    assert.deepEqual([envOf(ctx).SCRUTIFAI_GRAPHICS_CARD, envOf(ctx).SCRUTIFAI_GPU_SLOTS, envOf(ctx).SCRUTIFAI_WSL_GPU], ['on', '3', '1']);
    assert.ok(ctx.lines.includes('Graphics card computers are on.'), text(ctx));
  } finally { ctx.cleanup(); await app.close(); }
});

test('up over an install from an older version: adds the keys its .env does not have yet, keeps the ones it has', async () => {
  const app = await appServer();
  const w: World = {};
  const ctx = await installed(app, w);
  try {
    const p = join(localDir(ctx), '.env');
    const before = envOf(ctx);
    const old = readFileSync(p, 'utf8').split('\n')
      .filter((l) => !/^SCRUTIFAI_(FILE_LINK_SECRET|WEB_URL|ALLOWED_HOSTS)=/.test(l)).join('\n');
    writeFileSync(p, old);
    w.volumes = ['scrutifai-local_db']; // its database is there, and its password is in the file: nothing to refuse
    assert.equal(await up(ctx, { signal: ctrlCWhenRunning(ctx), sleep: noSleep }), 0);
    const after = envOf(ctx);
    assert.match(after.SCRUTIFAI_FILE_LINK_SECRET!, /^[0-9a-f]{64}$/);
    assert.equal(after.SCRUTIFAI_WEB_URL, app.url);
    assert.equal(after.SCRUTIFAI_ALLOWED_HOSTS, 'server');
    for (const k of ['SCRUTIFAI_DB_PASSWORD', 'SCRUTIFAI_LOCAL_TOKEN', 'SCRUTIFAI_HOST_TOKEN', 'SCRUTIFAI_SLOTS', 'SCRUTIFAI_PORT']) {
      assert.equal(after[k], before[k], k);
    }
  } finally { ctx.cleanup(); await app.close(); }
});

test('up --port moves the address the owner opens with it', async () => {
  const app = await appServer();
  const other = await appServer();
  const ctx = await installed(app);
  try {
    assert.equal(await up(ctx, { port: other.port, signal: ctrlCWhenRunning(ctx), sleep: noSleep }), 0);
    assert.equal(envOf(ctx).SCRUTIFAI_PORT, String(other.port));
    assert.equal(envOf(ctx).SCRUTIFAI_WEB_URL, other.url);
  } finally { ctx.cleanup(); await app.close(); await other.close(); }
});

test('up with an old database on this PC but no settings file: makes no new password, says what to do, starts nothing', async () => {
  const ctx = tempCtx({ onPath: ['docker'], run: fakeDocker({ volumes: ['scrutifai-local_db'] }) });
  try {
    assert.equal(await up(ctx, { certs: certsFolder(ctx), signal: aborted(), sleep: noSleep }), 1);
    const out = text(ctx);
    assert.match(out, /database from before is still on this PC/);
    assert.ok(out.includes(join(localDir(ctx), '.env')));
    assert.match(out, /docker volume rm scrutifai-local_db scrutifai-local_files/);
    assert.ok(!existsSync(join(localDir(ctx), '.env')));
    assert.ok(!dockerCalls(ctx).some((c) => c.endsWith(' up -d')));
  } finally { ctx.cleanup(); }
});

test('up with a settings file that lost its database password, over an old database: makes no new password', async () => {
  const app = await appServer();
  const w: World = {};
  const ctx = await installed(app, w);
  try {
    const p = join(localDir(ctx), '.env');
    const before = readFileSync(p, 'utf8').replace(/^SCRUTIFAI_DB_PASSWORD=.*$/m, 'SCRUTIFAI_DB_PASSWORD=');
    writeFileSync(p, before);
    w.volumes = ['scrutifai-local_db'];
    assert.equal(await up(ctx, { signal: aborted(), sleep: noSleep }), 1);
    assert.match(text(ctx), /database from before is still on this PC/);
    assert.equal(readFileSync(p, 'utf8'), before);
    assert.ok(!dockerCalls(ctx).some((c) => c.endsWith(' up -d')));
    // with no old database the empty line is simply filled in
    w.volumes = [];
    forget(ctx);
    assert.equal(await up(ctx, { signal: ctrlCWhenRunning(ctx), sleep: noSleep }), 0);
    assert.match(envOf(ctx).SCRUTIFAI_DB_PASSWORD!, /^[0-9a-f]{64}$/);
  } finally { ctx.cleanup(); await app.close(); }
});

test('up when a part of ScrutifAI is not on this PC: names it, starts nothing', async () => {
  const ctx = tempCtx({ onPath: ['docker'], run: fakeDocker({ missing: ['scrutifai-server:open-dev'] }) });
  try {
    assert.equal(await up(ctx, { certs: certsFolder(ctx), signal: aborted(), sleep: noSleep }), 1);
    const out = text(ctx);
    assert.match(out, /scrutifai-server:open-dev/);
    assert.match(out, /not on this PC/);
    assert.ok(!dockerCalls(ctx).some((c) => c.endsWith(' up -d')));
    assert.ok(!dockerCalls(ctx).some((c) => c.startsWith('build') || c.startsWith('run')), 'no certificate and no programs before the parts are there');
  } finally { ctx.cleanup(); }
});

// -- up: this PC's own certificate ----------------------------------------------------------------------

/** A Docker that, on top of `w`, makes the two certificate files when the fixed script is run, as the proxy image does. */
function dockerWithCerts(w: World = {}, made: { key?: string; cert?: string; result?: RunResult } = {}) {
  const docker = fakeDocker(w);
  return (file: string, args: string[]): RunResult => {
    if (/docker/.test(file) && args[0] === 'run') {
      const mount = args[args.indexOf('-v') + 1]!;
      const dir = mount.slice(0, mount.lastIndexOf(':/out'));
      if (made.result) return made.result;
      writeFileSync(join(dir, 'mitmproxy-ca-cert.pem'), made.cert ?? CERT_PEM);
      writeFileSync(join(dir, 'mitmproxy-ca.pem'), made.key ?? KEY_PEM + CERT_PEM);
      return ok('made\n');
    }
    return docker(file, args);
  };
}
const builds = (ctx: TestCtx) => ctx.ran.filter((r) => /docker/.test(r.file) && r.args[0] === 'build');

test('up, first time: makes this PC\'s own certificate in a container of the proxy image, keeps the key private, and starts', async () => {
  const app = await appServer();
  const ctx = tempCtx({ onPath: ['docker'], run: dockerWithCerts(), env: { USERNAME: 'sam' } });
  try {
    assert.equal(await up(ctx, { port: app.port, totalMem: 64 * GB, signal: ctrlCWhenRunning(ctx), sleep: noSleep }), 0);
    const certs = join(localDir(ctx), 'certs');
    const run = ctx.ran.find((r) => /docker/.test(r.file) && r.args[0] === 'run')!;
    // the fixed script, in the install's own proxy image, with no network and only the certs folder mounted
    assert.deepEqual(run.args, ['run', '--rm', '--pull=never', '--network', 'none', '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
      '--entrypoint', 'python', '-v', `${certs}:/out`, 'scrutifai-egress:open-dev', '-I', '-c', CERT_SCRIPT]);
    assert.deepEqual([...CERT_FILES], ['mitmproxy-ca.pem', 'mitmproxy-ca-cert.pem']);
    for (const f of CERT_FILES) assert.ok(existsSync(join(certs, f)), f);
    assert.ok(ctx.ran.some((r) => /icacls/.test(r.file) && r.args[0] === join(certs, 'mitmproxy-ca.pem') && r.args.includes('sam:F')), 'the key file is for the user only');
    const out = text(ctx);
    assert.ok(out.includes('Making a certificate for this PC. Your computers need it to reach the internet.'));
    assert.ok(!/early version needs|--certs/.test(out), 'nothing to copy by hand any more');
    // no part of the key is said, put on a command line or copied into the build folder
    assert.ok(!JSON.stringify([ctx.lines, ctx.ran]).includes('NOT-A-REAL-KEY'));
    assert.ok(!existsSync(join(buildDirOf(localDir(ctx)), 'mitmproxy-ca.pem')));
    assert.equal(readFileSync(join(buildDirOf(localDir(ctx)), 'proxy-ca.crt'), 'utf8'), CERT_PEM);
    assert.ok(dockerCalls(ctx).some((c) => c.endsWith(' up -d')));
    // the second start makes no new certificate: the image is built with the first one
    forget(ctx);
    assert.equal(await up(ctx, { port: app.port, signal: ctrlCWhenRunning(ctx), sleep: noSleep }), 0);
    assert.ok(!ctx.ran.some((r) => /docker/.test(r.file) && r.args[0] === 'run'));
    assert.ok(!text(ctx).includes('Making a certificate'));
  } finally { ctx.cleanup(); await app.close(); }
});

test('up when the certificate cannot be made: says what Docker said, starts nothing, and the next start tries again', async () => {
  const ctx = tempCtx({ onPath: ['docker'], run: dockerWithCerts({}, { result: fail('docker: no space left on device') }) });
  try {
    assert.equal(await up(ctx, { signal: aborted(), sleep: noSleep }), 1);
    const out = text(ctx);
    assert.ok(out.includes('ScrutifAI could not make the certificate for this PC. Docker said:'));
    assert.ok(out.includes('no space left on device'));
    assert.ok(out.includes('Try again with: npx scrutifai start'));
    assert.ok(!dockerCalls(ctx).some((c) => c.endsWith(' up -d') || c.startsWith('build')));
    assert.ok(!existsSync(join(localDir(ctx), 'certs', 'mitmproxy-ca.pem')));
  } finally { ctx.cleanup(); }
});

test('up with one of the two certificate files missing: says so and makes no new one over it', async () => {
  const ctx = tempCtx({ onPath: ['docker'], run: dockerWithCerts() });
  try {
    const certs = join(localDir(ctx), 'certs');
    mkdirSync(certs, { recursive: true });
    writeFileSync(join(certs, 'mitmproxy-ca-cert.pem'), CERT_PEM);
    assert.equal(await up(ctx, { signal: aborted(), sleep: noSleep }), 1);
    const out = text(ctx);
    assert.ok(out.includes(`The certificate files in ${certs} are not complete: mitmproxy-ca.pem and mitmproxy-ca-cert.pem belong together.`));
    assert.ok(out.includes('Put the missing one back, or delete that folder and run this again: npx scrutifai start'));
    assert.ok(!ctx.ran.some((r) => r.args[0] === 'run' || r.args[0] === 'build'));
  } finally { ctx.cleanup(); }
});

test('up for an install with a desktop image of its own and no certificate files: asks for the files that image was built with', async () => {
  const app = await appServer();
  const ctx = tempCtx({ onPath: ['docker'], run: dockerWithCerts() });
  try {
    mkdirSync(localDir(ctx), { recursive: true });
    writeFileSync(join(localDir(ctx), '.env'), 'SCRUTIFAI_DESKTOP_IMAGE=scrutifai-desktop:l1\n');
    assert.equal(await up(ctx, { port: app.port, signal: aborted(), sleep: noSleep }), 1);
    const out = text(ctx);
    assert.ok(out.includes('This install uses a set of programs of its own (scrutifai-desktop:l1).'));
    assert.match(out, /mitmproxy-ca\.pem and mitmproxy-ca-cert\.pem/);
    assert.ok(out.includes('npx scrutifai start --certs <folder>'));
    assert.ok(!ctx.ran.some((r) => r.args[0] === 'run' || r.args[0] === 'build'), 'a new certificate would not fit that image');
    // with its files it starts as before: its image is checked, nothing is built, and its settings stay
    forget(ctx);
    assert.equal(await up(ctx, { port: app.port, certs: certsFolder(ctx), signal: ctrlCWhenRunning(ctx), sleep: noSleep }), 0);
    assert.equal(envOf(ctx).SCRUTIFAI_DESKTOP_IMAGE, 'scrutifai-desktop:l1');
    assert.ok(dockerCalls(ctx).includes('image inspect scrutifai-desktop:l1'));
    assert.equal(builds(ctx).length, 0);
    assert.deepEqual(readApps(localDir(ctx)), {});
  } finally { ctx.cleanup(); await app.close(); }
});

// -- up: the programs of the computers ------------------------------------------------------------------------

test('up, first time with no terminal: the recommended programs, one line that says so, one build, and the choice is saved', async () => {
  const app = await appServer();
  const ctx = tempCtx({ onPath: ['docker'], run: fakeDocker() });
  try {
    assert.equal(await up(ctx, { port: app.port, certs: certsFolder(ctx), signal: ctrlCWhenRunning(ctx), sleep: noSleep }), 0);
    const dir = buildDirOf(localDir(ctx));
    assert.deepEqual(builds(ctx).map((b) => b.args), [['build', '--progress=plain', '-t', 'scrutifai-desktop:local', '-f', join(dir, 'Dockerfile'), dir]]);
    assert.match(readFileSync(join(dir, 'Dockerfile'), 'utf8'), /^FROM scrutifai-desktop-base:dev$/m);
    assert.match(readFileSync(join(dir, 'Dockerfile'), 'utf8'), /bash \/packs\/finish\.sh beta zeta$/m);
    const out = text(ctx);
    assert.ok(out.includes('Your computers get the recommended programs. To choose others, run: npx scrutifai apps'));
    assert.ok(out.includes('Your computers now have: Beta, Zeta.'));
    assert.ok(out.indexOf('Your computers now have') < out.indexOf('Starting ScrutifAI on this PC...'), 'the programs are there before anything starts');
    assert.equal(readApps(localDir(ctx)).choice, 'recommended');
    // the next start builds nothing and says nothing about programs
    forget(ctx);
    assert.equal(await up(ctx, { port: app.port, signal: ctrlCWhenRunning(ctx), sleep: noSleep }), 0);
    assert.equal(builds(ctx).length, 0);
    assert.ok(!/programs/.test(text(ctx)), text(ctx));
  } finally { ctx.cleanup(); await app.close(); }
});

test('up, first time in a terminal: asks which programs, and Enter alone means Recommended. Never asked again', async () => {
  const app = await appServer();
  const ctx = tempCtx({ onPath: ['docker'], run: fakeDocker() });
  const asked: string[] = [];
  ctx.ask = async (q) => { asked.push(q); return '2'; };
  try {
    assert.equal(await up(ctx, { port: app.port, certs: certsFolder(ctx), signal: ctrlCWhenRunning(ctx), sleep: noSleep }), 0);
    assert.equal(asked.length, 1);
    assert.ok(text(ctx).includes('Which programs should your computers have?'));
    assert.equal(readApps(localDir(ctx)).choice, 'basic');
    assert.equal(await up(ctx, { port: app.port, signal: ctrlCWhenRunning(ctx), sleep: noSleep }), 0);
    assert.equal(asked.length, 1);
    // update never asks
    ctx.ask = async () => { throw new Error('update asked a question'); };
    assert.equal(await update(ctx, { sleep: noSleep }), 0);
  } finally { ctx.cleanup(); await app.close(); }
});

test('up --apps answers the question without asking: the two words, or names with commas', async () => {
  const app = await appServer();
  const ctx = tempCtx({ onPath: ['docker'], run: fakeDocker(), env: { SCRUTIFAI_NO_BROWSER: '1' } });
  ctx.ask = async () => { throw new Error('asked although --apps was given'); };
  try {
    const args = ['up', '--no-shortcut', '--port', String(app.port), '--certs', certsFolder(ctx)];
    const ac = new AbortController();
    ac.abort();
    // stopped right after the programs are set up: nothing is started
    assert.equal(await main([...args, '--apps', 'Zeta, alpha calc'], ctx, { signal: ac.signal }), 0);
    assert.deepEqual(readApps(localDir(ctx)).choice, ['zeta', 'alpha']);
    assert.equal(await main([...args, '--apps', 'basic'], ctx, { signal: ac.signal }), 0);
    assert.equal(readApps(localDir(ctx)).choice, 'basic');
    assert.equal(builds(ctx).length, 2);
    // a name that is no program: nothing is changed, built or started
    forget(ctx);
    assert.equal(await main([...args, '--apps', 'zeta,nothing'], ctx, { signal: ac.signal }), 1);
    assert.ok(text(ctx).includes('There is no program called "nothing". See the list with: npx scrutifai apps'));
    assert.equal(readApps(localDir(ctx)).choice, 'basic');
    assert.equal(await main([...args, '--apps', ' , '], ctx, { signal: ac.signal }), 1);
    assert.ok(text(ctx).includes('--apps is recommended, basic, or names of programs with commas between them'));
    assert.equal(builds(ctx).length, 0);
    assert.ok(!dockerCalls(ctx).some((c) => c.endsWith(' up -d')));
  } finally { ctx.cleanup(); await app.close(); }
});

test('up when the base image is not on this PC: says so plainly, starts nothing', async () => {
  const ctx = tempCtx({ onPath: ['docker'], run: fakeDocker({ missing: ['scrutifai-desktop-base:dev'] }) });
  try {
    assert.equal(await up(ctx, { certs: certsFolder(ctx), sleep: noSleep }), 1);
    const out = text(ctx);
    assert.ok(out.includes('The starting set of programs for your computers (scrutifai-desktop-base:dev) is not on this PC yet.'));
    assert.ok(!dockerCalls(ctx).some((c) => c.endsWith(' up -d') || c.startsWith('build') || c.startsWith('pull')));
  } finally { ctx.cleanup(); }
});

test('up when the programs cannot be set up: says what Docker said, starts nothing', async () => {
  const docker = fakeDocker();
  const ctx = tempCtx({ onPath: ['docker'], run: (f, a) => (a[0] === 'build' ? fail('ERROR: failed to solve: no space left on device') : docker(f, a)) });
  try {
    assert.equal(await up(ctx, { certs: certsFolder(ctx), sleep: noSleep }), 1);
    const out = text(ctx);
    assert.ok(out.includes('The programs for your computers could not be set up. Docker said:'));
    assert.ok(out.includes('no space left on device'));
    assert.ok(!dockerCalls(ctx).some((c) => c.endsWith(' up -d')));
    assert.ok(!existsSync(upLock(ctx)));
  } finally { ctx.cleanup(); }
});

test('Ctrl+C while the programs are set up: the build is stopped, nothing is started', async () => {
  const docker = fakeDocker();
  const ac = new AbortController();
  let got: AbortSignal | undefined;
  const ctx = tempCtx({ onPath: ['docker'], run: (f, a, o) => {
    if (a[0] !== 'build') return docker(f, a);
    got = (o as RunOptions | undefined)?.signal;
    ac.abort();
    return fail('context canceled');
  } });
  try {
    assert.equal(await up(ctx, { certs: certsFolder(ctx), signal: ac.signal, sleep: noSleep }), 0);
    assert.equal(got, ac.signal, 'the build can be stopped');
    assert.equal(ctx.lines.at(-1), 'Stopped. Nothing was started.');
    assert.ok(!dockerCalls(ctx).some((c) => c.endsWith(' up -d')));
    assert.equal(localPhase(), 'idle');
  } finally { ctx.cleanup(); }
});

test('up --apps on an install with a desktop image of its own: changes it to this PC\'s own image, but not while computers run', async () => {
  const app = await appServer();
  const w: World = {};
  const ctx = tempCtx({ onPath: ['docker'], run: fakeDocker(w) });
  try {
    mkdirSync(localDir(ctx), { recursive: true });
    writeFileSync(join(localDir(ctx), '.env'), 'SCRUTIFAI_DESKTOP_IMAGE=scrutifai-desktop:l1\n');
    w.runs = RUNS;
    assert.equal(await up(ctx, { certs: certsFolder(ctx), apps: 'basic', signal: aborted(), sleep: noSleep }), 1);
    assert.match(text(ctx), /2 computers are running\. Changing this install to programs you choose restarts ScrutifAI, and that would end them\./);
    assert.equal(envOf(ctx).SCRUTIFAI_DESKTOP_IMAGE, 'scrutifai-desktop:l1');
    w.runs = [];
    forget(ctx);
    assert.equal(await up(ctx, { port: app.port, certs: certsFolder(ctx), apps: 'basic', signal: ctrlCWhenRunning(ctx), sleep: noSleep }), 0);
    assert.equal(envOf(ctx).SCRUTIFAI_DESKTOP_IMAGE, 'scrutifai-desktop:local');
    assert.equal(builds(ctx).length, 1);
  } finally { ctx.cleanup(); await app.close(); }
});

// -- up: starting -------------------------------------------------------------------------------------

test('up when the API never answers: says so and how to look, returns 1', async () => {
  const app = await appServer({ healthy: false });
  const ctx = tempCtx({ onPath: ['docker'], run: fakeDocker() });
  try {
    assert.equal(await up(ctx, { port: app.port, certs: certsFolder(ctx), sleep: noSleep, healthTries: 3 }), 1);
    const out = text(ctx);
    assert.match(out, /did not start/);
    assert.match(out, /docker logs scrutifai-local-server-1/);
    assert.equal(ctx.opened.length, 0);
  } finally { ctx.cleanup(); await app.close(); }
});

for (const [name, words] of [
  ['Linux', 'Error response from daemon: Bind for 127.0.0.1:8642 failed: port is already allocated'],
  ['Windows', 'Error response from daemon: Ports are not available: exposing port TCP 127.0.0.1:8642 -> 0.0.0.0:0: listen tcp 127.0.0.1:8642: bind: Only one usage of each socket address is normally permitted.'],
  ['another program', 'Error response from daemon: failed to bind host port for 127.0.0.1:8642: address already in use'],
] as const) {
  test(`up when the port is taken says to pick another (${name} wording)`, async () => {
    const ctx = tempCtx({ onPath: ['docker'], run: fakeDocker({ composeUp: fail(words) }) });
    try {
      assert.equal(await up(ctx, { certs: certsFolder(ctx), sleep: noSleep }), 1);
      const out = text(ctx);
      assert.match(out, /Port 8642 is already in use/);
      assert.match(out, /npx scrutifai start --port/);
    } finally { ctx.cleanup(); }
  });
}

test('up when Docker refuses for another reason: Docker\'s words and where to look', async () => {
  const ctx = tempCtx({ onPath: ['docker'], run: fakeDocker({ composeUp: fail('dependency failed to start: container scrutifai-local-server-1 is unhealthy') }) });
  try {
    assert.equal(await up(ctx, { certs: certsFolder(ctx), sleep: noSleep }), 1);
    const out = text(ctx);
    assert.match(out, /Docker could not start ScrutifAI/);
    assert.match(out, /is unhealthy/);
    assert.match(out, /docker logs scrutifai-local-server-1/);
  } finally { ctx.cleanup(); }
});

test('up when a part did not stay up: names it in plain words and where to look, opens nothing', async () => {
  const app = await appServer();
  const ps = [
    '{"Service":"server","State":"running","Health":"healthy"}',
    '{"Service":"egress","State":"exited","Health":""}',
    '{"Service":"host-agent","State":"restarting","Health":""}',
  ].join('\n');
  const ctx = tempCtx({ onPath: ['docker'], run: fakeDocker({ ps }) });
  try {
    assert.equal(await up(ctx, { port: app.port, certs: certsFolder(ctx), sleep: noSleep }), 1);
    const out = text(ctx);
    assert.match(out, /did not start: the internet proxy, the computer starter/);
    assert.match(out, /docker logs scrutifai-local-egress/);
    assert.equal(ctx.opened.length, 0);
  } finally { ctx.cleanup(); await app.close(); }
});

test('Ctrl+C while Compose starts: what was started is stopped, the browser is not opened', async () => {
  const app = await appServer();
  const ac = new AbortController();
  const ctx = tempCtx({ onPath: ['docker'], run: fakeDocker({ composeUp: () => { ac.abort(); return ok(); } }) });
  try {
    assert.equal(await up(ctx, { port: app.port, certs: certsFolder(ctx), signal: ac.signal, sleep: noSleep }), 0);
    const calls = dockerCalls(ctx);
    const upAt = calls.findIndex((c) => c.endsWith(' up -d'));
    const downAt = calls.findIndex((c) => c.endsWith(' down'));
    assert.ok(upAt >= 0 && downAt > upAt, calls.join('\n'));
    assert.equal(ctx.opened.length, 0);
    assert.equal(app.hits(), 0, 'no waiting for the API after Ctrl+C');
    const out = text(ctx);
    assert.match(out, /ScrutifAI is stopped\./);
    assert.ok(!/ScrutifAI is running/.test(out));
    assert.ok(!/could not start/.test(out));
  } finally { ctx.cleanup(); await app.close(); }
});

test('Ctrl+C while Compose is being killed by it: no error about Docker, the rest is stopped', async () => {
  const ac = new AbortController();
  const ctx = tempCtx({ onPath: ['docker'], run: fakeDocker({ composeUp: () => { ac.abort(); return fail('canceled'); } }) });
  try {
    assert.equal(await up(ctx, { certs: certsFolder(ctx), signal: ac.signal, sleep: noSleep }), 0);
    assert.ok(dockerCalls(ctx).some((c) => c.endsWith(' down')));
    assert.ok(!/could not start/.test(text(ctx)));
  } finally { ctx.cleanup(); }
});

test('Ctrl+C while waiting for the API: the wait ends at once, the services are stopped, the browser is not opened', async () => {
  const app = await appServer({ healthy: false });
  const ac = new AbortController();
  const ctx = tempCtx({ onPath: ['docker'], run: fakeDocker() });
  let sleeps = 0;
  try {
    const sleep = async () => { sleeps += 1; if (sleeps === 2) ac.abort(); };
    assert.equal(await up(ctx, { port: app.port, certs: certsFolder(ctx), signal: ac.signal, sleep, healthTries: 1000 }), 0);
    assert.equal(sleeps, 2);
    assert.ok(dockerCalls(ctx).some((c) => c.endsWith(' down')));
    assert.equal(ctx.opened.length, 0);
    assert.ok(!/did not start/.test(text(ctx)));
    assert.match(text(ctx), /ScrutifAI is stopped\./);
  } finally { ctx.cleanup(); await app.close(); }
});

test('Ctrl+C before anything was started: starts nothing and says so', async () => {
  const ctx = tempCtx({ onPath: ['docker'], run: fakeDocker() });
  try {
    assert.equal(await up(ctx, { certs: certsFolder(ctx), signal: aborted(), sleep: noSleep }), 0);
    assert.ok(!dockerCalls(ctx).some((c) => c.endsWith(' up -d') || c.endsWith(' down')));
    assert.match(text(ctx), /Nothing was started/);
  } finally { ctx.cleanup(); }
});

test('a second Ctrl+C never cuts a stop short', () => {
  // nothing of ours runs (other commands): the first press asks to stop, the second ends the command
  assert.deepEqual(interruptAction('idle', 0), {});
  assert.deepEqual(interruptAction('idle', 1), { exit: true });
  // the helper runs: the first press starts the stop
  assert.deepEqual(interruptAction('helping', 0), {});
  // while starting: it stops once the start has finished
  assert.equal(interruptAction('starting', 0).exit, undefined);
  assert.match(interruptAction('starting', 0).say!, /please wait/);
  // while stopping: it says so and goes on
  assert.deepEqual(interruptAction('stopping', 0), { say: 'Still stopping, please wait.' });
  assert.deepEqual(interruptAction('stopping', 1), { say: 'Still stopping, please wait.' });
  assert.deepEqual(interruptAction('helping', 1), { say: 'Still stopping, please wait.' });
  assert.deepEqual(interruptAction('busy', 1), { say: 'Still working, please wait.' });
  // a stop that hangs can still be left, and is told how to finish it
  const out = interruptAction('stopping', 4);
  assert.equal(out.exit, true);
  assert.match(out.say!, /npx scrutifai down/);
});

test('a developer can name the project: its own containers, label and prefix', async () => {
  const app = await appServer();
  const ctx = await installed(app, {}, { SCRUTIFAI_LOCAL_PROJECT: 'scrutifai-t3' });
  try {
    const env = envOf(ctx);
    assert.equal(env.SCRUTIFAI_PROJECT, 'scrutifai-t3');
    assert.equal(env.SCRUTIFAI_RUN_LABEL, 'scrutifai.t3.run');
    assert.equal(await up(ctx, { signal: ctrlCWhenRunning(ctx), sleep: noSleep }), 0);
    assert.ok(dockerCalls(ctx).some((c) => c.startsWith('compose -p scrutifai-t3 ') && c.endsWith(' up -d')));
  } finally { ctx.cleanup(); await app.close(); }
});

// A Ctrl+C typed in the window must not reach a running `docker compose`. On Linux that takes a child of its own
// process group (detached). On Windows a detached child has no console, so the Compose plugin opens a visible window
// of its own: there the child is started hidden and not detached, which already gives it a console of its own.
for (const platform of ['win32', 'linux'] as const) {
  test(`Docker is run out of reach of this window's Ctrl+C (${platform}) and without the shell's ScrutifAI settings`, async () => {
    const app = await appServer();
    const ctx = tempCtx({ platform, onPath: ['docker'], env: { PATH: '/bin', SCRUTIFAI_PORT: '9000', SCRUTIFAI_DB_PASSWORD: 'shell', SCRUTIFAI_API: 'http://x',
      PROXY_RATE_PER_MIN: '1', DOCKER_HOST: 'tcp://d' } });
    const seen: { args: string[]; opts: RunOptions | undefined }[] = [];
    const docker = fakeDocker({ version: '29.0.0' });
    ctx.run = async (file, args, opts) => { if (/docker/.test(file)) seen.push({ args, opts }); return docker(file, args); };
    try {
      assert.equal(await up(ctx, { port: app.port, certs: certsFolder(ctx), signal: ctrlCWhenRunning(ctx), sleep: noSleep }), 0);
      assert.ok(seen.length > 3);
      for (const s of seen) {
        assert.equal(Boolean(s.opts?.detached), platform !== 'win32', s.args.join(' '));
        const env = s.opts?.env ?? {};
        assert.deepEqual(Object.keys(env).filter((k) => k.startsWith('SCRUTIFAI_') || k === 'PROXY_RATE_PER_MIN'), [], s.args.join(' '));
        assert.equal(env.PATH, '/bin');
        assert.equal(env.DOCKER_HOST, 'tcp://d');
      }
    } finally { ctx.cleanup(); await app.close(); }
  });
}

test('up while its window is already open and ScrutifAI answers: opens it as `open` does, starts nothing, ends well', async () => {
  const app = await appServer({ signIn: 'ok' });
  const ctx = await installed(app);
  try {
    ctx.openUrl = (u: string) => { ctx.opened.push(u); };
    writeFileSync(join(localDir(ctx), 'up.pid'), String(process.ppid)); // another process that is alive
    assert.equal(await up(ctx, { sleep: noSleep, shortcut: { entry: 'C:\\x\\index.js' } }), 0);
    assert.equal(ctx.lines[0], 'ScrutifAI is already running on this PC. Opening it in your browser.');
    assert.equal(ctx.opened.length, 1);
    const link = ctx.opened[0]!;
    assert.ok(link.startsWith(`${app.url}/auth/local?code=`));
    assertCode(codeOf(link), envOf(ctx).SCRUTIFAI_LOCAL_TOKEN!);
    assert.ok(ctx.lines[1]!.endsWith(link) && /works once, for 5 minutes/.test(ctx.lines[1]!));
    // X3: the other window may be gone while its lock file stayed (its number went to another program): what to do then
    // Y7: only when no other window is open. With one open, deleting the file and starting again would run two.
    assert.equal(ctx.lines[2], `If the app says this PC does not answer and no other ScrutifAI window is open, delete the file ${join(localDir(ctx), 'up.pid')} and start ScrutifAI again.`);
    assert.equal(ctx.lines.length, 3);
    // nothing was started, stopped or made, and the other window's lock is left alone
    assert.ok(!dockerCalls(ctx).some((c) => / (up -d|down)$/.test(c)), dockerCalls(ctx).join('\n'));
    assert.equal(readFileSync(join(localDir(ctx), 'up.pid'), 'utf8'), String(process.ppid));
    assert.ok(!existsSync(join(localDir(ctx), 'icon-made')));
    assert.ok(!text(ctx).includes(envOf(ctx).SCRUTIFAI_LOCAL_TOKEN!));
  } finally { ctx.cleanup(); await app.close(); }
});

test('up while its window is already open, on a PC with a program for ScrutifAI\'s own window: opens that window; --browser the tab', async () => {
  const app = await appServer({ signIn: 'ok' });
  const made = await installed(app);
  const ctx = tempCtx({ onPath: ['docker'], run: fakeDocker(), appWindow: true });
  try {
    cpSync(join(made.home, '.scrutifai'), join(ctx.home, '.scrutifai'), { recursive: true });
    writeFileSync(join(localDir(ctx), 'up.pid'), String(process.ppid));
    assert.equal(await up(ctx, { sleep: noSleep }), 0);
    assert.equal(ctx.lines[0], 'ScrutifAI is already running on this PC. Opening it in its own window.');
    assert.equal(ctx.windows.length, 1);
    assert.ok(ctx.windows[0]!.startsWith(`${app.url}/auth/local?code=`));
    assert.deepEqual(ctx.opened, []);
    forget(ctx);
    assert.equal(await up(ctx, { sleep: noSleep, browser: true }), 0);
    assert.equal(ctx.lines[0], 'ScrutifAI is already running on this PC. Opening it in your browser.');
    assert.equal(ctx.opened.length, 1);
    assert.equal(ctx.windows.length, 1, 'no second window');
  } finally { ctx.cleanup(); made.cleanup(); await app.close(); }
});

test('up while its window is already open but ScrutifAI does not answer: says so, changes nothing', async () => {
  const app = await appServer();
  const ctx = await installed(app);
  const sick = await appServer({ healthy: false });
  try {
    writeFileSync(join(localDir(ctx), 'up.pid'), String(process.ppid)); // another process that is alive
    // it answers, but it is not well: not opened
    const env = join(localDir(ctx), '.env');
    const kept = readFileSync(env, 'utf8');
    writeFileSync(env, kept.replace(/^SCRUTIFAI_PORT=.*$/m, `SCRUTIFAI_PORT=${sick.port}`));
    assert.equal(await up(ctx, { signal: aborted(), sleep: noSleep }), 1);
    assert.match(text(ctx), /already open in another window/);
    assert.deepEqual(ctx.opened, []);
    writeFileSync(env, kept);
    forget(ctx);
    // it does not answer at all
    await app.close();
    assert.equal(await up(ctx, { signal: aborted(), sleep: noSleep }), 1);
    assert.match(text(ctx), /already open in another window/);
    assert.deepEqual(ctx.opened, []);
    assert.ok(!dockerCalls(ctx).some((c) => c.endsWith(' up -d')));
  } finally { ctx.cleanup(); await sick.close(); }
});

test('up after a window that is gone: a lock from before this PC started, or of a process that ended, does not block', async () => {
  const app = await appServer();
  const ctx = await installed(app);
  try {
    writeFileSync(join(localDir(ctx), 'up.pid'), String(process.ppid));
    // a file from before this PC last started does not block: that window is gone, whoever has its process id now
    const beforeStart = Date.now() / 1000 - uptime() - 60;
    utimesSync(join(localDir(ctx), 'up.pid'), beforeStart, beforeStart);
    forget(ctx);
    assert.equal(await up(ctx, { signal: ctrlCWhenRunning(ctx), sleep: noSleep }), 0);
    // a window that is gone does not block
    writeFileSync(join(localDir(ctx), 'up.pid'), '999999999');
    forget(ctx);
    assert.equal(await up(ctx, { signal: ctrlCWhenRunning(ctx), sleep: noSleep }), 0);
    assert.ok(!existsSync(join(localDir(ctx), 'up.pid')));
  } finally { ctx.cleanup(); await app.close(); }
});

// -- E4 and E6: the window of its own, the icon, and a start from the icon -------------------------------------------

test('up on a PC with a program for ScrutifAI\'s own window: opens it there, and says that closing that window does not stop ScrutifAI', async () => {
  const app = await appServer();
  const ctx = tempCtx({ onPath: ['docker'], run: fakeDocker(), appWindow: true });
  const ac = new AbortController();
  ctx.openApp = async (u: string) => { ctx.windows.push(u); ac.abort(); return 'window' as const; };
  try {
    assert.equal(await up(ctx, { port: app.port, certs: certsFolder(ctx), totalMem: 64 * GB, signal: ac.signal, sleep: noSleep }), 0);
    assert.equal(ctx.windows.length, 1);
    const link = ctx.windows[0]!;
    assert.ok(link.startsWith(`http://127.0.0.1:${app.port}/auth/local?code=`));
    assertCode(codeOf(link), envOf(ctx).SCRUTIFAI_LOCAL_TOKEN!);
    assert.deepEqual(ctx.opened, [], 'no browser tab as well');
    assert.ok(ctx.lines.includes(`Opening ScrutifAI in its own window: ${link}`));
    assert.ok(ctx.lines.includes('Do the rest in that window: pick your AI there, then start a team.'));
    assert.ok(ctx.lines.includes('Keep this window open while you use ScrutifAI. Closing the ScrutifAI window does not stop it. Press Ctrl+C here to stop.'));
    assert.ok(!/your browser/.test(text(ctx)), text(ctx));
  } finally { ctx.cleanup(); await app.close(); }
});

test('up --browser: the browser tab, also on a PC with a program for the window', async () => {
  const app = await appServer();
  const ctx = tempCtx({ onPath: ['docker'], run: fakeDocker(), appWindow: true });
  try {
    assert.equal(await up(ctx, { port: app.port, certs: certsFolder(ctx), totalMem: 64 * GB, signal: ctrlCWhenRunning(ctx), sleep: noSleep, browser: true }), 0);
    assert.equal(ctx.opened.length, 1);
    assert.deepEqual(ctx.windows, []);
    assert.ok(ctx.lines.includes(`Opening it in your browser: ${ctx.opened[0]}`));
    assert.ok(ctx.lines.includes('Keep this window open while you use ScrutifAI. Press Ctrl+C to stop.'));
  } finally { ctx.cleanup(); await app.close(); }
});

/** A fake docker, and a stand-in for Windows PowerShell that says it made both shortcuts. `calls`: what it was given. */
function withPowerShell(w: World = {}, said = 'made Desktop\r\nmade Programs\r\n') {
  const docker = fakeDocker(w);
  const calls: { file: string; args: string[]; env?: NodeJS.ProcessEnv; cwd?: string }[] = [];
  const run = (file: string, args: string[], o?: RunOptions): RunResult => {
    if (!/powershell\.exe$/i.test(file)) return docker(file, args);
    calls.push({ file, args, env: o?.env, cwd: o?.cwd });
    return ok(said);
  };
  return { run, calls };
}
const ENTRY = 'C:\\Tools\\scrutifai\\dist\\index.js';

test('up makes the icon once, after the first good start: one PowerShell call by full path, one line, and a mark so a deleted icon stays deleted', async () => {
  const app = await appServer();
  const ps = withPowerShell();
  const ctx = tempCtx({ onPath: ['docker'], run: ps.run });
  const again = { port: app.port, totalMem: 64 * GB, sleep: noSleep, shortcut: { entry: ENTRY, node: 'C:\\Program Files\\nodejs\\node.exe' } };
  try {
    assert.equal(await up(ctx, { ...again, certs: certsFolder(ctx), signal: ctrlCWhenRunning(ctx) }), 0);
    assert.equal(ps.calls.length, 1);
    const call = ps.calls[0]!;
    assert.equal(call.file, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
    assert.deepEqual(call.args, ['-NoProfile', '-NonInteractive', '-Command', SHORTCUT_PS]);
    assert.equal(call.env!.SCRUTIFAI_LNK_TARGET, 'C:\\Program Files\\nodejs\\node.exe');
    assert.equal(call.env!.SCRUTIFAI_LNK_ARGS, `"${ENTRY}" up --wait-on-error`);
    assert.equal(call.env!.SCRUTIFAI_LNK_DIR, ctx.home);
    assert.equal(call.env!.SCRUTIFAI_LNK_ICON, join(localDir(ctx), 'scrutifai.ico'));
    assert.ok(existsSync(join(localDir(ctx), 'scrutifai.ico')));
    // the install's secrets are not in what PowerShell is given
    const token = envOf(ctx).SCRUTIFAI_LOCAL_TOKEN!;
    assert.ok(!JSON.stringify(call).includes(token));
    // X4: the line comes when the icon is made, and `up` does not wait for that before it goes on
    const at = ctx.lines.indexOf('A ScrutifAI icon is on your desktop and in the Start menu.');
    assert.ok(at > ctx.lines.indexOf('Keep this window open while you use ScrutifAI. Press Ctrl+C to stop.'), text(ctx));
    assert.ok(existsSync(join(localDir(ctx), 'icon-made')));
    // the next start makes none and says nothing of it
    forget(ctx);
    assert.equal(await up(ctx, { ...again, signal: ctrlCWhenRunning(ctx) }), 0);
    assert.equal(ps.calls.length, 1);
    assert.ok(!/icon/i.test(text(ctx)));
  } finally { ctx.cleanup(); await app.close(); }
});

test('up when the icon cannot be made: one plain line, the start goes on, and the next start tries again', async () => {
  const app = await appServer();
  const ps = withPowerShell({}, '');
  const ctx = tempCtx({ onPath: ['docker'], run: ps.run });
  const opts = { port: app.port, totalMem: 64 * GB, sleep: noSleep, shortcut: { entry: ENTRY, node: 'C:\\Program Files\\nodejs\\node.exe' } };
  try {
    assert.equal(await up(ctx, { ...opts, certs: certsFolder(ctx), signal: ctrlCWhenRunning(ctx) }), 0);
    assert.equal(ctx.lines.filter((l) => /icon/i.test(l)).join('|'), 'ScrutifAI could not make its desktop icon on this PC. To start ScrutifAI, run: npx scrutifai start');
    assert.match(text(ctx), /ScrutifAI is running on this PC\./);
    assert.ok(!existsSync(join(localDir(ctx), 'icon-made')));
    assert.equal(await up(ctx, { ...opts, signal: ctrlCWhenRunning(ctx) }), 0);
    assert.equal(ps.calls.length, 2);
  } finally { ctx.cleanup(); await app.close(); }
});

test('a start that failed makes no icon', async () => {
  const ps = withPowerShell({ composeUp: fail('boom') });
  const ctx = tempCtx({ onPath: ['docker'], run: ps.run });
  try {
    assert.equal(await up(ctx, { certs: certsFolder(ctx), totalMem: 64 * GB, sleep: noSleep, shortcut: { entry: ENTRY } }), 1);
    assert.equal(ps.calls.length, 0);
    assert.ok(!existsSync(join(localDir(ctx), 'icon-made')));
  } finally { ctx.cleanup(); }
});

test('the scrutifai command: up asks for the icon with its own entry file, and --no-shortcut for none', async () => {
  const app = await appServer();
  const ps = withPowerShell();
  const ctx = tempCtx({ onPath: ['docker'], run: ps.run });
  try {
    const args = ['up', '--port', String(app.port), '--certs', certsFolder(ctx)];
    assert.equal(await main([...args, '--no-shortcut'], ctx, { signal: ctrlCWhenRunning(ctx), entry: ENTRY }), 0);
    assert.equal(ps.calls.length, 0);
    assert.ok(!existsSync(join(localDir(ctx), 'icon-made')));
    assert.equal(await main(args, ctx, { signal: ctrlCWhenRunning(ctx), entry: ENTRY }), 0);
    assert.equal(ps.calls.length, 1);
    assert.equal(ps.calls[0]!.env!.SCRUTIFAI_LNK_ARGS, `"${ENTRY}" up --wait-on-error`);
    assert.equal(ps.calls[0]!.env!.SCRUTIFAI_LNK_TARGET, process.execPath);
  } finally { ctx.cleanup(); await app.close(); }
});

test('start is the name people read for up: the same start to the end, and no line names the old command', async () => {
  for (const name of ['start', 'up']) {
    const app = await appServer({ signIn: 'ok' });
    const ctx = tempCtx({ onPath: ['docker'], run: fakeDocker(), env: { SCRUTIFAI_NO_BROWSER: '1' } });
    try {
      const args = [name, '--no-shortcut', '--apps', 'basic', '--port', String(app.port), '--certs', certsFolder(ctx)];
      assert.equal(await main(args, ctx, { signal: ctrlCWhenRunning(ctx) }), 0, name);
      const out = text(ctx);
      assert.ok(out.includes('Starting ScrutifAI on this PC...') && out.includes('ScrutifAI is running on this PC.'), out);
      assert.ok(dockerCalls(ctx).some((c) => c.endsWith(' up -d')), name);
      // stopped with Ctrl+C: the line names the command people read, whichever name was typed
      assert.ok(out.includes('Start it again with: npx scrutifai start'), out);
      assert.doesNotMatch(out, /npx scrutifai up\b/);
      // the settings file it wrote says the same
      assert.ok(readFileSync(join(localDir(ctx), '.env'), 'utf8').includes('# The settings of ScrutifAI on this PC. Made by: npx scrutifai start'));
      // and the install it made is the same one: `down` by either name of the start finds it
      forget(ctx);
      assert.equal(await main(['down'], ctx), 0, text(ctx));
      assert.ok(text(ctx).includes('ScrutifAI is stopped.'));
    } finally { ctx.cleanup(); await app.close(); }
  }
});

test('up --wait-on-error: a start that fails waits for Enter, so the window of the icon does not vanish with the reason in it', async () => {
  const ctx = tempCtx(); // no Docker on this PC
  let waits = 0;
  const waitForEnter = async () => { waits += 1; };
  try {
    assert.equal(await main(['up', '--wait-on-error'], ctx, { waitForEnter }), 1);
    assert.equal(waits, 1);
    assert.match(text(ctx), /Docker is not installed/);
    assert.equal(ctx.lines[ctx.lines.length - 1], 'Press Enter to close this window.');
    // an option that is wrong is a failed start too
    forget(ctx);
    assert.equal(await main(['up', '--wait-on-error', '--port', 'eighty'], ctx, { waitForEnter }), 1);
    assert.equal(waits, 2);
    assert.match(text(ctx), /--port is a number from 1 to 65535/);
    assert.equal(ctx.lines[ctx.lines.length - 1], 'Press Enter to close this window.');
    // without the option nothing waits
    forget(ctx);
    assert.equal(await main(['up'], ctx, { waitForEnter }), 1);
    assert.equal(waits, 2);
    assert.ok(!/Press Enter/.test(text(ctx)));
  } finally { ctx.cleanup(); }
});

/** A stand-in for the keyboard of a terminal window. */
const keyboard = () => Object.assign(new PassThrough(), { isTTY: true });

test('the wait for Enter ends at Enter, at Ctrl+C, and when the window has no keyboard', async () => {
  // Enter
  const typed = keyboard();
  let done = false;
  const wait = enterPressed(undefined, typed).then(() => { done = true; });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(done, false);
  typed.write('\n');
  await wait;
  // Ctrl+C while it waits
  const stop = new AbortController();
  const stopped = enterPressed(stop.signal, keyboard());
  stop.abort();
  await stopped;
  // Ctrl+C before it waits
  await enterPressed(stop.signal, keyboard());
  // nothing to read from
  const none = keyboard();
  none.end();
  await enterPressed(undefined, none);
});

test('X5: with an input that is not a terminal the wait for Enter returns at once, also when that input stays open and silent', async () => {
  // N5: started by a program that keeps the input open as a pipe and never writes
  const pipe = new PassThrough();
  const t0 = Date.now();
  await enterPressed(undefined, pipe);
  assert.ok(Date.now() - t0 < 1000);
  assert.equal(pipe.listenerCount('data') + pipe.listenerCount('readable'), 0, 'nothing is left reading it');
});

test('up --wait-on-error: a start that went well, and a second start that only opens the app, wait for nothing', async () => {
  const app = await appServer({ signIn: 'ok' });
  const ctx = tempCtx({ onPath: ['docker'], run: fakeDocker() });
  let waits = 0;
  const waitForEnter = async () => { waits += 1; };
  try {
    const args = ['up', '--wait-on-error', '--no-shortcut', '--port', String(app.port), '--certs', certsFolder(ctx)];
    assert.equal(await main(args, ctx, { signal: ctrlCWhenRunning(ctx), waitForEnter }), 0);
    ctx.openUrl = (u: string) => { ctx.opened.push(u); };
    writeFileSync(join(localDir(ctx), 'up.pid'), String(process.ppid));
    forget(ctx);
    assert.equal(await main(['up', '--wait-on-error'], ctx, { waitForEnter }), 0);
    assert.equal(ctx.lines[0], 'ScrutifAI is already running on this PC. Opening it in your browser.');
    assert.equal(waits, 0);
    assert.ok(!/Press Enter/.test(text(ctx)));
  } finally { ctx.cleanup(); await app.close(); }
});

// -- the desktop app: --host-app (the app shows the link itself and stops `up` through its standard input) ----------

/** Ends `up` as the app does once it has the link: the signal aborts when the line with the link is written. */
function stopAtEvent(ctx: TestCtx): AbortSignal {
  const ac = new AbortController();
  const out = ctx.out;
  ctx.out = (l: string) => { out(l); if (l.startsWith('{"event":')) ac.abort(); };
  return ac.signal;
}
const eventLines = (ctx: TestCtx) => ctx.lines.filter((l) => l.startsWith('{"event":'));

test('up --host-app: the link is written once, as one line of JSON, and nothing is opened', async () => {
  const app = await appServer();
  const ctx = tempCtx({ onPath: ['docker'], run: fakeDocker(), appWindow: true });
  try {
    assert.equal(await up(ctx, { port: app.port, certs: certsFolder(ctx), totalMem: 64 * GB, signal: stopAtEvent(ctx), sleep: noSleep, hostApp: true }), 0);
    const events = eventLines(ctx);
    assert.equal(events.length, 1);
    const event = JSON.parse(events[0]!) as { event: string; url: string };
    assert.deepEqual(Object.keys(event), ['event', 'url']);
    assert.equal(event.event, 'open');
    assert.equal(events[0], `{"event":"open","url":"${event.url}"}`);
    assert.ok(event.url.startsWith(`http://127.0.0.1:${app.port}/auth/local?code=`));
    assertCode(codeOf(event.url), envOf(ctx).SCRUTIFAI_LOCAL_TOKEN!);
    // no window, no browser tab
    assert.deepEqual(ctx.opened, []);
    assert.deepEqual(ctx.windows, []);
    // the link, and any part of a sign-in link, is in that one line only
    const rest = ctx.lines.filter((l) => !l.startsWith('{"event":')).join('\n');
    assert.ok(!rest.includes(codeOf(event.url)) && !/auth\/local|code=/.test(rest), rest);
    assert.ok(!rest.includes(envOf(ctx).SCRUTIFAI_LOCAL_TOKEN!));
    // nothing that is only true in a terminal window
    assert.ok(!/Ctrl\+C|Keep this window open|npx scrutifai open|your browser|its own window/.test(rest), rest);
    assert.match(rest, /ScrutifAI is running on this PC\./);
    assert.match(rest, /This PC can run 4 computers at once\./);
    // it stops as after Ctrl+C
    assert.match(rest, /ScrutifAI is stopped\./);
    assert.ok(dockerCalls(ctx).some((c) => c.endsWith(' down')));
  } finally { ctx.cleanup(); await app.close(); }
});

test('up --host-app while ScrutifAI already runs from a terminal: says so, and the one JSON line says the app did not start it', async () => {
  const app = await appServer({ signIn: 'ok' });
  const ctx = await installed(app);
  try {
    ctx.openUrl = (u: string) => { ctx.opened.push(u); };
    writeFileSync(join(localDir(ctx), 'up.pid'), String(process.ppid)); // another process that is alive
    assert.equal(await up(ctx, { sleep: noSleep, hostApp: true }), 0);
    assert.equal(ctx.lines[0], 'ScrutifAI is already running on this PC.');
    // the app's form of the advice for a lock file that is left over, with nothing to type and no window to close
    assert.equal(ctx.lines[1], `If ScrutifAI says that this PC does not answer, choose Quit ScrutifAI on its icon by the clock, delete the file ${upLock(ctx)} and start ScrutifAI again.`);
    assert.equal(ctx.lines.length, 3);
    const event = JSON.parse(ctx.lines[2]!) as { event: string; url: string; attached?: boolean };
    assert.equal(event.event, 'open');
    assert.equal(event.attached, true);
    assert.ok(event.url.startsWith(`${app.url}/auth/local?code=`));
    assert.ok(ctx.lines[2]!.startsWith('{"event":"open","url":"'));
    assert.deepEqual(ctx.opened, []);
    assert.deepEqual(ctx.windows, []);
    assert.ok(!dockerCalls(ctx).some((c) => / (up -d|down)$/.test(c)));
  } finally { ctx.cleanup(); await app.close(); }
});

test('open --host-app: only the JSON line with a fresh link, nothing is opened', async () => {
  const app = await appServer({ signIn: 'ok' });
  const made = await installed(app);
  const ctx = tempCtx({ onPath: ['docker'], run: fakeDocker(), appWindow: true });
  const never = tempCtx();
  try {
    cpSync(join(made.home, '.scrutifai'), join(ctx.home, '.scrutifai'), { recursive: true });
    assert.equal(await main(['open', '--host-app'], ctx), 0);
    assert.equal(await main(['open', '--host-app'], ctx), 0);
    assert.equal(ctx.lines.length, 2);
    const links = ctx.lines.map((l) => {
      assert.ok(l.startsWith('{"event":"open","url":"'), l.slice(0, 24));
      return (JSON.parse(l) as { url: string }).url;
    });
    for (const link of links) assertCode(codeOf(link), envOf(ctx).SCRUTIFAI_LOCAL_TOKEN!);
    assert.notEqual(links[0], links[1]);
    assert.deepEqual(ctx.opened, []);
    assert.deepEqual(ctx.windows, []);
    // not set up, or not running: the same words as without the option, and no JSON line
    assert.equal(await main(['open', '--host-app'], never), 1);
    assert.match(text(never), /not set up on this PC/);
    assert.deepEqual(eventLines(never), []);
  } finally { ctx.cleanup(); made.cleanup(); never.cleanup(); await app.close(); }
});

test('the scrutifai command: up --host-app makes no icon, and stops when its input closes or says stop', async () => {
  const app = await appServer();
  const ps = withPowerShell();
  const ctx = tempCtx({ onPath: ['docker'], run: ps.run });
  try {
    // the app closes the pipe once it has the link
    const input = new PassThrough();
    const ac = new AbortController();
    const out = ctx.out;
    ctx.out = (l: string) => { out(l); if (l.startsWith('{"event":')) input.end(); };
    let stops = 0;
    const args = ['up', '--host-app', '--port', String(app.port), '--certs', certsFolder(ctx)];
    assert.equal(await main(args, ctx, { signal: ac.signal, stop: () => { stops += 1; ac.abort(); }, input, entry: ENTRY }), 0);
    assert.equal(stops, 1);
    assert.equal(eventLines(ctx).length, 1);
    assert.match(text(ctx), /ScrutifAI is stopped\./);
    assert.equal(ps.calls.length, 0, 'the installer makes the app\'s own icon');
    assert.ok(!existsSync(join(localDir(ctx), 'icon-made')));
    assert.ok(!/icon/i.test(text(ctx)));
    assert.deepEqual(ctx.opened, []);
    // without the option the input is not read: a closed input stops nothing
    const closed = new PassThrough();
    closed.end();
    let stray = 0;
    assert.equal(await main(['up', '--no-shortcut', '--port', String(app.port)], ctx, { signal: ctrlCWhenRunning(ctx), stop: () => { stray += 1; }, input: closed }), 0);
    assert.equal(stray, 0);
  } finally { ctx.cleanup(); await app.close(); }
});

test('the stop on standard input: the line "stop" or the end of the input, once, and no other line', async () => {
  const tick = () => new Promise((r) => setTimeout(r, 20));
  // other lines do nothing, "stop" stops, and the end after it does not stop a second time
  const said = new PassThrough();
  let stops = 0;
  stopOnInput(said, () => { stops += 1; });
  said.write('hello\nstop it\n');
  await tick();
  assert.equal(stops, 0);
  said.write('stop\r\n');
  await tick();
  assert.equal(stops, 1);
  said.end();
  await tick();
  assert.equal(stops, 1);
  // the pipe closes (the app quit or crashed)
  const closed = new PassThrough();
  let ended = 0;
  stopOnInput(closed, () => { ended += 1; });
  await tick();
  assert.equal(ended, 0);
  closed.end();
  await tick();
  assert.equal(ended, 1);
  // a broken pipe counts as closed
  const broken = new PassThrough();
  let broke = 0;
  stopOnInput(broken, () => { broke += 1; });
  broken.destroy(new Error('EPIPE'));
  await tick();
  assert.equal(broke, 1);
});

test('the scrutifai command: only up --host-app ignores a failed write to its output (the app is gone), no other command does', async () => {
  const app = await appServer();
  const ctx = tempCtx({ onPath: ['docker'], run: fakeDocker() });
  try {
    const mine = [new PassThrough(), new PassThrough()];
    const input = new PassThrough();
    const ac = new AbortController();
    const out = ctx.out;
    ctx.out = (l: string) => { out(l); if (l.startsWith('{"event":')) input.end(); };
    const args = ['up', '--host-app', '--port', String(app.port), '--certs', certsFolder(ctx)];
    assert.equal(await main(args, ctx, { signal: ac.signal, stop: () => ac.abort(), input, output: mine }), 0);
    for (const s of mine) {
      assert.equal(s.listenerCount('error'), 1);
      s.emit('error', new Error('EPIPE')); // nothing is thrown
    }
    // every other command, and `up` without the option, leave the output as it is: a failed write ends them as before
    ctx.out = out;
    const others = [new PassThrough(), new PassThrough()];
    await main(['open', '--host-app'], ctx, { output: others });
    await main(['status', '--host-app'], ctx, { output: others });
    assert.equal(await main(['team', '--host-app'], ctx, { output: others }), 1); // no task given
    assert.equal(await main(['up', '--no-shortcut', '--port', String(app.port)], ctx, { signal: ctrlCWhenRunning(ctx), output: others }), 0);
    for (const s of others) assert.equal(s.listenerCount('error'), 0);
    // the entry no longer looks for the word anywhere on the command line
    const entry = readFileSync(fileURLToPath(new URL('../src/index.ts', import.meta.url)), 'utf8');
    assert.ok(!/argv\.includes\('--host-app'\)/.test(entry));
  } finally { ctx.cleanup(); await app.close(); }
});

// -- the desktop app's shared value: only a line that carries it is an event for the app ----------------------------

const APP_KEY = 'Zx9-shared_value-0123456789abcdefABCDEF';

test('up --host-app with the app\'s shared value: the JSON line carries it, and no other line does', async () => {
  const app = await appServer();
  const ctx = tempCtx({ onPath: ['docker'], run: fakeDocker(), appWindow: true, env: { SCRUTIFAI_HOST_APP_KEY: APP_KEY } });
  try {
    assert.equal(await up(ctx, { port: app.port, certs: certsFolder(ctx), totalMem: 64 * GB, signal: stopAtEvent(ctx), sleep: noSleep, hostApp: true }), 0);
    const events = eventLines(ctx);
    assert.equal(events.length, 1);
    const event = JSON.parse(events[0]!) as { event: string; url: string; key: string };
    assert.equal(events[0], `{"event":"open","url":"${event.url}","key":"${APP_KEY}"}`);
    const rest = ctx.lines.filter((l) => !l.startsWith('{"event":')).join('\n');
    assert.ok(!rest.includes(APP_KEY));
    assert.ok(!readFileSync(join(localDir(ctx), '.env'), 'utf8').includes(APP_KEY));
  } finally { ctx.cleanup(); await app.close(); }
});

test('the shared value when ScrutifAI already runs, and for open --host-app: in the JSON line. A value of another shape is left out', async () => {
  const app = await appServer({ signIn: 'ok' });
  const ctx = await installed(app);
  try {
    writeFileSync(join(localDir(ctx), 'up.pid'), String(process.ppid)); // another process that is alive
    ctx.env.SCRUTIFAI_HOST_APP_KEY = APP_KEY;
    assert.equal(await up(ctx, { sleep: noSleep, hostApp: true }), 0);
    const attached = JSON.parse(eventLines(ctx)[0]!) as { url: string; attached: boolean; key: string };
    assert.equal(eventLines(ctx)[0], `{"event":"open","url":"${attached.url}","attached":true,"key":"${APP_KEY}"}`);
    forget(ctx);
    assert.equal(await main(['open', '--host-app'], ctx), 0);
    const fresh = JSON.parse(ctx.lines[0]!) as { url: string };
    assert.deepEqual(ctx.lines, [`{"event":"open","url":"${fresh.url}","key":"${APP_KEY}"}`]);
    // too short, too long, or with a sign that could end the line or the JSON text: no key at all
    for (const bad of ['short', 'x'.repeat(200), `${APP_KEY}"`, `${APP_KEY}\n{"event":"open"}`, `${APP_KEY} `, '']) {
      forget(ctx);
      ctx.env.SCRUTIFAI_HOST_APP_KEY = bad;
      assert.equal(await main(['open', '--host-app'], ctx), 0);
      assert.deepEqual(Object.keys(JSON.parse(ctx.lines[0]!) as object), ['event', 'url'], JSON.stringify(bad));
      assert.equal(ctx.lines.length, 1);
    }
  } finally { ctx.cleanup(); await app.close(); }
});

test('the shared value is for this command only: no program it starts gets it', () => {
  const env = childEnv({ PATH: 'C:\\x', SCRUTIFAI_LOCAL_TOKEN: 't', SCRUTIFAI_HOST_APP_KEY: APP_KEY, SCRUTIFAI_API: 'http://127.0.0.1:1' });
  assert.deepEqual(env, { PATH: 'C:\\x', SCRUTIFAI_API: 'http://127.0.0.1:1' });
  // the browser window and taskkill get that cleaned environment too (RA-6)
  const src = (file: string) => readFileSync(fileURLToPath(new URL(`../src/${file}`, import.meta.url)), 'utf8');
  assert.match(src('env.ts'), /function startDetached\([^)]*\): void \{\r?\n\s*const child = spawn\(file, args, \{[^}]*env: childEnv\(process\.env\) \}\);/);
  assert.match(src('launcher.ts'), /spawnSync\(system32\('taskkill\.exe'\), \[[^\]]*\], \{[^}]*env: childEnv\(process\.env\) \}\);/);
});

// -- the desktop app: the programs at its first start, and words for someone who is not at a terminal ---------------

/** What sends someone to a terminal: a ScrutifAI or Docker command, an option, or "run this again". */
const TERMINAL_WORDS = /npx scrutifai|run this again|docker logs|docker volume|--port|--certs|--force|Ctrl\+C/;
/** The lines for a person: every line but the one with the link. */
const words = (ctx: TestCtx) => ctx.lines.filter((l) => !l.startsWith('{"event":')).join('\n');
const noAsk = (ctx: TestCtx) => { ctx.ask = async () => { throw new Error('the desktop app has nobody at a terminal to ask'); }; };

test('up --host-app, first time: the basic programs with one line that says so, and nobody is asked', async () => {
  const app = await appServer();
  const ctx = tempCtx({ onPath: ['docker'], run: fakeDocker() });
  noAsk(ctx);
  try {
    assert.equal(await up(ctx, { port: app.port, certs: certsFolder(ctx), signal: stopAtEvent(ctx), sleep: noSleep, hostApp: true }), 0);
    const out = words(ctx);
    assert.ok(out.includes('Your computers get the basic programs for now. To add more, open Programs in ScrutifAI.'));
    assert.ok(out.includes('Setting up your computers. This is done once and takes a few minutes.'));
    assert.ok(out.includes('Your computers have the basic programs.'));
    assert.ok(!/recommended/i.test(out), out);
    assert.ok(out.indexOf('Your computers have the basic programs.') < out.indexOf('Starting ScrutifAI on this PC...'));
    assert.equal(builds(ctx).length, 1);
    assert.doesNotMatch(readFileSync(join(buildDirOf(localDir(ctx)), 'Dockerfile'), 'utf8'), /\/packs\/(alpha|beta|zeta|addon|deep)\//);
    assert.equal(readApps(localDir(ctx)).choice, 'basic');
    assert.equal(eventLines(ctx).length, 1);
    assert.doesNotMatch(out, TERMINAL_WORDS);
    // the next start builds nothing and says nothing about programs
    forget(ctx);
    assert.equal(await up(ctx, { port: app.port, signal: stopAtEvent(ctx), sleep: noSleep, hostApp: true }), 0);
    assert.equal(builds(ctx).length, 0);
    assert.ok(!/programs/.test(words(ctx)), words(ctx));
  } finally { ctx.cleanup(); await app.close(); }
});

test('up --host-app: a choice that was saved wins, and so does --apps', async () => {
  const app = await appServer();
  const ctx = tempCtx({ onPath: ['docker'], run: fakeDocker(), env: { SCRUTIFAI_NO_BROWSER: '1' } });
  try {
    // chosen before, in a terminal with nobody to ask: Recommended
    assert.equal(await up(ctx, { port: app.port, certs: certsFolder(ctx), signal: ctrlCWhenRunning(ctx), sleep: noSleep }), 0);
    assert.equal(readApps(localDir(ctx)).choice, 'recommended');
    forget(ctx);
    noAsk(ctx);
    assert.equal(await up(ctx, { port: app.port, signal: stopAtEvent(ctx), sleep: noSleep, hostApp: true }), 0);
    assert.equal(readApps(localDir(ctx)).choice, 'recommended');
    assert.equal(builds(ctx).length, 0);
    assert.ok(!/basic programs/.test(words(ctx)), words(ctx));
    // --apps with --host-app: that choice, no line about Basic
    forget(ctx);
    const input = new PassThrough();
    const ac = new AbortController();
    const out = ctx.out;
    ctx.out = (l: string) => { out(l); if (l.startsWith('{"event":')) input.end(); };
    assert.equal(await main(['up', '--host-app', '--apps', 'zeta', '--port', String(app.port)], ctx, { signal: ac.signal, stop: () => ac.abort(), input }), 0);
    assert.deepEqual(readApps(localDir(ctx)).choice, ['zeta']);
    assert.equal(builds(ctx).length, 1);
    assert.ok(!/basic programs/.test(words(ctx)), words(ctx));
  } finally { ctx.cleanup(); await app.close(); }
});

test('up --host-app, Docker missing or not running: the app\'s button, not a command', async () => {
  const none = tempCtx();
  const off = tempCtx({ onPath: ['docker'], run: fakeDocker({ running: false }) });
  try {
    // Windows: the app has a button that installs Docker Desktop, and Docker Desktop is started for the person
    assert.equal(await up(none, { hostApp: true }), 1);
    assert.ok(text(none).includes('Docker is not installed on this PC.'));
    assert.equal(none.lines[none.lines.length - 1], 'Press Install Docker Desktop. Or install it yourself, then press Check again.');
    assert.doesNotMatch(text(none), TERMINAL_WORDS);
    assert.equal(await up(off, { hostApp: true, sleep: async () => {}, dockerTries: 2 }), 1);
    assert.ok(text(off).includes('Docker is installed, but it is not running.'));
    assert.match(off.lines[off.lines.length - 1]!, /^Docker did not get ready\..* Then press Try again\.$/);
    assert.doesNotMatch(text(off), TERMINAL_WORDS);
  } finally { none.cleanup(); off.cleanup(); }
  // Linux and Mac: the lines as before
  for (const platform of ['linux', 'darwin'] as const) {
    const gone = tempCtx({ platform });
    const stopped = tempCtx({ platform, onPath: ['docker'], run: fakeDocker({ running: false }) });
    try {
      assert.equal(await up(gone, { hostApp: true }), 1);
      assert.equal(gone.lines[gone.lines.length - 1], 'Then press Try again.');
      assert.doesNotMatch(text(gone), TERMINAL_WORDS);
      assert.equal(await up(stopped, { hostApp: true }), 1);
      assert.equal(stopped.lines[stopped.lines.length - 1], `Then press Try again.   Help: ${DOCKER_URL}`);
      assert.doesNotMatch(text(stopped), platform === 'linux' ? /npx / : TERMINAL_WORDS);
    } finally { gone.cleanup(); stopped.cleanup(); }
  }
});

test('up --host-app, before anything starts: an old database, a certificate that cannot be made or is half there, programs that cannot be set up', async () => {
  const old = tempCtx({ onPath: ['docker'], run: fakeDocker({ volumes: ['scrutifai-local_db'] }) });
  const noCert = tempCtx({ onPath: ['docker'], run: dockerWithCerts({}, { result: fail('docker: no space left on device') }) });
  const half = tempCtx({ onPath: ['docker'], run: dockerWithCerts() });
  const docker = fakeDocker();
  const noBuild = tempCtx({ onPath: ['docker'], run: (f, a) => (a[0] === 'build' ? fail('ERROR: failed to solve: no space left on device') : docker(f, a)) });
  const noBase = tempCtx({ onPath: ['docker'], run: fakeDocker({ missing: ['scrutifai-desktop-base:dev'] }) });
  try {
    assert.equal(await up(old, { hostApp: true, sleep: noSleep }), 1);
    assert.ok(text(old).includes('If you have a copy of that file, put it back and press Try again.'));
    assert.ok(text(old).includes('Or start fresh. In Docker Desktop, open Volumes and delete these. This deletes the old database and its saved files for good:'));
    assert.ok(text(old).includes('  scrutifai-local_db, scrutifai-local_files'));
    assert.doesNotMatch(text(old), TERMINAL_WORDS);

    assert.equal(await up(noCert, { hostApp: true, sleep: noSleep }), 1);
    assert.ok(text(noCert).includes('no space left on device'));
    assert.equal(noCert.lines[noCert.lines.length - 1], 'Press Try again.');
    assert.doesNotMatch(text(noCert), TERMINAL_WORDS);

    const certs = join(localDir(half), 'certs');
    mkdirSync(certs, { recursive: true });
    writeFileSync(join(certs, 'mitmproxy-ca-cert.pem'), CERT_PEM);
    assert.equal(await up(half, { hostApp: true, sleep: noSleep }), 1);
    assert.equal(half.lines[half.lines.length - 1], 'Put the missing one back, or delete that folder and press Try again.');
    assert.doesNotMatch(text(half), TERMINAL_WORDS);

    assert.equal(await up(noBuild, { certs: certsFolder(noBuild), hostApp: true, sleep: noSleep }), 1);
    assert.ok(text(noBuild).includes('The programs for your computers could not be set up. Docker said:'));
    assert.equal(noBuild.lines[noBuild.lines.length - 1], 'Press Try again.');
    assert.doesNotMatch(text(noBuild).replace(certsFolder(noBuild), ''), TERMINAL_WORDS);

    // the starting set of programs is not on this PC: the two lines as they are, and the choice is kept
    assert.equal(await up(noBase, { certs: certsFolder(noBase), hostApp: true, sleep: noSleep }), 1);
    assert.deepEqual(noBase.lines.slice(-2), [
      'The starting set of programs for your computers (scrutifai-desktop-base:dev) is not on this PC yet.',
      'Downloading it is not available in this early version. Build it first: see "Build the images" in docs/install.md.',
    ]);
    assert.equal(readApps(localDir(noBase)).choice, 'basic');
  } finally { for (const c of [old, noCert, half, noBuild, noBase]) c.cleanup(); }
});

test('up --host-app, a start that fails: where to look and how to stop are said for Docker Desktop, and a taken port names the settings file', async () => {
  const sick = await appServer({ healthy: false });
  const well = await appServer();
  const slow = tempCtx({ onPath: ['docker'], run: fakeDocker() });
  const taken = tempCtx({ onPath: ['docker'], run: fakeDocker({ composeUp: fail('Error response from daemon: Ports are not available: exposing port TCP 127.0.0.1:8642 -> 0.0.0.0:0: listen tcp 127.0.0.1:8642: bind: Only one usage of each socket address is normally permitted.') }) });
  const refused = tempCtx({ onPath: ['docker'], run: fakeDocker({ composeUp: fail('dependency failed to start: container scrutifai-local-server-1 is unhealthy') }) });
  const ps = ['{"Service":"server","State":"running","Health":"healthy"}', '{"Service":"egress","State":"exited","Health":""}'].join('\n');
  const part = tempCtx({ onPath: ['docker'], run: fakeDocker({ ps }) });
  const look = (name: string) => `To see what went wrong, open Docker Desktop, go to Containers and click ${name}.`;
  const stop = 'The parts that did start keep running. To stop them, open Docker Desktop, go to Containers and press Stop on scrutifai-local.';
  try {
    assert.equal(await up(slow, { port: sick.port, certs: certsFolder(slow), sleep: noSleep, healthTries: 3, hostApp: true }), 1);
    assert.deepEqual(slow.lines.slice(-3), ['ScrutifAI did not start in time.', look('scrutifai-local-server-1'), stop]);

    assert.equal(await up(taken, { certs: certsFolder(taken), sleep: noSleep, hostApp: true }), 1);
    assert.deepEqual(taken.lines.slice(-2), ['Port 8642 is already in use on this PC.',
      `Close the program that uses it, or change SCRUTIFAI_PORT in this file, then press Try again: ${join(localDir(taken), '.env')}`]);

    assert.equal(await up(refused, { certs: certsFolder(refused), sleep: noSleep, hostApp: true }), 1);
    assert.ok(text(refused).includes('Docker could not start ScrutifAI. Docker said:'));
    assert.deepEqual(refused.lines.slice(-2), [look('scrutifai-local-server-1'), stop]);

    assert.equal(await up(part, { port: well.port, certs: certsFolder(part), sleep: noSleep, hostApp: true }), 1);
    assert.deepEqual(part.lines.slice(-3), ['This part of ScrutifAI did not start: the internet proxy.', look('scrutifai-local-egress'), stop]);

    for (const c of [slow, taken, refused, part]) assert.doesNotMatch(words(c).replace(certsFolder(c), ''), TERMINAL_WORDS);
  } finally { for (const c of [slow, taken, refused, part]) c.cleanup(); await sick.close(); await well.close(); }
});

test('up --host-app, the stop: no line says to start it again with a command, and a stop Docker refuses names Docker Desktop', async () => {
  const app = await appServer();
  const fine = tempCtx({ onPath: ['docker'], run: fakeDocker() });
  const stuck = tempCtx({ onPath: ['docker'], run: fakeDocker({ composeDown: fail('Error response from daemon: cannot stop container') }) });
  try {
    assert.equal(await up(fine, { port: app.port, certs: certsFolder(fine), signal: stopAtEvent(fine), sleep: noSleep, hostApp: true }), 0);
    assert.deepEqual(fine.lines.slice(-2), ['ScrutifAI is stopped.', 'Your saved files and settings are kept.']);
    assert.doesNotMatch(words(fine).replace(certsFolder(fine), ''), TERMINAL_WORDS);

    assert.equal(await up(stuck, { port: app.port, certs: certsFolder(stuck), signal: stopAtEvent(stuck), sleep: noSleep, hostApp: true }), 1);
    assert.ok(words(stuck).includes('Docker could not stop ScrutifAI. Docker said:'));
    assert.equal(stuck.lines[stuck.lines.length - 1], 'To stop it yourself, open Docker Desktop, go to Containers and press Stop on scrutifai-local.');
    assert.doesNotMatch(words(stuck).replace(certsFolder(stuck), ''), TERMINAL_WORDS);
  } finally { fine.cleanup(); stuck.cleanup(); await app.close(); }
});

test('up --host-app while another window holds this install and ScrutifAI does not answer: the app\'s button, not "run this again"', async () => {
  const app = await appServer();
  const ctx = await installed(app);
  try {
    writeFileSync(join(localDir(ctx), 'up.pid'), String(process.ppid)); // another process that is alive
    await app.close();
    assert.equal(await up(ctx, { sleep: noSleep, hostApp: true }), 1);
    // the other one may be a start of this app that was ended by force and is still stopping: it has no window
    assert.deepEqual(ctx.lines, [
      'ScrutifAI is already starting or stopping on this PC. Wait a minute, then press Try again.',
      `If it stays like this, delete this file and press Try again: ${upLock(ctx)}`,
    ]);
    // the app asks for a fresh link when its page stopped answering: no line of that names a command either
    forget(ctx);
    assert.equal(await main(['open', '--host-app'], ctx), 1);
    assert.deepEqual(ctx.lines, ['ScrutifAI is not running on this PC.']);
    const never = tempCtx();
    try {
      assert.equal(await main(['open', '--host-app'], never), 1);
      assert.deepEqual(never.lines, ['ScrutifAI is not set up on this PC.']);
      // in a terminal the same two lines still name the command
      assert.equal(await main(['open'], never), 1);
      assert.equal(await main(['open'], ctx), 1);
      assert.match(never.lines[1]!, /Start it with: npx scrutifai start$/);
      assert.match(ctx.lines[1]!, /Start it with: npx scrutifai start$/);
    } finally { never.cleanup(); }
  } finally { ctx.cleanup(); }
});

test('up with a new port or slot count while computers run: refuses, because the change would end them', async () => {
  const app = await appServer();
  const w: World = {};
  const ctx = await installed(app, w);
  try {
    w.runs = [...RUNS];
    const before = envOf(ctx);
    assert.equal(await up(ctx, { slots: 9, signal: aborted(), sleep: noSleep }), 1);
    assert.match(text(ctx), /2 computers are running/);
    assert.match(text(ctx), /Stop them in the app first/);
    assert.deepEqual(envOf(ctx), before);
    assert.ok(!dockerCalls(ctx).some((c) => c.endsWith(' up -d')));
    forget(ctx);
    assert.equal(await up(ctx, { port: app.port + 1, signal: aborted(), sleep: noSleep }), 1);
    assert.deepEqual(envOf(ctx), before);
  } finally { ctx.cleanup(); await app.close(); }
});

// -- stopping: the computers' files ---------------------------------------------------------------------

test('down with computers running: signs in with a fresh code, stops each live team the app\'s way, waits until their files are saved', async () => {
  const w: World = {};
  let polls = 0;
  const app = await appServer({ signIn: 'ok', teams: [{ id: 't1', live: true }, { id: 't2', live: false }, { id: 't3', live: true }],
    onStop: () => { polls = 0; } });
  const ctx = await installed(app, w);
  try {
    w.runs = [...RUNS];
    w.nets = [...NETS];
    // the host agent removes a computer only once its files are saved: here three looks after the last stop call
    w.onList = () => { polls += 1; if (app.seen.stops.length === 2 && polls > 3) w.runs = ['ccc other-run-9']; };
    let sleeps = 0;
    assert.equal(await down(ctx, { sleep: async () => { sleeps += 1; }, ask: async () => { throw new Error('nothing to ask'); } }), 0);
    assert.equal(app.seen.codes.length, 1);
    assertCode(app.seen.codes[0]!, envOf(ctx).SCRUTIFAI_LOCAL_TOKEN!);
    assert.deepEqual(app.seen.stops.map((s) => s.team), ['t1', 't3']);
    for (const s of app.seen.stops) {
      assert.equal(s.cookie, 'scrutifai_session=sess1');
      assert.equal(s.origin, app.url); // a state-changing request from the app's own address (spec S5)
    }
    assert.ok(sleeps >= 2);
    const calls = dockerCalls(ctx);
    assert.ok(!calls.some((c) => c.startsWith('rm ')), 'no computer is removed by force');
    assert.ok(calls.some((c) => c.startsWith('compose -p scrutifai-local ') && c.endsWith(' down')));
    assert.ok(calls.includes('network rm n1'));
    assert.ok(!calls.some((c) => /ccc|n9/.test(c)));
    assert.ok(!calls.some((c) => /\s-v\b|--volumes/.test(c)), 'the saved files and the database are kept');
    const out = text(ctx);
    assert.match(out, /Saving the files of 2 computers\.\.\./);
    assert.match(out, /ScrutifAI is stopped\. The files of 2 computers were saved\./);
    assert.match(out, /Your saved files and settings are kept/);
  } finally { ctx.cleanup(); await app.close(); }
});

test('each sign-in uses a fresh code: the link of up and the stop after it are two codes', async () => {
  const w: World = {};
  const app = await appServer({ signIn: 'ok', teams: [{ id: 't1', live: true }], onStop: () => { w.runs = []; } });
  const ctx = tempCtx({ onPath: ['docker'], run: fakeDocker(w) });
  try {
    const ac = new AbortController();
    ctx.openUrl = (u: string) => { ctx.opened.push(u); w.runs = ['aaa scrutifai-local-run-1']; ac.abort(); };
    assert.equal(await up(ctx, { port: app.port, certs: certsFolder(ctx), signal: ac.signal, sleep: noSleep }), 0);
    assert.equal(app.seen.codes.length, 1, 'the stop signed in');
    assert.notEqual(app.seen.codes[0], codeOf(ctx.opened[0]!));
    assert.deepEqual(app.seen.stops.map((s) => s.team), ['t1']);
  } finally { ctx.cleanup(); await app.close(); }
});

test('down when the app cannot save (it takes no sign-in) and there is no terminal to ask: stops nothing, names --force', async () => {
  const w: World = {};
  const app = await appServer({ signIn: 'missing' });
  const ctx = await installed(app, w);
  try {
    w.runs = [...RUNS];
    assert.equal(await down(ctx, { sleep: noSleep, ask: async () => null }), 1);
    const calls = dockerCalls(ctx);
    assert.ok(!calls.some((c) => c.startsWith('rm ') || c.endsWith(' down')), calls.join('\n'));
    const out = text(ctx);
    assert.match(out, /refused the sign-in/);
    assert.match(out, /2 computers are still running\. Files they have not saved will be lost\./);
    assert.match(out, /Nothing was stopped\./);
    assert.match(out, /npx scrutifai down --force/);
    assert.ok(!/is stopped/.test(out));
  } finally { ctx.cleanup(); await app.close(); }
});

test('down when the app cannot save: asks, and "no" stops nothing', async () => {
  const w: World = {};
  const app = await appServer({ signIn: 'refused' });
  const ctx = await installed(app, w);
  try {
    w.runs = [...RUNS];
    const asked: string[] = [];
    assert.equal(await down(ctx, { sleep: noSleep, ask: async (q) => { asked.push(q); return false; } }), 1);
    assert.equal(asked.length, 1);
    assert.match(asked[0]!, /yes/);
    assert.ok(!dockerCalls(ctx).some((c) => c.startsWith('rm ') || c.endsWith(' down')));
    assert.match(text(ctx), /Nothing was stopped\./);
  } finally { ctx.cleanup(); await app.close(); }
});

test('down when the app cannot save: after "yes" it stops, and says plainly that those files are lost', async () => {
  const w: World = {};
  const app = await appServer({ signIn: 'missing' });
  const ctx = await installed(app, w);
  try {
    w.runs = [...RUNS];
    assert.equal(await down(ctx, { sleep: noSleep, ask: async () => true }), 0);
    const calls = dockerCalls(ctx);
    assert.ok(calls.includes('rm -f aaa bbb'));
    assert.ok(calls.some((c) => c.endsWith(' down')));
    const out = text(ctx);
    assert.match(out, /ScrutifAI is stopped\. 2 computers were ended before their files could be saved\. Those files are lost\./);
    assert.match(out, /Files saved before this are kept/);
    assert.ok(!/Your saved files and settings are kept|Your files are kept/.test(out));
  } finally { ctx.cleanup(); await app.close(); }
});

test('down --force never asks', async () => {
  const w: World = {};
  const app = await appServer({ signIn: 'missing' });
  const ctx = await installed(app, w);
  try {
    w.runs = ['aaa scrutifai-local-run-1'];
    assert.equal(await down(ctx, { force: true, sleep: noSleep, ask: async () => { throw new Error('asked'); } }), 0);
    assert.ok(dockerCalls(ctx).includes('rm -f aaa'));
    assert.match(text(ctx), /1 computer was ended before its files could be saved\. Those files are lost\./);
  } finally { ctx.cleanup(); await app.close(); }
});

test('down when the app does not answer at all says so', async () => {
  const w: World = {};
  const app = await appServer();
  const ctx = await installed(app, w);
  await app.close();
  try {
    w.runs = [...RUNS];
    assert.equal(await down(ctx, { force: true, sleep: noSleep }), 0);
    assert.match(text(ctx), /did not answer/);
    assert.match(text(ctx), /Those files are lost/);
  } finally { ctx.cleanup(); }
});

test('down when saving takes too long: says so, and asks before it ends the computers that are left', async () => {
  const w: World = {};
  const app = await appServer({ signIn: 'ok', teams: [{ id: 't1', live: true }], onStop: () => { w.runs = ['bbb scrutifai-local-run-2']; } });
  const ctx = await installed(app, w);
  try {
    w.runs = [...RUNS];
    const asked: string[] = [];
    assert.equal(await down(ctx, { sleep: noSleep, saveTries: 5, ask: async (q) => { asked.push(q); return true; } }), 0);
    assert.equal(asked.length, 1);
    assert.ok(dockerCalls(ctx).includes('rm -f bbb'));
    const out = text(ctx);
    assert.match(out, /took too long/);
    assert.match(out, /1 computer is still running/);
    assert.match(out, /The files of 1 computer were saved\. 1 computer was ended before its files could be saved\. Those files are lost\./);
  } finally { ctx.cleanup(); await app.close(); }
});

test('down when saving takes too long and the answer is no: says that ScrutifAI still runs and the computers are still saving', async () => {
  const w: World = {};
  const app = await appServer({ signIn: 'ok', teams: [{ id: 't1', live: true }], onStop: () => { w.runs = ['bbb scrutifai-local-run-2']; } });
  const ctx = await installed(app, w);
  try {
    w.runs = [...RUNS];
    assert.equal(await down(ctx, { sleep: noSleep, saveTries: 5, ask: async () => false }), 1);
    assert.ok(!dockerCalls(ctx).some((c) => c.startsWith('rm ') || c.endsWith(' down')));
    const out = text(ctx);
    assert.match(out, /ScrutifAI was not stopped\. The files of 1 computer were saved\. 1 computer is still saving its files\./);
    assert.ok(!/Nothing was stopped/.test(out), 'the app did stop the teams');
  } finally { ctx.cleanup(); await app.close(); }
});

test('a computer that starts during the wait is counted as ended, never as saved', async () => {
  const w: World = {};
  const app = await appServer({ signIn: 'ok', teams: [{ id: 't1', live: true }],
    onStop: () => { w.runs = ['bbb scrutifai-local-run-2', 'ddd scrutifai-local-run-4']; } });
  const ctx = await installed(app, w);
  try {
    w.runs = [...RUNS]; // aaa and bbb: aaa is saved, bbb is not, ddd is new
    assert.equal(await down(ctx, { force: true, sleep: noSleep, saveTries: 5 }), 0);
    assert.ok(dockerCalls(ctx).includes('rm -f bbb ddd'));
    assert.match(text(ctx), /The files of 1 computer were saved\. 2 computers were ended before their files could be saved\./);
  } finally { ctx.cleanup(); await app.close(); }
});

test('down when the app runs no team for the computers that are left: waits half a minute at most, not five', async () => {
  const w: World = {};
  const app = await appServer({ signIn: 'ok', teams: [{ id: 't1', live: false }] });
  const ctx = await installed(app, w);
  try {
    w.runs = [...RUNS];
    let sleeps = 0;
    assert.equal(await down(ctx, { force: true, sleep: async () => { sleeps += 1; } }), 0);
    assert.equal(app.seen.stops.length, 0);
    assert.ok(sleeps <= 15, `${sleeps} waits`);
    const out = text(ctx);
    assert.match(out, /does not list a team for them that is running or was stopped in the last 10 minutes/);
    assert.ok(!/took too long|Saving the files of/.test(out), 'it never says it is saving them');
    assert.match(out, /2 computers were ended before their files could be saved/);
  } finally { ctx.cleanup(); await app.close(); }
});

test('the time in a code is the server\'s, so a Docker clock 20 minutes behind this PC still takes it', async () => {
  const w: World = {};
  const clock = -20 * 60;
  const app = await appServer({ signIn: 'ok', clock, teams: [{ id: 't1', live: true }], onStop: () => { w.runs = []; } });
  const ctx = tempCtx({ onPath: ['docker'], run: fakeDocker(w) });
  try {
    const ac = new AbortController();
    ctx.openUrl = (u: string) => { ctx.opened.push(u); w.runs = ['aaa scrutifai-local-run-1']; ac.abort(); };
    assert.equal(await up(ctx, { port: app.port, certs: certsFolder(ctx), signal: ac.signal, sleep: noSleep }), 0);
    const token = envOf(ctx).SCRUTIFAI_LOCAL_TOKEN!;
    assertCode(codeOf(ctx.opened[0]!), token, clock); // the link of up
    assert.equal(app.seen.codes.length, 1, 'the server took the sign-in of the stop');
    assertCode(app.seen.codes[0]!, token, clock);
    assert.deepEqual(app.seen.stops.map((s) => s.team), ['t1']);
    assert.match(text(ctx), /The files of 1 computer were saved\./);
    ctx.openUrl = (u: string) => { ctx.opened.push(u); };
    assert.equal(await openApp(ctx), 0);
    assertCode(codeOf(ctx.opened[1]!), token, clock); // the link of open
  } finally { ctx.cleanup(); await app.close(); }
});

/** A time the way the API writes it: Python's isoformat, six digits of a second and +00:00. */
const pyIso = (ms: number) => new Date(ms).toISOString().replace('Z', '456+00:00');

test('Stop pressed in the app, then Ctrl+C: the team is no longer live, and its computers get the full wait while they save', async () => {
  const w: World = {};
  let looks = 0;
  const clock = -20 * 60; // the stop time is compared with the server's clock, not this PC's
  const app = await appServer({ signIn: 'ok', clock, teams: [] });
  const ctx = await installed(app, w);
  try {
    const teams = [{ id: 't1', live: false, stopped_at: pyIso(app.now() - 60_000) }, { id: 't0', live: false, stopped_at: pyIso(app.now() - 3 * 3600_000) }];
    const again = await appServer({ signIn: 'ok', clock, teams });
    const p = join(localDir(ctx), '.env');
    writeFileSync(p, readFileSync(p, 'utf8').replace(/^SCRUTIFAI_PORT=.*$/m, `SCRUTIFAI_PORT=${again.port}`));
    try {
      w.runs = [...RUNS];
      w.onList = () => { looks += 1; if (looks > 40) w.runs = []; }; // still saving after 30 seconds (15 looks), then done
      assert.equal(await up(ctx, { signal: ctrlCWhenRunning(ctx), sleep: noSleep }), 0);
      assert.equal(again.seen.stops.length, 0, 'nothing left to ask the app to stop');
      assert.ok(!dockerCalls(ctx).some((c) => c.startsWith('rm ')), 'no computer is ended while it saves');
      const out = text(ctx);
      assert.match(out, /Saving the files of 2 computers\.\.\./);
      assert.match(out, /ScrutifAI is stopped\. The files of 2 computers were saved\./);
      assert.ok(!/does not list a team/.test(out));
    } finally { await again.close(); }
  } finally { ctx.cleanup(); await app.close(); }
});

test('a team stopped in the app whose computers do not finish: down says they are still saving, and a no leaves them', async () => {
  const w: World = {};
  const app = await appServer({ signIn: 'ok', teams: [{ id: 't1', live: false, stopped_at: pyIso(Date.now() - 5 * 60_000) }] });
  const ctx = await installed(app, w);
  try {
    w.runs = [...RUNS];
    assert.equal(await down(ctx, { sleep: noSleep, saveTries: 20, ask: async () => false }), 1);
    const out = text(ctx);
    assert.match(out, /Saving took too long\./);
    assert.match(out, /ScrutifAI was not stopped\. 2 computers are still saving their files\./);
    assert.ok(!dockerCalls(ctx).some((c) => c.startsWith('rm ') || c.endsWith(' down')));
  } finally { ctx.cleanup(); await app.close(); }
});

test('a team stopped more than 10 minutes ago is not saving any more: the short wait, and the plain reason', async () => {
  const w: World = {};
  const app = await appServer({ signIn: 'ok', teams: [{ id: 't1', live: false, stopped_at: pyIso(Date.now() - 11 * 60_000) }] });
  const ctx = await installed(app, w);
  try {
    w.runs = [...RUNS];
    let sleeps = 0;
    assert.equal(await down(ctx, { force: true, sleep: async () => { sleeps += 1; } }), 0);
    assert.ok(sleeps <= 15, `${sleeps} waits`);
    assert.match(text(ctx), /does not list a team for them that is running or was stopped in the last 10 minutes/);
    assert.ok(!/Saving the files of/.test(text(ctx)));
  } finally { ctx.cleanup(); await app.close(); }
});

test('a server time far from this PC\'s clock is not used: the code is timed by this PC\'s clock', async () => {
  const w: World = {};
  const app = await appServer({ signIn: 'ok', clock: 10 * 365 * 86400 }); // whoever answers says it is 10 years on
  const ctx = await installed(app, w);
  try {
    const token = envOf(ctx).SCRUTIFAI_LOCAL_TOKEN!;
    ctx.openUrl = (u: string) => { ctx.opened.push(u); };
    assert.equal(await openApp(ctx), 0);
    assertCode(codeOf(ctx.opened[0]!), token); // 5 minutes from this PC's now, not 10 years on
    w.runs = [...RUNS];
    assert.equal(await down(ctx, { force: true, sleep: noSleep }), 0);
    assert.equal(app.seen.tried.length, 1);
    assertCode(app.seen.tried[0]!, token); // the sign-in of the stop
    assert.equal(await up(ctx, { signal: ctrlCWhenRunning(ctx), sleep: noSleep }), 0);
    assertCode(codeOf(ctx.opened[1]!), token); // the link of up
  } finally { ctx.cleanup(); await app.close(); }
});

test('a server time is used only when Docker shows this install\'s server running: another program on the port does not set the time', async () => {
  const w: World = { serverRunning: false };
  const app = await appServer({ signIn: 'ok', clock: 3600 }); // one hour on: inside the 24 hours
  const ctx = await installed(app, w);
  try {
    const token = envOf(ctx).SCRUTIFAI_LOCAL_TOKEN!;
    ctx.openUrl = (u: string) => { ctx.opened.push(u); };
    assert.equal(await openApp(ctx), 0);
    assertCode(codeOf(ctx.opened[0]!), token);
    // the same answer from this install's own server is taken
    w.serverRunning = true;
    assert.equal(await openApp(ctx), 0);
    assertCode(codeOf(ctx.opened[1]!), token, 3600);
    // 23 hours behind is still Docker's clock after a long sleep; without Docker on this PC the PC's clock is used
    const noDocker = tempCtx();
    mkdirSync(localDir(noDocker), { recursive: true });
    writeFileSync(join(localDir(noDocker), '.env'), readFileSync(join(localDir(ctx), '.env'), 'utf8'));
    noDocker.openUrl = (u: string) => { noDocker.opened.push(u); };
    assert.equal(await openApp(noDocker), 0);
    assertCode(codeOf(noDocker.opened[0]!), token);
    noDocker.cleanup();
  } finally { ctx.cleanup(); await app.close(); }
});

test('a server that does not say its time: the code uses this PC\'s clock', async () => {
  const app = await appServer({ signIn: 'ok', noDate: true });
  const ctx = await installed(app);
  try {
    ctx.openUrl = (u: string) => { ctx.opened.push(u); };
    assert.equal(await openApp(ctx), 0);
    assertCode(codeOf(ctx.opened[0]!), envOf(ctx).SCRUTIFAI_LOCAL_TOKEN!);
  } finally { ctx.cleanup(); await app.close(); }
});

test('down with no computer running: stops, and the files line is true', async () => {
  const app = await appServer({ signIn: 'ok' });
  const ctx = await installed(app);
  try {
    assert.equal(await down(ctx, { sleep: noSleep }), 0);
    assert.equal(app.seen.codes.length, 0, 'no sign-in when there is nothing to save');
    const out = text(ctx);
    assert.match(out, /^ScrutifAI is stopped\.$/m);
    assert.match(out, /Your saved files and settings are kept\. Start it again with: npx scrutifai start/);
  } finally { ctx.cleanup(); await app.close(); }
});

test('down ends the agents this PC runs for its own teams, and never the window of up', async () => {
  const app = await appServer({ signIn: 'ok' });
  const ctx = await installed(app);
  const started = [0, 1, 2].map(() => spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true }));
  const at = Date.now(); // what the launcher writes down next to each number
  const [upWindow, agent, cloudAgent] = started.map((c) => c.pid!);
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  try {
    writeFileSync(upLock(ctx), String(upWindow)); // `up` runs in another window
    const teams = join(ctx.home, '.scrutifai', 'teams');
    mkdirSync(join(teams, '11111111-1111-4111-8111-111111111111'), { recursive: true });
    mkdirSync(join(teams, '22222222-2222-4222-8222-222222222222'), { recursive: true });
    // a file from an older version names `up` as the launcher of the team it started
    writeFileSync(join(teams, '11111111-1111-4111-8111-111111111111', 'pids.json'), JSON.stringify([{ label: 'launcher', pid: upWindow, at }, { label: 'Lead', pid: agent, at }]));
    saveTeamPlace(ctx, '11111111-1111-4111-8111-111111111111', 'local');
    writeFileSync(join(teams, '22222222-2222-4222-8222-222222222222', 'pids.json'), JSON.stringify([{ label: 'Lead', pid: cloudAgent, at }]));
    saveTeamPlace(ctx, '22222222-2222-4222-8222-222222222222', 'cloud');
    assert.equal(await down(ctx, { sleep: noSleep }), 0);
    assert.ok(!alive(agent), 'the agent of a team on this PC still runs');
    assert.ok(alive(upWindow), 'down ended the window of up');
    assert.ok(alive(cloudAgent), 'down ended an agent of a team on ScrutifAI\'s servers');
    const out = text(ctx);
    assert.match(out, /^The agents of 1 team on this PC were stopped\.$/m);
    assert.match(out, /The window where "npx scrutifai start" runs can be closed now\./);
  } finally { for (const c of started) c.kill(); ctx.cleanup(); await app.close(); }
});

// Fix round 8, H-1: `down` and Ctrl+C end the agents of every local team without being asked about any of them, so
// they must be sure of each number. H-2: and sure that the team is this PC's.
/** Teams' files in a home, as launchers left them. Each program here only waits. */
function leftBehind(ctx: TestCtx) {
  const kids: ReturnType<typeof spawn>[] = [];
  const one = () => { const c = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true }); kids.push(c); return c.pid!; };
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const team = (id: string, place: 'local' | 'cloud' | null, list: unknown[]) => {
    const dir = join(ctx.home, '.scrutifai', 'teams', id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'pids.json'), JSON.stringify(list));
    if (place) saveTeamPlace(ctx, id, place);
  };
  return { one, alive, team, end: () => { for (const c of kids) c.kill(); } };
}
const HOUR = 3_600_000;
for (const how of ['down', 'Ctrl+C in up'] as const) {
  test(`${how}: only a program that is still the agent ScrutifAI started is ended`, async () => {
    const app = await appServer({ signIn: 'ok' });
    const ctx = await installed(app);
    const l = leftBehind(ctx);
    try {
      const [agent, bystander, monthOld, unchecked, other] = [l.one(), l.one(), l.one(), l.one(), l.one()];
      const at = Date.now();
      l.team('11111111-1111-4111-8111-111111111111', 'local', [{ label: 'Lead', pid: agent, at }, { label: 'W1', pid: bystander, at: at - HOUR }]);
      l.team('22222222-2222-4222-8222-222222222222', 'local', [{ label: 'Lead', pid: monthOld, at: at - 30 * 24 * HOUR }]);
      l.team('33333333-3333-4333-8333-333333333333', 'local', [{ label: 'Lead', pid: unchecked }]); // a file from an older version
      l.team('44444444-4444-4444-8444-444444444444', null, [{ label: 'Lead', pid: other, at }]);   // a team at another address: no mark
      if (how === 'down') assert.equal(await down(ctx, { sleep: noSleep }), 0);
      else assert.equal(await up(ctx, { signal: ctrlCWhenRunning(ctx), sleep: noSleep }), 0);
      assert.ok(!l.alive(agent), 'the agent of a team on this PC still runs');
      assert.ok(l.alive(bystander), 'a program that only has the number of an agent that ended an hour ago was ended');
      assert.ok(l.alive(monthOld), 'a program named in a month-old file was ended');
      assert.ok(l.alive(unchecked), 'a program named in a file with no start time was ended');
      assert.ok(l.alive(other), 'an agent of a team that is not this PC\'s was ended');
      assert.match(text(ctx), /^The agents of 1 team on this PC were stopped\.$/m);
    } finally { l.end(); ctx.cleanup(); await app.close(); }
  });
}

// H-3: `down` says an agent was stopped only when it ended.
test('down with an agent that does not end: it is not counted as stopped, and the line says how to end it by hand', async () => {
  const app = await appServer({ signIn: 'ok' });
  const ctx = await installed(app);
  const l = leftBehind(ctx);
  try {
    const stubborn = l.one();
    l.team('11111111-1111-4111-8111-111111111111', 'local', [{ label: 'Lead', pid: stubborn, at: Date.now() }]);
    assert.equal(await down(ctx, { sleep: noSleep, agents: { kill: () => undefined, endWaitMs: 200 } }), 0); // the system refuses to end it
    assert.ok(l.alive(stubborn));
    const out = text(ctx);
    assert.ok(!/The agents of \d+ teams? on this PC were stopped\./.test(out), out);
    assert.match(out, new RegExp(`^The Lead agent \\(process ${stubborn}\\) did not end\\. You can end it yourself with: ${process.platform === 'win32' ? `taskkill /PID ${stubborn} /T /F` : `kill -9 ${stubborn}`}$`, 'm'));
  } finally { l.end(); ctx.cleanup(); await app.close(); }
});

test('Ctrl+C with computers running: saves their files the same way before it stops', async () => {
  const w: World = {};
  const app = await appServer({ signIn: 'ok', teams: [{ id: 't1', live: true }], onStop: () => { w.runs = []; } });
  const ctx = await installed(app, w);
  try {
    w.runs = ['aaa scrutifai-local-run-1'];
    assert.equal(await up(ctx, { signal: ctrlCWhenRunning(ctx), sleep: noSleep }), 0);
    assert.deepEqual(app.seen.stops.map((s) => s.team), ['t1']);
    assert.ok(!dockerCalls(ctx).some((c) => c.startsWith('rm ')));
    assert.match(text(ctx), /Saving the files of 1 computer\.\.\./);
    assert.match(text(ctx), /ScrutifAI is stopped\. The files of 1 computer were saved\./);
  } finally { ctx.cleanup(); await app.close(); }
});

test('Ctrl+C with computers running when the app cannot save: cannot ask, so it says plainly what was lost', async () => {
  const w: World = {};
  const app = await appServer({ signIn: 'missing' });
  const ctx = await installed(app, w);
  try {
    w.runs = [...RUNS];
    assert.equal(await up(ctx, { signal: ctrlCWhenRunning(ctx), sleep: noSleep }), 0);
    assert.ok(dockerCalls(ctx).includes('rm -f aaa bbb'));
    const out = text(ctx);
    assert.match(out, /2 computers were ended before their files could be saved\. Those files are lost\./);
    assert.ok(!/Your saved files and settings are kept|Your files are kept/.test(out));
  } finally { ctx.cleanup(); await app.close(); }
});

test('down with no install on this PC says so', async () => {
  const ctx = tempCtx({ onPath: ['docker'], run: fakeDocker() });
  try {
    assert.equal(await down(ctx), 1);
    assert.match(text(ctx), /not set up on this PC/);
    assert.equal(dockerCalls(ctx).filter((c) => c.startsWith('compose -p')).length, 0);
  } finally { ctx.cleanup(); }
});

// -- update -------------------------------------------------------------------------------------------

test('update: restarts from the versions on this PC with a fresh Compose file, and says downloading comes later', async () => {
  const app = await appServer();
  const ctx = await installed(app);
  try {
    const composePath = join(localDir(ctx), 'docker-compose.yml');
    writeFileSync(composePath, 'old');
    assert.equal(await update(ctx, { sleep: noSleep }), 0);
    assert.equal(readFileSync(composePath, 'utf8'), readFileSync(REPO_COMPOSE, 'utf8'));
    assert.ok(dockerCalls(ctx).some((c) => c.startsWith('compose -p scrutifai-local ') && c.endsWith(' up -d --force-recreate')));
    const out = text(ctx);
    assert.match(out, /Downloading new versions is not available yet/);
    assert.match(out, /ScrutifAI is restarted/);
    assert.ok(ctx.lines.includes('To open it, run: npx scrutifai open'), out);
    // no window with the helper is open: say how to get the agents back
    assert.match(out, /npx scrutifai start/);
    assert.equal(localPhase(), 'idle');
  } finally { ctx.cleanup(); await app.close(); }
});

test('update with computers running: their files are saved first; when that fails and nobody can say yes, nothing is restarted', async () => {
  const w: World = {};
  const app = await appServer({ signIn: 'ok', teams: [{ id: 't1', live: true }], onStop: () => { w.runs = []; } });
  const ctx = await installed(app, w);
  const other = await appServer({ signIn: 'missing' });
  try {
    w.runs = ['aaa scrutifai-local-run-1'];
    assert.equal(await update(ctx, { sleep: noSleep, ask: async () => { throw new Error('asked'); } }), 0);
    assert.deepEqual(app.seen.stops.map((s) => s.team), ['t1']);
    assert.ok(!dockerCalls(ctx).some((c) => c.startsWith('rm ')));
    assert.match(text(ctx), /The files of 1 computer were saved\./);

    // now the app cannot save
    const p = join(localDir(ctx), '.env');
    writeFileSync(p, readFileSync(p, 'utf8').replace(/^SCRUTIFAI_PORT=.*$/m, `SCRUTIFAI_PORT=${other.port}`));
    w.runs = ['aaa scrutifai-local-run-1'];
    forget(ctx);
    assert.equal(await update(ctx, { sleep: noSleep, ask: async () => null }), 1);
    assert.ok(!dockerCalls(ctx).some((c) => c.startsWith('rm ') || c.includes(' up -d')));
    assert.match(text(ctx), /Nothing was restarted\./);
    assert.match(text(ctx), /npx scrutifai update --force/);
    forget(ctx);
    assert.equal(await update(ctx, { force: true, sleep: noSleep }), 0);
    assert.ok(dockerCalls(ctx).includes('rm -f aaa'));
    assert.match(text(ctx), /1 computer was ended before its files could be saved\. Those files are lost\./);
  } finally { ctx.cleanup(); await app.close(); await other.close(); }
});

test('update checks the same things as up: a missing part is named and nothing is restarted', async () => {
  const app = await appServer();
  const w: World = {};
  const ctx = await installed(app, w);
  try {
    w.missing = ['scrutifai-server:open-dev'];
    assert.equal(await update(ctx, { sleep: noSleep }), 1);
    assert.match(text(ctx), /scrutifai-server:open-dev/);
    assert.ok(!dockerCalls(ctx).some((c) => c.includes(' up -d')));
  } finally { ctx.cleanup(); await app.close(); }
});

// -- open ---------------------------------------------------------------------------------------------

test('open: makes a fresh one-time link from the saved install and opens the browser', async () => {
  const app = await appServer({ signIn: 'ok' });
  const ctx = await installed(app);
  try {
    ctx.openUrl = (u: string) => { ctx.opened.push(u); };
    assert.equal(await openApp(ctx), 0);
    assert.equal(await openApp(ctx), 0);
    assert.equal(ctx.opened.length, 2);
    const token = envOf(ctx).SCRUTIFAI_LOCAL_TOKEN!;
    for (const link of ctx.opened) {
      assert.ok(link.startsWith(`${app.url}/auth/local?code=`));
      assertCode(codeOf(link), token);
    }
    assert.notEqual(ctx.opened[0], ctx.opened[1]);
    const out = text(ctx);
    assert.ok(out.includes(ctx.opened[0]!));
    assert.match(out, /works once, for 5 minutes/);
    assert.ok(!out.includes(token));
    // the one command: is this install's server the one that answers? The token is on no command line.
    assert.deepEqual([...new Set(dockerCalls(ctx))], ['ps --filter name=scrutifai-local-server-1 --filter status=running --format {{.Names}}']);
    assert.ok(!ctx.ran.some((r) => r.args.join(' ').includes(token)));
  } finally { ctx.cleanup(); await app.close(); }
});

test('open on a PC with a program for ScrutifAI\'s own window: opens it there; --browser opens the tab', async () => {
  const app = await appServer({ signIn: 'ok' });
  const made = await installed(app);
  const ctx = tempCtx({ onPath: ['docker'], run: fakeDocker(), appWindow: true });
  try {
    cpSync(join(made.home, '.scrutifai'), join(ctx.home, '.scrutifai'), { recursive: true });
    assert.equal(await openApp(ctx), 0);
    assert.equal(ctx.windows.length, 1);
    assert.deepEqual(ctx.opened, []);
    assert.ok(ctx.windows[0]!.startsWith(`${app.url}/auth/local?code=`));
    assert.equal(ctx.lines[0], `Opening ScrutifAI in its own window: ${ctx.windows[0]}`);
    forget(ctx);
    assert.equal(await main(['open', '--browser'], ctx), 0);
    assert.equal(ctx.opened.length, 1);
    assert.equal(ctx.lines[0], `Opening ScrutifAI in your browser: ${ctx.opened[0]}`);
    assert.equal(ctx.windows.length, 1, 'no second window');
    // the command without --browser asks for the window
    assert.equal(await main(['open'], ctx), 0);
    assert.equal(ctx.windows.length, 2);
  } finally { ctx.cleanup(); made.cleanup(); await app.close(); }
});

test('open when ScrutifAI is not running, or was never set up: says how to start it, opens nothing', async () => {
  const app = await appServer();
  const ctx = await installed(app);
  const never = tempCtx();
  await app.close();
  try {
    ctx.openUrl = (u: string) => { ctx.opened.push(u); };
    assert.equal(await openApp(ctx), 1);
    assert.match(text(ctx), /not running on this PC/);
    assert.match(text(ctx), /npx scrutifai start/);
    assert.equal(ctx.opened.length, 0);
    assert.equal(await openApp(never), 1);
    assert.match(text(never), /not set up on this PC/);
  } finally { ctx.cleanup(); never.cleanup(); }
});

// -- status -------------------------------------------------------------------------------------------

test('status, local part: the parts in plain words, the computers running now and how to open it', async () => {
  const app = await appServer();
  const w: World = { version: '28.1.0' };
  const ctx = await installed(app, w);
  try {
    w.ps = [
      '{"Service":"postgres","State":"running","Health":"healthy"}',
      '{"Service":"server","State":"running","Health":"starting"}',
      '{"Service":"worker","State":"restarting","Health":""}',
      '{"Service":"egress","State":"exited","Health":""}',
      '{"Service":"host-agent","State":"running","Health":""}',
    ].join('\n');
    w.runs = ['aaa scrutifai-local-run-1', 'ccc other-run-9'];
    await localStatus(ctx);
    const out = text(ctx);
    assert.match(out, new RegExp(`^This PC: http://127\\.0\\.0\\.1:${app.port}$`, 'm'));
    assert.match(out, /Database\s+running/);
    assert.match(out, /App\s+starting/);
    assert.match(out, /Worker\s+restarting/);
    assert.match(out, /Internet proxy\s+stopped/);
    assert.match(out, /Computer starter\s+running/);
    assert.ok(!/postgres|host-agent|egress/.test(out));
    assert.match(out, /Computers running now: 1 of 4/);
    assert.match(out, /Versions: ScrutifAI \S+, Docker 28\.1\.0/);
    // it opens in its own window or in the browser, so the line names neither
    assert.ok(ctx.lines.includes('  Open it with: npx scrutifai open'), out);
    assert.ok(!out.includes(envOf(ctx).SCRUTIFAI_LOCAL_TOKEN!) && !/token=|code=/.test(out), 'status shows no sign-in link');
  } finally { ctx.cleanup(); await app.close(); }
});

test('status, local part: an older Compose prints the services as one JSON list', async () => {
  const app = await appServer();
  const w: World = {};
  const ctx = await installed(app, w);
  try {
    w.ps = '[{"Service":"server","State":"running","Health":"healthy"},{"Service":"worker","State":"restarting","Health":""}]';
    await localStatus(ctx);
    assert.match(text(ctx), /App\s+running/);
    assert.match(text(ctx), /Worker\s+restarting/);
  } finally { ctx.cleanup(); await app.close(); }
});

test('status says nothing about this PC when ScrutifAI was never set up here, and says Docker is missing when it was', async () => {
  const a = tempCtx({ onPath: ['docker'], run: fakeDocker() });
  const b = tempCtx();
  try {
    await localStatus(a);
    assert.deepEqual(a.lines, []);
    mkdirSync(localDir(b), { recursive: true });
    writeFileSync(join(localDir(b), '.env'), 'SCRUTIFAI_PROJECT=scrutifai-local\nSCRUTIFAI_PORT=8642\nSCRUTIFAI_SLOTS=1\nSCRUTIFAI_LOCAL_TOKEN=t\n');
    await localStatus(b);
    assert.match(text(b), /Docker is not installed/);
  } finally { a.cleanup(); b.cleanup(); }
});

// -- the command ----------------------------------------------------------------------------------------

test('the scrutifai command: start, down, update and open are commands and are in the help; bad options fail plainly', async () => {
  const ctx = tempCtx({ onPath: ['docker'], run: fakeDocker() });
  try {
    assert.equal(await main(['--help'], ctx), 0);
    const help = text(ctx);
    for (const c of ['start', 'down', 'update', 'open']) assert.match(help, new RegExp(`^  ${c}\\b`, 'm'));
    assert.match(help, /--force/);
    assert.match(help, /--host-app/);
    forget(ctx);
    assert.equal(await main(['up', '--port', 'eighty'], ctx), 1);
    assert.match(text(ctx), /--port is a number from 1 to 65535/);
    forget(ctx);
    assert.equal(await main(['up', '--slots', '0'], ctx), 1);
    assert.match(text(ctx), /--slots is a whole number, 1 or more/);
    forget(ctx);
    assert.equal(await main(['down', '--force'], ctx), 1); // nothing installed in this temp home
    assert.match(text(ctx), /not set up on this PC/);
    forget(ctx);
    assert.equal(await main(['open'], ctx), 1);
    assert.match(text(ctx), /not set up on this PC/);
  } finally { ctx.cleanup(); }
});

test('the scrutifai command: status says this PC is not set up for someone who never ran up, and names this PC once, first, for someone who did', async () => {
  const app = await appServer();
  const never = tempCtx({ onPath: ['docker'], run: fakeDocker(), env: { SCRUTIFAI_API: 'http://127.0.0.1:9' } });
  const ctx = await installed(app, { ps: '{"Service":"server","State":"running","Health":"healthy"}' }, { SCRUTIFAI_API: 'http://127.0.0.1:9' });
  try {
    assert.equal(await main(['status'], never), 0);
    assert.deepEqual(never.lines.filter((l) => /This PC/i.test(l)), ['This PC: not set up. To run ScrutifAI on this PC: npx scrutifai start']);
    assert.equal(await main(['status'], ctx), 0);
    assert.equal(ctx.lines[1], `This PC (in use): http://127.0.0.1:${app.port}`);
    assert.equal(ctx.lines.filter((l) => /this PC/i.test(l)).length, 1, 'this PC is named once');
    assert.match(ctx.lines[2]!, /^  App +running/);
  } finally { never.cleanup(); ctx.cleanup(); await app.close(); }
});

test('the Compose file and the command agree on the defaults', () => {
  const compose = readFileSync(REPO_COMPOSE, 'utf8');
  assert.ok(compose.includes(`\${SCRUTIFAI_PROJECT:-${DEFAULTS.project}}`));
  assert.ok(compose.includes(`\${SCRUTIFAI_PORT:-${DEFAULTS.port}}`));
  assert.ok(compose.includes(`\${SCRUTIFAI_SERVER_IMAGE:-${DEFAULTS.serverImage}}`));
  assert.ok(compose.includes(`\${SCRUTIFAI_EGRESS_IMAGE:-${DEFAULTS.egressImage}}`));
  assert.ok(compose.includes(`\${SCRUTIFAI_DESKTOP_IMAGE:-${DEFAULTS.desktopImage}}`));
  assert.ok(compose.includes(`\${SCRUTIFAI_ALLOWED_HOSTS:-${DEFAULTS.allowedHosts}}`));
  assert.ok(compose.includes('"127.0.0.1:${SCRUTIFAI_PORT:-8642}:8000"'), 'published on this PC only');
  assert.ok(compose.includes('SCRUTIFAI_LOCAL_TOKEN: ${SCRUTIFAI_LOCAL_TOKEN:?'), 'contract C2');
  assert.ok(!/DEV_AUTH/.test(compose), 'an install never turns the prototype sign-in on');
  for (const s of ['postgres', 'server', 'worker', 'egress', 'host-agent']) assert.match(compose, new RegExp(`^  ${s}:$`, 'm'));
  // the name in the allowed hosts is the name the host agent calls the server by
  assert.ok(compose.includes(`CONTROL_URL: ws://${DEFAULTS.allowedHosts}:8000`));
});

test('the helper stub (contract C3): runHelper waits until the signal aborts, registerKind takes a handler', async () => {
  const ctx = tempCtx();
  try {
    registerKind('install_agent', async () => {});
    const ac = new AbortController();
    let done = false;
    const p = runHelper(ctx, { api: 'http://127.0.0.1:9', token: 't', signal: ac.signal }).then(() => { done = true; });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(done, false);
    ac.abort();
    await p;
    assert.equal(done, true);
    await runHelper(ctx, { api: 'http://127.0.0.1:9', token: 't', signal: aborted() }); // already aborted: returns at once
  } finally { ctx.cleanup(); }
});

test('config: the local place lives under places.local, and sign-in and sign-out keep it', () => {
  const ctx = tempCtx();
  try {
    assert.equal(loadLocalPlace(ctx), undefined);
    saveConfig(ctx, { api: 'https://app.scrutifai.com', web: 'https://app.scrutifai.com', token: 'scr_cloud' });
    saveLocalPlace(ctx, { api: 'http://127.0.0.1:8642/', web: 'http://127.0.0.1:8642' });
    assert.deepEqual(loadLocalPlace(ctx), { api: 'http://127.0.0.1:8642', web: 'http://127.0.0.1:8642' });
    const raw = JSON.parse(readFileSync(join(ctx.home, '.scrutifai', 'config.json'), 'utf8'));
    assert.deepEqual(raw.places.local, { api: 'http://127.0.0.1:8642', web: 'http://127.0.0.1:8642' });
    // once this PC has a place it is the one in use: the servers' sign-in is read by name
    assert.equal(loadConfig(ctx).token, undefined);
    assert.equal(loadConfig(ctx, 'cloud').token, 'scr_cloud');
    saveConfig(ctx, { ...loadConfig(ctx, 'cloud'), token: undefined }, 'cloud'); // logout
    assert.equal(loadConfig(ctx, 'cloud').token, undefined);
    assert.deepEqual(loadLocalPlace(ctx), { api: 'http://127.0.0.1:8642', web: 'http://127.0.0.1:8642' });
    saveLocalPlace(ctx, { api: 'http://127.0.0.1:8642', web: 'http://127.0.0.1:8642', token: 'scr_local' });
    assert.equal(loadLocalPlace(ctx)!.token, 'scr_local');
  } finally { ctx.cleanup(); }
});

test('the package carries the Compose file that up installs', async () => {
  const { execFileSync } = await import('node:child_process');
  const cli = fileURLToPath(new URL('..', import.meta.url));
  const out = execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: cli, encoding: 'utf8', shell: true });
  const files = (JSON.parse(out)[0].files as { path: string }[]).map((f) => f.path.replace(/\\/g, '/'));
  assert.ok(files.includes('compose/docker-compose.yml'));
});

// -- fix round after review (X3, X4) -------------------------------------------------------------------------------

test('X3: up with --port, --slots or --certs while another window runs changes nothing, says what it said before, and fails', async () => {
  const app = await appServer({ signIn: 'ok' });
  const ctx = await installed(app);
  try {
    ctx.openUrl = (u: string) => { ctx.opened.push(u); };
    writeFileSync(join(localDir(ctx), 'up.pid'), String(process.ppid)); // another process that is alive
    const before = readFileSync(join(localDir(ctx), '.env'), 'utf8');
    for (const asked of [{ port: 9000 }, { slots: 2 }, { certs: certsFolder(ctx) }, { port: app.port }]) {
      forget(ctx);
      assert.equal(await up(ctx, { sleep: noSleep, ...asked }), 1, JSON.stringify(asked));
      assert.deepEqual(ctx.lines, [
        'ScrutifAI is already open in another window on this PC. Use that window, or close it and run this again.',
        `If no such window is open, delete this file and run this again: ${join(localDir(ctx), 'up.pid')}`,
      ]);
      assert.deepEqual(ctx.opened, []);
    }
    assert.equal(readFileSync(join(localDir(ctx), '.env'), 'utf8'), before);
    // the command itself: the same, and the icon's own start (no such option) still opens the app
    forget(ctx);
    assert.equal(await main(['up', '--port', '9000'], ctx), 1);
    assert.match(text(ctx), /already open in another window/);
    forget(ctx);
    assert.equal(await main(['up', '--wait-on-error'], ctx), 0);
    assert.equal(ctx.lines[0], 'ScrutifAI is already running on this PC. Opening it in your browser.');
  } finally { ctx.cleanup(); await app.close(); }
});

/** A PowerShell that does not end until `release` is called. */
function slowPowerShell(w: World = {}) {
  const docker = fakeDocker(w);
  const state = { started: 0, release: () => {} };
  const run = (file: string, args: string[]): RunResult | Promise<RunResult> => {
    if (!/powershell\.exe$/i.test(file)) return docker(file, args);
    state.started += 1;
    return new Promise<RunResult>((r) => { state.release = () => r(ok('made Desktop\r\nmade Programs\r\n')); });
  };
  return { run, state };
}
async function until(fn: () => boolean, ms = 10_000): Promise<void> {
  for (const end = Date.now() + ms; !fn();) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 15));
  }
}

test('X4: up does not wait for the icon. Its helper is at work while PowerShell is still busy, and the icon\'s line comes when the icon is made', async () => {
  const app = await appServer();
  const ps = slowPowerShell();
  const ctx = tempCtx({ onPath: ['docker'], run: ps.run });
  const ac = new AbortController();
  try {
    const running = up(ctx, { port: app.port, totalMem: 64 * GB, sleep: noSleep, certs: certsFolder(ctx), signal: ac.signal, shortcut: { entry: ENTRY, node: 'C:\\Program Files\\nodejs\\node.exe' } });
    // N6: the helper asks the app for work while the icon is not made yet
    await until(() => app.seen.paths.includes('/local/helper/claim'));
    assert.equal(ps.state.started, 1);
    assert.ok(ctx.lines.includes('Keep this window open while you use ScrutifAI. Press Ctrl+C to stop.'));
    assert.ok(!/icon/i.test(text(ctx)), text(ctx));
    ps.state.release();
    await until(() => ctx.lines.includes('A ScrutifAI icon is on your desktop and in the Start menu.'));
    ac.abort();
    assert.equal(await running, 0);
  } finally { ctx.cleanup(); await app.close(); }
});

test('X4: Ctrl+C does not wait for an icon that is still being made, and nothing is said of it after the command has ended', async () => {
  const app = await appServer();
  const ps = slowPowerShell();
  const ctx = tempCtx({ onPath: ['docker'], run: ps.run });
  const ac = new AbortController();
  try {
    const running = up(ctx, { port: app.port, totalMem: 64 * GB, sleep: noSleep, certs: certsFolder(ctx), signal: ac.signal, shortcut: { entry: ENTRY, node: 'C:\\Program Files\\nodejs\\node.exe' } });
    await until(() => app.seen.paths.includes('/local/helper/claim'));
    ac.abort();
    assert.equal(await running, 0); // PowerShell never ended
    assert.equal(ps.state.started, 1);
    ps.state.release();
    await new Promise((r) => setTimeout(r, 50));
    assert.ok(!/icon/i.test(text(ctx)), text(ctx));
  } finally { ctx.cleanup(); await app.close(); }
});

// -- downloading the parts (a release with a registry) -------------------------------------------------------------

const REG = { SCRUTIFAI_REGISTRY: 'ghcr.io/scrutifai', SCRUTIFAI_VERSION: '1.2.0' };
const PART = {
  server: 'ghcr.io/scrutifai/scrutifai-server:1.2.0',
  egress: 'ghcr.io/scrutifai/scrutifai-egress:1.2.0',
  base: 'ghcr.io/scrutifai/scrutifai-desktop-base:1.2.0',
};
const pulls = (ctx: TestCtx) => ctx.ran.filter((r) => /docker/.test(r.file) && r.args[0] === 'pull').map((r) => r.args);
const composeOf = (ctx: TestCtx) => readFileSync(join(localDir(ctx), 'docker-compose.yml'), 'utf8');

test('up with a release to download from: the parts that are not on this PC are downloaded, one fixed call each, then ScrutifAI starts', async () => {
  const app = await appServer();
  const w: World = { missing: [PART.server, PART.egress, PART.base] };
  const ctx = tempCtx({ onPath: ['docker'], run: dockerWithCerts(w), env: REG });
  try {
    assert.equal(await up(ctx, { port: app.port, apps: 'basic', totalMem: 64 * GB, signal: ctrlCWhenRunning(ctx), sleep: noSleep }), 0);
    assert.deepEqual(pulls(ctx), [['pull', PART.server], ['pull', PART.egress], ['pull', PART.base]]);
    const calls = dockerCalls(ctx);
    // downloaded before anything is made from them or started
    const at = (start: string) => calls.findIndex((c) => c.startsWith(start));
    assert.ok(at(`pull ${PART.base}`) < at('run ') && at('run ') < at('build ') && at('build ') < calls.findIndex((c) => c.endsWith(' up -d')));
    const out = ctx.lines;
    const first = out.indexOf('Downloading ScrutifAI, part 1 of 3: the app itself. This is done once.');
    assert.ok(first >= 0);
    assert.deepEqual(out.slice(first, first + 3), [
      'Downloading ScrutifAI, part 1 of 3: the app itself. This is done once.',
      'Downloading ScrutifAI, part 2 of 3: the internet gate for your computers. This is done once.',
      'Downloading ScrutifAI, part 3 of 3: the starting set of programs for your computers. This is done once.',
    ]);
    assert.ok(!text(ctx).includes('not on this PC yet'));
    // the certificate is made in the downloaded part, and the computers' programs are built on the downloaded set
    assert.ok(ctx.ran.some((r) => r.args[0] === 'run' && r.args.includes(PART.egress)));
    assert.ok(readFileSync(join(buildDirOf(localDir(ctx)), 'Dockerfile'), 'utf8').includes(`FROM ${PART.base}\n`));
    // The names reach Docker through the install's Compose file, as its defaults. The settings file names none,
    // so a setting a person writes there still wins, and the next version's names take over by themselves.
    const compose = composeOf(ctx);
    assert.equal(compose.split(`:-${PART.server}}`).length - 1, 3);
    assert.equal(compose.split(`:-${PART.egress}}`).length - 1, 1);
    assert.ok(!compose.includes('open-dev'));
    const env = envOf(ctx);
    assert.ok(!('SCRUTIFAI_SERVER_IMAGE' in env) && !('SCRUTIFAI_EGRESS_IMAGE' in env) && !('SCRUTIFAI_HOST_AGENT_IMAGE' in env) && !('SCRUTIFAI_DESKTOP_BASE_IMAGE' in env));
    // the next start downloads nothing
    forget(ctx);
    assert.equal(await up(ctx, { port: app.port, signal: ctrlCWhenRunning(ctx), sleep: noSleep }), 0);
    assert.deepEqual(pulls(ctx), []);
    assert.ok(!text(ctx).includes('Downloading'));
  } finally { ctx.cleanup(); await app.close(); }
});

test('up with a release to download from: only the missing parts are fetched, and they are counted', async () => {
  const app = await appServer();
  const ctx = tempCtx({ onPath: ['docker'], run: fakeDocker({ missing: [PART.egress] }), env: REG });
  try {
    assert.equal(await up(ctx, { port: app.port, certs: certsFolder(ctx), apps: 'basic', signal: ctrlCWhenRunning(ctx), sleep: noSleep }), 0);
    assert.deepEqual(pulls(ctx), [['pull', PART.egress]]);
    assert.ok(ctx.lines.includes('Downloading ScrutifAI, part 1 of 1: the internet gate for your computers. This is done once.'));
  } finally { ctx.cleanup(); await app.close(); }
});

test('with no release to download from, nothing is ever downloaded and the Compose file is the one of the package', async () => {
  const ctx = tempCtx({ onPath: ['docker'], run: fakeDocker({ missing: ['scrutifai-server:open-dev', 'scrutifai-egress:open-dev'] }) });
  try {
    assert.equal(await up(ctx, { certs: certsFolder(ctx), sleep: noSleep }), 1);
    assert.deepEqual(ctx.lines.slice(-2), [
      'These parts of ScrutifAI are not on this PC yet: scrutifai-server:open-dev, scrutifai-egress:open-dev',
      'Downloading them is not available in this early version. Build them first: see "Build the images" in docs/install.md.',
    ]);
    assert.deepEqual(pulls(ctx), []);
    assert.equal(composeOf(ctx), readFileSync(REPO_COMPOSE, 'utf8'));
  } finally { ctx.cleanup(); }
});

test('an install that names its own parts in its settings file is left alone: they are never downloaded', async () => {
  const app = await appServer();
  const ctx = await installed(app);
  try {
    const envPath = join(localDir(ctx), '.env');
    writeFileSync(envPath, `${readFileSync(envPath, 'utf8')}SCRUTIFAI_SERVER_IMAGE=my/server:1\nSCRUTIFAI_DESKTOP_BASE_IMAGE=my/base:2\n`);
    Object.assign(ctx.env, REG);
    const w: World = { missing: ['my/server:1', PART.egress, 'my/base:2'] };
    ctx.run = async (file, args) => { ctx.ran.push({ file, args }); return fakeDocker(w)(file, args); };
    assert.equal(await up(ctx, { port: app.port, sleep: noSleep }), 1);
    assert.deepEqual(pulls(ctx), [], 'nothing is downloaded while a part of its own is missing');
    assert.deepEqual(ctx.lines.slice(-2), [
      'These parts of ScrutifAI are not on this PC yet: my/server:1, my/base:2',
      'The settings file of this install names them itself, so ScrutifAI does not download them. Build them first: see "Build the images" in docs/install.md.',
    ]);
    assert.ok(!dockerCalls(ctx).some((c) => c.endsWith(' up -d')));
    // with its own parts there, the release's part it does not name is downloaded, and its own names are kept
    w.missing = [PART.egress];
    forget(ctx);
    assert.equal(await up(ctx, { port: app.port, signal: ctrlCWhenRunning(ctx), sleep: noSleep }), 0);
    assert.deepEqual(pulls(ctx), [['pull', PART.egress]]);
    assert.equal(envOf(ctx).SCRUTIFAI_SERVER_IMAGE, 'my/server:1');
    assert.equal(envOf(ctx).SCRUTIFAI_DESKTOP_BASE_IMAGE, 'my/base:2');
  } finally { ctx.cleanup(); await app.close(); }
});

test('an install made by an earlier version takes the release\'s names at its next start', async () => {
  const app = await appServer();
  const ctx = await installed(app); // no release then: the Compose file names the parts built on the PC
  try {
    assert.ok(composeOf(ctx).includes(':-scrutifai-server:open-dev}'));
    const before = envOf(ctx);
    Object.assign(ctx.env, REG);
    const w: World = { missing: [PART.server, PART.egress, PART.base] };
    ctx.run = async (file, args) => { ctx.ran.push({ file, args }); return fakeDocker(w)(file, args); };
    assert.equal(await up(ctx, { port: app.port, signal: ctrlCWhenRunning(ctx), sleep: noSleep }), 0);
    assert.deepEqual(pulls(ctx).map((a) => a[1]), [PART.server, PART.egress, PART.base]);
    assert.ok(composeOf(ctx).includes(`:-${PART.server}}`) && !composeOf(ctx).includes('open-dev'));
    assert.deepEqual(envOf(ctx), before, 'its settings and secrets are the same');
  } finally { ctx.cleanup(); await app.close(); }
});

test('a download that fails: says why, starts nothing, and the next start goes on', async () => {
  const app = await appServer();
  const w: World = { missing: [PART.server, PART.egress, PART.base], onPull: (ref) => (ref === PART.egress ? fail('Error response from daemon: Get "https://ghcr.io/v2/": dial tcp: lookup ghcr.io: no such host') : undefined) };
  const ctx = tempCtx({ onPath: ['docker'], run: dockerWithCerts(w), env: REG });
  try {
    assert.equal(await up(ctx, { port: app.port, apps: 'basic', sleep: noSleep }), 1);
    assert.deepEqual(ctx.lines.slice(-2), [
      'ScrutifAI could not be downloaded: the place it comes from did not answer. Check that this PC is on the internet.',
      'To try again, start ScrutifAI again.',
    ]);
    assert.deepEqual(pulls(ctx).map((a) => a[1]), [PART.server, PART.egress]);
    assert.ok(!dockerCalls(ctx).some((c) => c.endsWith(' up -d') || c.startsWith('build') || c.startsWith('run')));
    assert.ok(!existsSync(join(localDir(ctx), 'certs', 'mitmproxy-ca.pem')));
    // again: the part that came is not fetched again
    w.onPull = undefined;
    forget(ctx);
    assert.equal(await up(ctx, { port: app.port, apps: 'basic', signal: ctrlCWhenRunning(ctx), sleep: noSleep }), 0);
    assert.deepEqual(pulls(ctx).map((a) => a[1]), [PART.egress, PART.base]);
    assert.ok(ctx.lines.includes('Downloading ScrutifAI, part 1 of 2: the internet gate for your computers. This is done once.'));
  } finally { ctx.cleanup(); await app.close(); }
});

test('Ctrl+C during a download: it stops, nothing more is fetched or started, and no failure is said', async () => {
  const ac = new AbortController();
  const w: World = { missing: [PART.server, PART.egress, PART.base], onPull: () => { ac.abort(); return fail('context canceled'); } };
  const ctx = tempCtx({ onPath: ['docker'], run: dockerWithCerts(w), env: REG });
  try {
    assert.equal(await up(ctx, { apps: 'basic', signal: ac.signal, sleep: noSleep }), 0);
    assert.deepEqual(pulls(ctx).map((a) => a[1]), [PART.server]);
    assert.deepEqual(ctx.lines.slice(-2), ['Downloading ScrutifAI, part 1 of 3: the app itself. This is done once.', 'Stopped. Nothing was started.']);
    assert.ok(!dockerCalls(ctx).some((c) => c.endsWith(' up -d') || c.startsWith('build') || c.startsWith('run')));
  } finally { ctx.cleanup(); }
});

test('an environment setting that is not a plain place to download from stops the start with a plain line', async () => {
  const ctx = tempCtx({ onPath: ['docker'], run: fakeDocker(), env: { SCRUTIFAI_REGISTRY: 'ghcr.io/x --privileged' } });
  try {
    assert.equal(await main(['up', '--no-shortcut'], ctx), 1);
    assert.ok(text(ctx).includes('SCRUTIFAI_REGISTRY is not a place ScrutifAI can download from. It looks like: ghcr.io/scrutifai'));
    assert.deepEqual(dockerCalls(ctx).filter((c) => /^(pull|run|build|tag)/.test(c) || c.endsWith(' up -d')), []);
  } finally { ctx.cleanup(); }
});

test('update with a release to download from: a missing part is downloaded, and it does not say that downloading is not available', async () => {
  const app = await appServer({ signIn: 'ok' });
  const ctx = await installed(app);
  try {
    Object.assign(ctx.env, REG);
    const w: World = { missing: [PART.server, PART.egress, PART.base] };
    ctx.run = async (file, args) => { ctx.ran.push({ file, args }); return fakeDocker(w)(file, args); };
    assert.equal(await update(ctx, { sleep: noSleep }), 0);
    assert.deepEqual(pulls(ctx).map((a) => a[1]), [PART.server, PART.egress, PART.base]);
    assert.ok(!text(ctx).includes('Downloading new versions is not available yet.'));
    assert.ok(text(ctx).includes('Restarting ScrutifAI with the versions that are on this PC.'));
  } finally { ctx.cleanup(); await app.close(); }
});

// -- review round H ---------------------------------------------------------------------------------------------

/** An install that names a desktop image of its own, with the certificate files that image was built with. */
function ownImageInstall(w: World): TestCtx {
  const ctx = tempCtx({ onPath: ['docker'], run: fakeDocker(w) });
  mkdirSync(join(localDir(ctx), 'certs'), { recursive: true });
  writeFileSync(join(localDir(ctx), '.env'), 'SCRUTIFAI_DESKTOP_IMAGE=scrutifai-desktop:l1\n');
  writeFileSync(join(localDir(ctx), 'certs', 'mitmproxy-ca.pem'), KEY_PEM + CERT_PEM);
  writeFileSync(join(localDir(ctx), 'certs', 'mitmproxy-ca-cert.pem'), CERT_PEM);
  return ctx;
}

test('H1: up --apps that fails leaves an install with an image of its own as it was (a wrong name, the base missing)', async () => {
  const app = await appServer();
  const w: World = {};
  const ctx = ownImageInstall(w);
  try {
    assert.equal(await up(ctx, { apps: ['nosuchprogram'], sleep: noSleep }), 1);
    assert.ok(text(ctx).includes('There is no program called "nosuchprogram".'));
    assert.equal(envOf(ctx).SCRUTIFAI_DESKTOP_IMAGE, 'scrutifai-desktop:l1');
    w.missing = ['scrutifai-desktop-base:dev'];
    forget(ctx);
    assert.equal(await up(ctx, { apps: 'basic', sleep: noSleep }), 1);
    assert.ok(text(ctx).includes('The starting set of programs for your computers (scrutifai-desktop-base:dev) is not on this PC yet.'));
    assert.equal(envOf(ctx).SCRUTIFAI_DESKTOP_IMAGE, 'scrutifai-desktop:l1');
    assert.ok(!dockerCalls(ctx).some((c) => c.endsWith(' up -d')));
    // a plain start after the two failures is the install it always was: no question, nothing built
    w.missing = [];
    forget(ctx);
    assert.equal(await up(ctx, { port: app.port, signal: ctrlCWhenRunning(ctx), sleep: noSleep }), 0);
    assert.equal(builds(ctx).length, 0);
    assert.equal(envOf(ctx).SCRUTIFAI_DESKTOP_IMAGE, 'scrutifai-desktop:l1');
    // and a switch that works is written, before the services start from it
    forget(ctx);
    assert.equal(await up(ctx, { port: app.port, apps: 'basic', signal: ctrlCWhenRunning(ctx), sleep: noSleep }), 0);
    assert.equal(envOf(ctx).SCRUTIFAI_DESKTOP_IMAGE, 'scrutifai-desktop:local');
    assert.equal(builds(ctx).length, 1);
  } finally { ctx.cleanup(); await app.close(); }
});

const OTHER_PEM = '-----BEGIN CERTIFICATE-----\nANOTHER-CERTIFICATE\n-----END CERTIFICATE-----\n';
const certsDir = (ctx: TestCtx) => join(localDir(ctx), 'certs');

test('H3: certificate files that do not belong together stop the start with a plain line, for any install', async () => {
  for (const own of [false, true]) {
    const ctx = own ? ownImageInstall({}) : tempCtx({ onPath: ['docker'], run: fakeDocker() });
    try {
      mkdirSync(certsDir(ctx), { recursive: true });
      writeFileSync(join(certsDir(ctx), 'mitmproxy-ca.pem'), KEY_PEM + CERT_PEM);
      writeFileSync(join(certsDir(ctx), 'mitmproxy-ca-cert.pem'), OTHER_PEM);
      assert.equal(await up(ctx, { sleep: noSleep }), 1);
      assert.deepEqual(ctx.lines.slice(-2), [
        'The two certificate files do not belong together: the certificate in the key file is not the one in the other file.',
        `They are in ${certsDir(ctx)}. Put back the two that belong together, or delete that folder and run this again: npx scrutifai start`,
      ]);
      assert.ok(!dockerCalls(ctx).some((c) => c.endsWith(' up -d') || c.startsWith('build') || c.startsWith('run')));
    } finally { ctx.cleanup(); }
  }
});

test('up --host-app: mixed certificate files and a set-up that is under way say what to do in the app, not a command', async () => {
  const mixed = tempCtx({ onPath: ['docker'], run: fakeDocker() });
  try {
    mkdirSync(certsDir(mixed), { recursive: true });
    writeFileSync(join(certsDir(mixed), 'mitmproxy-ca.pem'), KEY_PEM + CERT_PEM);
    writeFileSync(join(certsDir(mixed), 'mitmproxy-ca-cert.pem'), OTHER_PEM);
    assert.equal(await up(mixed, { sleep: noSleep, hostApp: true }), 1);
    assert.deepEqual(mixed.lines.slice(-2), [
      'The two certificate files do not belong together: the certificate in the key file is not the one in the other file.',
      `They are in ${certsDir(mixed)}. Put back the two that belong together, or delete that folder and press Try again.`,
    ]);
  } finally { mixed.cleanup(); }
  const busy = tempCtx({ onPath: ['docker'], run: fakeDocker() });
  try {
    mkdirSync(localDir(busy), { recursive: true });
    writeFileSync(join(localDir(busy), 'setup.lock'), JSON.stringify({ pid: process.ppid })); // another program that is alive
    assert.equal(await up(busy, { sleep: noSleep, hostApp: true }), 1);
    assert.equal(busy.lines.at(-2), 'ScrutifAI is already being set up on this PC. Wait until that is done, then press Try again.');
    assert.ok(!busy.lines.some((l) => /npx scrutifai|another window/.test(l)), busy.lines.join('\n'));
  } finally { busy.cleanup(); }
});

test('H3: while another start sets ScrutifAI up, a second one waits its turn: no second certificate, nothing built', async () => {
  const app = await appServer();
  const ctx = tempCtx({ onPath: ['docker'], run: dockerWithCerts() });
  try {
    mkdirSync(localDir(ctx), { recursive: true });
    const lock = join(localDir(ctx), 'setup.lock');
    writeFileSync(lock, JSON.stringify({ pid: process.ppid })); // another program that is alive
    assert.equal(await up(ctx, { port: app.port, sleep: noSleep }), 1);
    assert.equal(ctx.lines.at(-2), 'ScrutifAI is being set up in another window on this PC. Wait until that is done, then start it again.');
    assert.ok(!dockerCalls(ctx).some((c) => /^(run|build|pull)/.test(c) || c.endsWith(' up -d')));
    assert.ok(!existsSync(certsDir(ctx)));
    assert.ok(existsSync(lock), 'the other start\'s lock is left alone');
    // the other start crashed long ago (its file is from before this PC started): this one goes on, and lets go at its end
    const before = new Date(Date.now() - (uptime() + 3600) * 1000);
    utimesSync(lock, before, before);
    forget(ctx);
    assert.equal(await up(ctx, { port: app.port, signal: ctrlCWhenRunning(ctx), sleep: noSleep }), 0);
    assert.ok(existsSync(join(certsDir(ctx), 'mitmproxy-ca.pem')));
    assert.ok(!existsSync(lock));
    // a start that fails lets go too
    rmSync(certsDir(ctx), { recursive: true });
    mkdirSync(certsDir(ctx));
    writeFileSync(join(certsDir(ctx), 'mitmproxy-ca.pem'), KEY_PEM + CERT_PEM);
    assert.equal(await up(ctx, { port: app.port, sleep: noSleep }), 1);
    assert.ok(!existsSync(lock));
  } finally { ctx.cleanup(); await app.close(); }
});

test('H10: the key file is made private at every start, and a failure of that is said', async () => {
  const app = await appServer();
  let refuse = false;
  const docker = fakeDocker();
  const ctx = tempCtx({ onPath: ['docker'], env: { USERNAME: 'sam' }, run: (file, args) => {
    if (/icacls/.test(file)) return refuse ? fail('Access is denied.') : ok();
    return docker(file, args);
  } });
  try {
    const args = { port: app.port, sleep: noSleep };
    assert.equal(await up(ctx, { ...args, certs: certsFolder(ctx), signal: ctrlCWhenRunning(ctx) }), 0);
    const key = join(certsDir(ctx), 'mitmproxy-ca.pem');
    const forKey = () => ctx.ran.filter((r) => /icacls/.test(r.file) && r.args[0] === key);
    forget(ctx);
    assert.equal(await up(ctx, { ...args, signal: ctrlCWhenRunning(ctx) }), 0);
    assert.equal(forKey().length, 1, 'again at the second start');
    assert.deepEqual(forKey()[0]!.args, [key, '/inheritance:r', '/grant:r', 'sam:F']);
    assert.ok(!text(ctx).includes('readable by you alone'));
    refuse = true;
    forget(ctx);
    assert.equal(await up(ctx, { ...args, signal: ctrlCWhenRunning(ctx) }), 0, 'it is said, and ScrutifAI still starts');
    assert.ok(ctx.lines.includes(`ScrutifAI could not make this file readable by you alone: ${key}`));
    assert.ok(ctx.lines.includes('Other people who use this PC may be able to read it. Windows said: Access is denied.'));
  } finally { ctx.cleanup(); await app.close(); }
});

test('H10: with no USERNAME in the environment the user is the one Windows names for this program', async () => {
  const app = await appServer();
  const ctx = tempCtx({ onPath: ['docker'], run: fakeDocker() });
  try {
    assert.ok(!('USERNAME' in ctx.env));
    assert.equal(await up(ctx, { port: app.port, certs: certsFolder(ctx), signal: ctrlCWhenRunning(ctx), sleep: noSleep }), 0);
    const acl = ctx.ran.find((r) => /icacls/.test(r.file) && r.args[0] === join(certsDir(ctx), 'mitmproxy-ca.pem'));
    assert.ok(acl);
    assert.equal(acl.args.at(-1), `${userInfo().username}:F`);
  } finally { ctx.cleanup(); await app.close(); }
});

test('H11: --certs checks both files before it copies either, and never replaces this PC\'s certificate without a word', async () => {
  const app = await appServer();
  const ctx = tempCtx({ onPath: ['docker'], run: fakeDocker() });
  try {
    const from = join(ctx.cwd, 'given');
    mkdirSync(from, { recursive: true });
    const given = (key: string | null, cert: string | null) => {
      for (const [f, t] of [['mitmproxy-ca.pem', key], ['mitmproxy-ca-cert.pem', cert]] as const) {
        if (t === null) rmSync(join(from, f), { force: true }); else writeFileSync(join(from, f), t);
      }
    };
    const run = () => main(['up', '--no-shortcut', '--port', String(app.port), '--certs', from], ctx);
    // one of the two is missing: nothing is copied
    given(KEY_PEM + CERT_PEM, null);
    assert.equal(await run(), 1);
    assert.ok(text(ctx).includes(`--certs: ${join(from, 'mitmproxy-ca-cert.pem')} is not there`));
    assert.ok(!existsSync(join(certsDir(ctx), 'mitmproxy-ca.pem')), 'the key is not copied alone');
    // two that do not belong together: nothing is copied
    given(KEY_PEM + CERT_PEM, OTHER_PEM);
    forget(ctx);
    assert.equal(await run(), 1);
    assert.ok(text(ctx).includes('--certs: The two certificate files do not belong together: the certificate in the key file is not the one in the other file.'));
    assert.ok(!existsSync(join(certsDir(ctx), 'mitmproxy-ca.pem')));
    // a good pair is copied
    given(KEY_PEM + CERT_PEM, CERT_PEM);
    forget(ctx);
    assert.equal(await up(ctx, { port: app.port, certs: from, signal: ctrlCWhenRunning(ctx), sleep: noSleep }), 0);
    assert.equal(readFileSync(join(certsDir(ctx), 'mitmproxy-ca-cert.pem'), 'utf8'), CERT_PEM);
    // the same pair again is no change
    forget(ctx);
    assert.equal(await up(ctx, { port: app.port, certs: from, signal: ctrlCWhenRunning(ctx), sleep: noSleep }), 0);
    // another pair over the one this PC has: refused, with how to do it on purpose
    given(KEY_PEM + OTHER_PEM, OTHER_PEM);
    forget(ctx);
    assert.equal(await run(), 1);
    assert.ok(text(ctx).includes(`--certs: this PC already has certificate files, in ${certsDir(ctx)}. Its computers trust those. To replace them on purpose, stop ScrutifAI, delete that folder, then run this again.`));
    assert.equal(readFileSync(join(certsDir(ctx), 'mitmproxy-ca-cert.pem'), 'utf8'), CERT_PEM);
    assert.ok(!dockerCalls(ctx).some((c) => c.endsWith(' up -d')));
  } finally { ctx.cleanup(); await app.close(); }
});

test('H5: up --apps while ScrutifAI is already open in another window is not dropped: it says how to change the programs, and fails', async () => {
  const app = await appServer({ signIn: 'ok' });
  const ctx = await installed(app);
  try {
    ctx.openUrl = (u: string) => { ctx.opened.push(u); };
    writeFileSync(join(localDir(ctx), 'up.pid'), String(process.ppid)); // another process that is alive
    const before = readFileSync(join(localDir(ctx), '.env'), 'utf8');
    assert.equal(await up(ctx, { apps: ['zeta', 'alpha calc'], sleep: noSleep }), 1);
    assert.deepEqual(ctx.lines, ['ScrutifAI is already running. To change the programs, run: npx scrutifai apps add NAME']);
    for (const word of ['basic', 'recommended'] as const) {
      forget(ctx);
      assert.equal(await up(ctx, { apps: word, sleep: noSleep }), 1);
      assert.deepEqual(ctx.lines, [`ScrutifAI is already running. To change the programs, close it first, then run: npx scrutifai start --apps ${word}`]);
    }
    assert.deepEqual(ctx.opened, []);
    assert.equal(builds(ctx).length, 0);
    assert.equal(readFileSync(join(localDir(ctx), '.env'), 'utf8'), before);
    assert.equal(await main(['up', '--apps', 'zeta'], ctx), 1);
  } finally { ctx.cleanup(); await app.close(); }
});

test('H13: Ctrl+C during update stops the setting up of the programs, and nothing is restarted', async () => {
  const app = await appServer({ signIn: 'ok' });
  const ctx = await installed(app);
  try {
    saveApps(localDir(ctx), { ...readApps(localDir(ctx)), choice: ['zeta'] }); // another choice: update has to build
    const ac = new AbortController();
    const docker = fakeDocker({ runs: RUNS });
    let buildSignal: AbortSignal | undefined;
    ctx.run = async (file, args, o) => {
      ctx.ran.push({ file, args });
      if (args[0] === 'build') { buildSignal = (o as RunOptions | undefined)?.signal; ac.abort(); return fail('context canceled'); }
      return docker(file, args);
    };
    assert.equal(await update(ctx, { sleep: noSleep, signal: ac.signal }), 0);
    assert.equal(buildSignal, ac.signal, 'the build ends with the signal');
    assert.equal(ctx.lines.at(-1), 'Stopped. Nothing was restarted.');
    assert.ok(!dockerCalls(ctx).some((c) => c.endsWith(' up -d --force-recreate') || c.startsWith('rm ')));
    assert.equal(app.seen.stops.length, 0, 'no computer was stopped');
    // the command hands its signal on
    assert.match(readFileSync(fileURLToPath(new URL('../src/index.ts', import.meta.url)), 'utf8'), /update\(ctx, \{ force: Boolean\(v\.force\), signal: o\.signal \}\)/);
  } finally { ctx.cleanup(); await app.close(); }
});

test('H9: a name in the settings file that Docker would read as an option stops the start before Docker sees it', async () => {
  const bad = '--format={{.Config.Env}}';
  const line = (setting: string) => `The settings file of this install has a name Docker cannot use, in the line ${setting}. Correct that line or take it out, then start ScrutifAI again.`;
  for (const setting of ['SCRUTIFAI_SERVER_IMAGE', 'SCRUTIFAI_HOST_AGENT_IMAGE', 'SCRUTIFAI_EGRESS_IMAGE', 'SCRUTIFAI_DESKTOP_IMAGE', 'SCRUTIFAI_DESKTOP_BASE_IMAGE']) {
    const ctx = tempCtx({ onPath: ['docker'], run: fakeDocker({}) });
    try {
      mkdirSync(localDir(ctx), { recursive: true });
      writeFileSync(join(localDir(ctx), '.env'), `${setting}=${bad}\n`);
      assert.equal(await up(ctx, { apps: 'basic', sleep: noSleep }), 1, setting);
      assert.ok(text(ctx).includes(line(setting)), `${setting}: ${text(ctx)}`);
      assert.deepEqual(ctx.ran.filter((r) => r.args.some((a) => a.includes('--format={{.Config'))), [], setting);
      assert.ok(!dockerCalls(ctx).some((c) => c.endsWith(' up -d')), setting);
    } finally { ctx.cleanup(); }
  }
  // a name with a capital letter in its version part is a name Docker takes
  const ctx = tempCtx({ onPath: ['docker'], run: fakeDocker({ missing: ['my.example:5000/team/scrutifai-server:L1_test'] }) });
  try {
    mkdirSync(localDir(ctx), { recursive: true });
    writeFileSync(join(localDir(ctx), '.env'), 'SCRUTIFAI_SERVER_IMAGE=my.example:5000/team/scrutifai-server:L1_test\n');
    assert.equal(await up(ctx, { apps: 'basic', sleep: noSleep }), 1);
    assert.ok(text(ctx).includes('This part of ScrutifAI is not on this PC yet: my.example:5000/team/scrutifai-server:L1_test'), text(ctx));
    assert.ok(dockerCalls(ctx).includes('image inspect my.example:5000/team/scrutifai-server:L1_test'));
  } finally { ctx.cleanup(); }
});

// -- round M ----------------------------------------------------------------------------------------------------

/** The Compose file as an older copy of ScrutifAI wrote it. */
const OLDER = (ctx: TestCtx) => {
  const p = join(localDir(ctx), 'docker-compose.yml');
  const older = `${readFileSync(REPO_COMPOSE, 'utf8')}\n# as an older copy wrote it\n`;
  writeFileSync(p, older);
  return { path: p, older };
};

test('M1: up from a newer copy while computers run does not restart the parts: it says how many run and names update, and nothing is rewritten', async () => {
  const w: World = {};
  const app = await appServer();
  const ctx = await installed(app, w);
  try {
    const { path, older } = OLDER(ctx);
    const envBefore = readFileSync(join(localDir(ctx), '.env'), 'utf8');
    w.runs = RUNS;
    assert.equal(await up(ctx, { signal: ctrlCWhenRunning(ctx), sleep: noSleep }), 1);
    assert.deepEqual(ctx.lines.slice(-2), [
      '2 computers are running. This newer ScrutifAI restarts its parts, and that would end them.',
      'Run this instead. It saves their files first: npx scrutifai update   Nothing was changed.',
    ]);
    assert.equal(readFileSync(path, 'utf8'), older, 'the Compose file is as it was');
    assert.equal(readFileSync(join(localDir(ctx), '.env'), 'utf8'), envBefore);
    assert.ok(!dockerCalls(ctx).some((c) => c.includes(' up -d') || c.startsWith('rm ') || c.startsWith('build')));
    // one computer: the words follow
    w.runs = ['aaa scrutifai-local-run-1'];
    forget(ctx);
    assert.equal(await up(ctx, { signal: ctrlCWhenRunning(ctx), sleep: noSleep }), 1);
    assert.ok(ctx.lines.includes('1 computer is running. This newer ScrutifAI restarts its parts, and that would end it.'));
    assert.ok(ctx.lines.includes('Run this instead. It saves its files first: npx scrutifai update   Nothing was changed.'));
    // the same with another place to download from, on a file this copy wrote itself
    writeFileSync(path, readFileSync(REPO_COMPOSE, 'utf8'));
    Object.assign(ctx.env, { SCRUTIFAI_REGISTRY: 'ghcr.io/scrutifai', SCRUTIFAI_VERSION: '1.2.0' });
    forget(ctx);
    assert.equal(await up(ctx, { signal: ctrlCWhenRunning(ctx), sleep: noSleep }), 1);
    assert.match(text(ctx), /1 computer is running\. This newer ScrutifAI restarts its parts/);
    assert.equal(readFileSync(path, 'utf8'), readFileSync(REPO_COMPOSE, 'utf8'));
    assert.deepEqual(dockerCalls(ctx).filter((c) => c.startsWith('pull')), [], 'nothing is downloaded for a start that is refused');
  } finally { ctx.cleanup(); await app.close(); }
});

test('M1: no computers running, or the same Compose text: up goes on as before', async () => {
  const w: World = {};
  const app = await appServer();
  const ctx = await installed(app, w);
  try {
    // an older file and no computers: the file is written anew and the parts start
    const { path } = OLDER(ctx);
    assert.equal(await up(ctx, { port: app.port, signal: ctrlCWhenRunning(ctx), sleep: noSleep }), 0);
    assert.equal(readFileSync(path, 'utf8'), readFileSync(REPO_COMPOSE, 'utf8'));
    assert.ok(dockerCalls(ctx).some((c) => c.endsWith(' up -d')));
    // computers running and the file this copy would write: nothing is restarted by Docker, so it goes on
    w.runs = RUNS;
    forget(ctx);
    assert.equal(await up(ctx, { port: app.port, signal: ctrlCWhenRunning(ctx), sleep: noSleep }), 0);
    assert.ok(dockerCalls(ctx).some((c) => c.endsWith(' up -d')));
    assert.ok(!text(ctx).includes('restarts its parts'));
  } finally { ctx.cleanup(); await app.close(); }
});

test('M1: an install made by an older build (the Compose file copied as it was then) is the same case', async () => {
  const w: World = {};
  const app = await appServer();
  const ctx = await installed(app, w);
  try {
    // before the host agent took the server's name from .env: the line that older builds had
    const path = join(localDir(ctx), 'docker-compose.yml');
    const now = readFileSync(REPO_COMPOSE, 'utf8');
    const then = now.replace('${SCRUTIFAI_HOST_AGENT_IMAGE:-${SCRUTIFAI_SERVER_IMAGE:-scrutifai-server:open-dev}}', '${SCRUTIFAI_HOST_AGENT_IMAGE:-scrutifai-server:open-dev}');
    assert.notEqual(then, now);
    writeFileSync(path, then);
    w.runs = RUNS;
    assert.equal(await up(ctx, { signal: ctrlCWhenRunning(ctx), sleep: noSleep }), 1);
    assert.match(text(ctx), /2 computers are running\. This newer ScrutifAI restarts its parts, and that would end them\./);
    assert.equal(readFileSync(path, 'utf8'), then);
    // update is the way: it saves first, then writes the file and restarts
    forget(ctx);
    assert.equal(await update(ctx, { force: true, sleep: noSleep }), 0);
    assert.equal(readFileSync(path, 'utf8'), now);
    const calls = dockerCalls(ctx);
    assert.ok(calls.findIndex((c) => c.startsWith('rm -f')) < calls.findIndex((c) => c.endsWith(' up -d --force-recreate')));
  } finally { ctx.cleanup(); await app.close(); }
});

test('M1: in the desktop app the files of the running computers are saved first, then it goes on. No line names a command', async () => {
  const w: World = {};
  const app = await appServer({ signIn: 'ok', teams: [{ id: 't1', live: true }], onStop: () => { w.runs = []; } });
  const ctx = await installed(app, w);
  try {
    const { path } = OLDER(ctx);
    w.runs = ['aaa scrutifai-local-run-1'];
    let upAt = -1;
    w.composeUp = () => { upAt = app.seen.stops.length; assert.equal(readFileSync(path, 'utf8'), readFileSync(REPO_COMPOSE, 'utf8'), 'written before the parts start'); return ok(); };
    assert.equal(await up(ctx, { port: app.port, signal: stopAtEvent(ctx), sleep: noSleep, hostApp: true }), 0);
    assert.ok(ctx.lines.includes('1 computer is running. This newer ScrutifAI restarts its parts, so its files are saved first.'), text(ctx));
    assert.ok(ctx.lines.includes('The files of 1 computer were saved.'), text(ctx));
    assert.deepEqual(app.seen.stops.map((s) => s.team), ['t1']);
    assert.equal(upAt, 1, 'saved before Docker restarts the parts');
    assert.ok(!/npx |scrutifai up|scrutifai start|scrutifai update/.test(text(ctx).split('ScrutifAI is running on this PC.')[0]!), text(ctx));
  } finally { ctx.cleanup(); await app.close(); }
});

test('M1, M8: a start that fails before the parts start leaves the Compose file as it was, so the next start still knows', async () => {
  const w: World = {};
  const app = await appServer();
  const ctx = await installed(app, w);
  try {
    const { path, older } = OLDER(ctx);
    // a released copy whose download fails: no computers run now
    Object.assign(ctx.env, { SCRUTIFAI_REGISTRY: 'ghcr.io/scrutifai', SCRUTIFAI_VERSION: '1.2.0' });
    w.missing = ['ghcr.io/scrutifai/scrutifai-server:1.2.0'];
    w.onPull = () => fail('dial tcp: lookup ghcr.io: no such host');
    assert.equal(await up(ctx, { signal: ctrlCWhenRunning(ctx), sleep: noSleep }), 1);
    assert.match(text(ctx), /ScrutifAI could not be downloaded/);
    assert.equal(readFileSync(path, 'utf8'), older);
    forget(ctx);
    assert.equal(await update(ctx, { sleep: noSleep }), 1);
    assert.equal(readFileSync(path, 'utf8'), older);
    // a computer was started since (the old parts still run): the next up does not end it
    w.runs = ['aaa scrutifai-local-run-1'];
    w.onPull = undefined;
    forget(ctx);
    assert.equal(await up(ctx, { signal: ctrlCWhenRunning(ctx), sleep: noSleep }), 1);
    assert.match(text(ctx), /1 computer is running\. This newer ScrutifAI restarts its parts/);
    // update that is answered with no: the file stays too
    forget(ctx);
    const other = await appServer({ signIn: 'missing' });
    try {
      const p = join(localDir(ctx), '.env');
      writeFileSync(p, readFileSync(p, 'utf8').replace(/^SCRUTIFAI_PORT=.*$/m, `SCRUTIFAI_PORT=${other.port}`));
      assert.equal(await update(ctx, { sleep: noSleep, ask: async () => false }), 1);
      assert.equal(readFileSync(path, 'utf8'), older);
    } finally { await other.close(); }
  } finally { ctx.cleanup(); await app.close(); }
});

test('M1: a first start still writes the Compose file with the settings, as before (a failed first start can be looked at and stopped)', async () => {
  const ctx = tempCtx({ onPath: ['docker'], run: fakeDocker({ missing: ['scrutifai-server:open-dev'] }) });
  try {
    assert.equal(await up(ctx, { signal: ctrlCWhenRunning(ctx), sleep: noSleep }), 1);
    assert.equal(readFileSync(join(localDir(ctx), 'docker-compose.yml'), 'utf8'), readFileSync(REPO_COMPOSE, 'utf8'));
  } finally { ctx.cleanup(); }
});

test('M3: the lock is taken before the settings are written: a start that finds it held makes no secrets, and says how long to wait', async () => {
  for (const hostApp of [false, true]) {
    const ctx = tempCtx({ onPath: ['docker'], run: fakeDocker() });
    try {
      mkdirSync(localDir(ctx), { recursive: true });
      writeFileSync(join(localDir(ctx), 'setup.lock'), JSON.stringify({ pid: process.ppid })); // another start, alive
      assert.equal(await up(ctx, { signal: ctrlCWhenRunning(ctx), sleep: noSleep, hostApp }), 1);
      assert.ok(!existsSync(join(localDir(ctx), '.env')), 'no settings, so no second set of secrets');
      assert.ok(!existsSync(join(localDir(ctx), 'docker-compose.yml')));
      assert.deepEqual(ctx.lines.slice(-2), hostApp
        ? ['ScrutifAI is already being set up on this PC. Wait until that is done, then press Try again.',
          'If nothing else is being set up, wait 3 minutes, then press Try again.']
        : ['ScrutifAI is being set up in another window on this PC. Wait until that is done, then start it again.',
          'If no other window is open, wait 3 minutes, then start it again.']);
      assert.ok(!text(ctx).includes(localDir(ctx)), 'no path a person has to find');
      // left behind by a start that is gone, its number given to another program: 3 minutes later it is taken over
      const old = new Date(Date.now() - 200_000);
      utimesSync(join(localDir(ctx), 'setup.lock'), old, old);
      forget(ctx);
      await up(ctx, { signal: aborted(), sleep: noSleep, hostApp });
      assert.ok(existsSync(join(localDir(ctx), '.env')));
      assert.ok(!existsSync(join(localDir(ctx), 'setup.lock')), 'let go at the end');
    } finally { ctx.cleanup(); }
  }
});

test('M3: a first start that is refused (a database from before) leaves no folder behind', async () => {
  const ctx = tempCtx({ onPath: ['docker'], run: fakeDocker({ volumes: ['scrutifai-local_db'] }) });
  try {
    assert.equal(await up(ctx, { signal: ctrlCWhenRunning(ctx), sleep: noSleep }), 1);
    assert.match(text(ctx), /A ScrutifAI database from before is still on this PC/);
    assert.ok(!existsSync(localDir(ctx)));
  } finally { ctx.cleanup(); }
});

test('M2: a released copy with only SCRUTIFAI_SERVER_IMAGE named: the part that starts computers takes the named server too, and nothing of the server is downloaded', async () => {
  const app = await appServer();
  const w: World = { missing: [PART.server] }; // the published server is not on this PC, and must not be needed
  const ctx = tempCtx({ onPath: ['docker'], run: fakeDocker(w), env: REG });
  try {
    mkdirSync(localDir(ctx), { recursive: true });
    writeFileSync(join(localDir(ctx), '.env'), 'SCRUTIFAI_SERVER_IMAGE=my-server:dev\n');
    assert.equal(await up(ctx, { port: app.port, certs: certsFolder(ctx), signal: ctrlCWhenRunning(ctx), sleep: noSleep }), 0);
    const compose = readFileSync(join(localDir(ctx), 'docker-compose.yml'), 'utf8');
    // the nested default is still there after the names were swapped: HOST_AGENT, else SERVER, else the release's
    assert.ok(compose.includes('image: ${SCRUTIFAI_HOST_AGENT_IMAGE:-${SCRUTIFAI_SERVER_IMAGE:-ghcr.io/scrutifai/scrutifai-server:1.2.0}}'), 'the host agent line');
    assert.equal(compose.split('${SCRUTIFAI_SERVER_IMAGE:-ghcr.io/scrutifai/scrutifai-server:1.2.0}').length - 1, 3);
    assert.ok(!compose.includes('open-dev'));
    const calls = dockerCalls(ctx);
    assert.ok(calls.includes('image inspect my-server:dev'));
    assert.ok(!calls.some((c) => c.includes(PART.server)), 'the published server is neither looked for nor downloaded');
    assert.ok(calls.some((c) => c.endsWith(' up -d')));
    // with the starter named itself, that name is the one looked at
    const p = join(localDir(ctx), '.env');
    writeFileSync(p, `${readFileSync(p, 'utf8')}SCRUTIFAI_HOST_AGENT_IMAGE=my-starter:dev\n`);
    w.missing = [PART.server, 'my-starter:dev'];
    forget(ctx);
    assert.equal(await up(ctx, { port: app.port, signal: ctrlCWhenRunning(ctx), sleep: noSleep }), 1);
    assert.ok(text(ctx).includes('This part of ScrutifAI is not on this PC yet: my-starter:dev'), text(ctx));
  } finally { ctx.cleanup(); await app.close(); }
});

test('a released copy says so when its settings file names an image of its own in place of the release\'s, and leaves the setting', async () => {
  const app = await appServer();
  const ctx = tempCtx({ onPath: ['docker'], run: fakeDocker({}), env: REG });
  const own = (c: TestCtx) => c.lines.filter((l) => /names an image of its own|names images of its own/.test(l));
  try {
    mkdirSync(localDir(ctx), { recursive: true });
    const envPath = join(localDir(ctx), '.env');
    // the case of 2026-12-25: tool 0.3.0 ran an older server and said nothing, and the page had no Start again
    writeFileSync(envPath, 'SCRUTIFAI_SERVER_IMAGE=scrutifai-server:join4\n');
    assert.equal(await up(ctx, { port: app.port, certs: certsFolder(ctx), signal: ctrlCWhenRunning(ctx), sleep: noSleep }), 0);
    assert.deepEqual(own(ctx), [
      'This install does not run all of ScrutifAI 1.2.0: its settings file names an image of its own ' +
      '(SCRUTIFAI_SERVER_IMAGE=scrutifai-server:join4), so parts of this version may be missing. To go back to the release, ' +
      `delete that line from ${envPath}, then run: npx scrutifai start`,
    ]);
    assert.equal(envOf(ctx).SCRUTIFAI_SERVER_IMAGE, 'scrutifai-server:join4'); // said, not changed
    assert.ok(dockerCalls(ctx).includes('image inspect scrutifai-server:join4'));
    // several settings: still one line, with each setting and its image
    writeFileSync(envPath, `${readFileSync(envPath, 'utf8')}SCRUTIFAI_EGRESS_IMAGE=scrutifai-egress:open-dev\nSCRUTIFAI_DESKTOP_IMAGE=scrutifai-desktop:l1\n`);
    forget(ctx);
    assert.equal(await up(ctx, { port: app.port, signal: ctrlCWhenRunning(ctx), sleep: noSleep }), 0);
    assert.deepEqual(own(ctx), [
      'This install does not run all of ScrutifAI 1.2.0: its settings file names images of its own ' +
      '(SCRUTIFAI_SERVER_IMAGE=scrutifai-server:join4, SCRUTIFAI_EGRESS_IMAGE=scrutifai-egress:open-dev, ' +
      'SCRUTIFAI_DESKTOP_IMAGE=scrutifai-desktop:l1), so parts of this version may be missing. To go back to the release, ' +
      `delete those lines from ${envPath}, then run: npx scrutifai start`,
    ]);
    // the desktop app shows the line too, and it names no command
    forget(ctx);
    assert.equal(await up(ctx, { port: app.port, signal: stopAtEvent(ctx), sleep: noSleep, hostApp: true }), 0);
    assert.equal(own(ctx).length, 1);
    assert.ok(own(ctx)[0].endsWith(`delete those lines from ${envPath}, then press Try again`), own(ctx)[0]);
    assert.ok(!own(ctx)[0].includes('npx'));
    // a setting that names the release's own image is no difference: nothing is said
    writeFileSync(envPath, readFileSync(envPath, 'utf8').split('\n').filter((l) => !/_IMAGE=/.test(l)).join('\n')
      + `SCRUTIFAI_SERVER_IMAGE=${PART.server}\nSCRUTIFAI_DESKTOP_IMAGE=scrutifai-desktop:local\n`);
    forget(ctx);
    assert.equal(await up(ctx, { port: app.port, signal: ctrlCWhenRunning(ctx), sleep: noSleep }), 0);
    assert.deepEqual(own(ctx), []);
  } finally { ctx.cleanup(); await app.close(); }
});

test('a copy from before a release has no release to compare with: a named image is not remarked on', async () => {
  const app = await appServer();
  const ctx = tempCtx({ onPath: ['docker'], run: fakeDocker({}), env: { SCRUTIFAI_REGISTRY: 'none' } });
  try {
    mkdirSync(localDir(ctx), { recursive: true });
    writeFileSync(join(localDir(ctx), '.env'), 'SCRUTIFAI_SERVER_IMAGE=scrutifai-server:join4\n');
    assert.equal(await up(ctx, { port: app.port, certs: certsFolder(ctx), signal: ctrlCWhenRunning(ctx), sleep: noSleep }), 0);
    assert.ok(!text(ctx).includes('of its own'), text(ctx));
  } finally { ctx.cleanup(); await app.close(); }
});

test('M5: the Compose file is written under another name and renamed: no half file, and no second file left', async () => {
  const app = await appServer();
  const ctx = await installed(app);
  try {
    const { path } = OLDER(ctx);
    writeFileSync(`${path}.tmp`, 'what a start that was cut off left');
    assert.equal(await up(ctx, { port: app.port, signal: ctrlCWhenRunning(ctx), sleep: noSleep }), 0);
    assert.equal(readFileSync(path, 'utf8'), readFileSync(REPO_COMPOSE, 'utf8'));
    assert.ok(!existsSync(`${path}.tmp`));
    const source = readFileSync(fileURLToPath(new URL('../src/local.ts', import.meta.url)), 'utf8');
    assert.ok(!/writeFileSync\([^)]*docker-compose\.yml/.test(source), 'only through writeCompose');
  } finally { ctx.cleanup(); await app.close(); }
});

test('M4: --certs takes only a key file with its certificate and a certificate alone: no key, or the two swapped, is refused before anything is copied', async () => {
  const app = await appServer();
  const ctx = tempCtx({ onPath: ['docker'], run: fakeDocker() });
  try {
    const from = join(ctx.cwd, 'given');
    mkdirSync(from, { recursive: true });
    const run = (key: string, cert: string) => {
      writeFileSync(join(from, 'mitmproxy-ca.pem'), key);
      writeFileSync(join(from, 'mitmproxy-ca-cert.pem'), cert);
      forget(ctx);
      return main(['up', '--no-shortcut', '--port', String(app.port), '--certs', from], ctx);
    };
    const line = '--certs: mitmproxy-ca.pem must hold the private key and the certificate, and mitmproxy-ca-cert.pem the certificate alone.';
    for (const [key, cert, why] of [
      [CERT_PEM, CERT_PEM, 'no key in either'],
      [CERT_PEM, KEY_PEM + CERT_PEM, 'the two swapped'],
      [KEY_PEM + CERT_PEM, KEY_PEM + CERT_PEM, 'the key in both'],
    ] as const) {
      assert.equal(await run(key, cert), 1, why);
      assert.ok(text(ctx).includes(line), `${why}: ${text(ctx)}`);
      assert.ok(!existsSync(certsDir(ctx)), `${why}: nothing is copied`);
      assert.ok(!existsSync(join(localDir(ctx), '.env')), `${why}: nothing is written`);
    }
    // so the right pair is still taken afterwards
    writeFileSync(join(from, 'mitmproxy-ca.pem'), KEY_PEM + CERT_PEM);
    writeFileSync(join(from, 'mitmproxy-ca-cert.pem'), CERT_PEM);
    forget(ctx);
    assert.equal(await up(ctx, { port: app.port, certs: from, signal: ctrlCWhenRunning(ctx), sleep: noSleep }), 0);
    assert.equal(readFileSync(join(certsDir(ctx), 'mitmproxy-ca.pem'), 'utf8'), KEY_PEM + CERT_PEM);
  } finally { ctx.cleanup(); await app.close(); }
});

test('round M (RA-7): up --host-app still starts with the programs of the last start when a changed choice cannot be built; a terminal does not', async () => {
  const app = await appServer();
  const docker = fakeDocker();
  let full = false;
  const ctx = tempCtx({ onPath: ['docker'], appWindow: true,
    run: (f, a, o) => (full && a[0] === 'build' ? fail('ERROR: failed to solve: no space left on device') : docker(f, a, o)) });
  try {
    const go = { port: app.port, totalMem: 64 * GB, sleep: noSleep };
    assert.equal(await up(ctx, { ...go, certs: certsFolder(ctx), signal: stopAtEvent(ctx), hostApp: true }), 0);
    const dir = join(ctx.home, '.scrutifai', 'local');
    const first = readApps(dir);
    assert.equal(first.choice, 'basic');
    saveApps(dir, { ...first, choice: 'recommended' }); // as the page Programs saves a choice whose build then fails
    full = true;
    ctx.lines.length = 0;
    ctx.ran.length = 0;
    assert.equal(await up(ctx, { ...go, signal: stopAtEvent(ctx), hostApp: true }), 0);
    const out = text(ctx);
    assert.equal(eventLines(ctx).length, 1, out);
    assert.ok(out.includes('The programs for your computers could not be changed this time, so your computers keep the programs they had. To try again, open Programs in ScrutifAI.'), out);
    assert.ok(!/npx scrutifai|Docker said/.test(out), out);
    assert.ok(dockerCalls(ctx).some((c) => c.endsWith(' up -d')));
    const saved = readApps(dir);
    assert.equal(saved.choice, 'recommended');
    assert.deepEqual(saved.built, first.built);
    // a terminal start says what Docker said and starts nothing, as before
    ctx.lines.length = 0;
    ctx.ran.length = 0;
    assert.equal(await up(ctx, { ...go, signal: ctrlCWhenRunning(ctx) }), 1);
    assert.ok(text(ctx).includes('The programs for your computers could not be set up. Docker said:'));
    assert.ok(!dockerCalls(ctx).some((c) => c.endsWith(' up -d')));
  } finally { ctx.cleanup(); await app.close(); }
});

// -- round N ----------------------------------------------------------------------------------------------------

const COMMANDS = /npx |scrutifai up|scrutifai start|scrutifai update|scrutifai down/;
const WAY_OUT = (n: number) => `To start ScrutifAI without ${n === 1 ? 'it' : 'them'}, open Docker Desktop, go to Containers, delete every entry whose name starts with scrutifai-local-run- (files ${n === 1 ? 'it has' : 'they have'} not saved are lost), then press Try again.`;
const ONE = ['aaa scrutifai-local-run-1'];

test('N5: a computer that starts while a terminal up sets things up is seen at the second look: refused, nothing rewritten', async () => {
  const w: World = {};
  const app = await appServer();
  const ctx = await installed(app, w);
  try {
    const { path, older } = OLDER(ctx);
    // the first look (before anything is written) finds no computer. One starts after it.
    let looks = 0;
    w.onList = () => { if (looks++ >= 1) w.runs = [...ONE]; };
    assert.equal(await up(ctx, { port: app.port, signal: ctrlCWhenRunning(ctx), sleep: noSleep }), 1);
    assert.equal(looks, 2, 'the look before the set-up and the look before the file is written');
    assert.deepEqual(ctx.lines.slice(-2), [
      '1 computer is running. This newer ScrutifAI restarts its parts, and that would end it.',
      'Run this instead. It saves its files first: npx scrutifai update   Nothing was changed.',
    ]);
    assert.equal(readFileSync(path, 'utf8'), older);
    assert.ok(!dockerCalls(ctx).some((c) => c.includes(' up -d') || c.startsWith('rm ')));
    assert.ok(!existsSync(upLock(ctx)));
  } finally { ctx.cleanup(); await app.close(); }
});

test('N1: in the desktop app, computers whose files cannot be saved are not ended: the app starts on the Compose file that is there, and the next start moves over', async () => {
  // the server does not take the sign-in of this command: nothing can be saved
  const w: World = {};
  const app = await appServer();
  const ctx = await installed(app, w);
  try {
    const { path, older } = OLDER(ctx);
    w.runs = [...RUNS];
    // what is true when the parts are started (the test then ends the app, and that end is not looked at here)
    let atStart: { file: string; runs: string[]; removed: boolean } | undefined;
    w.composeUp = () => { atStart = { file: readFileSync(path, 'utf8'), runs: [...(w.runs ?? [])], removed: dockerCalls(ctx).some((c) => c.startsWith('rm ')) }; return ok(); };
    assert.equal(await up(ctx, { port: app.port, signal: stopAtEvent(ctx), sleep: noSleep, hostApp: true }), 0);
    const before = text(ctx).split('ScrutifAI is running on this PC.')[0]!;
    assert.ok(before.includes('2 computers keep running, so ScrutifAI starts as it was before. Stop them in the app, and the newer ScrutifAI comes at the next start.'), text(ctx));
    assert.deepEqual(atStart, { file: older, runs: RUNS, removed: false }, 'started on the file that is there, and no computer was removed');
    assert.ok(!/lost/.test(before), before);
    assert.equal(eventLines(ctx).length, 1, 'the app opens');
    assert.ok(!COMMANDS.test(before), before);
    assert.equal(readFileSync(path, 'utf8'), older);
    // the owner stopped the computers in the app: the next start moves over
    w.runs = [];
    forget(ctx);
    assert.equal(await up(ctx, { port: app.port, signal: stopAtEvent(ctx), sleep: noSleep, hostApp: true }), 0);
    assert.equal(readFileSync(path, 'utf8'), readFileSync(REPO_COMPOSE, 'utf8'));
  } finally { ctx.cleanup(); await app.close(); }
});

test('N1: a save that passes the limit, and a save that works for one computer only: the rest keep running and the Compose file stays', async () => {
  const w: World = {};
  // the app takes the stop, one computer saves and ends, the other is still saving when the wait is over
  const app = await appServer({ signIn: 'ok', teams: [{ id: 't1', live: true }], onStop: () => { w.runs = ['bbb scrutifai-local-run-2']; } });
  const ctx = await installed(app, w);
  try {
    const { path, older } = OLDER(ctx);
    w.runs = [...RUNS];
    let atStart: { file: string; runs: string[]; removed: boolean } | undefined;
    w.composeUp = () => { atStart = { file: readFileSync(path, 'utf8'), runs: [...(w.runs ?? [])], removed: dockerCalls(ctx).some((c) => c.startsWith('rm ')) }; return ok(); };
    assert.equal(await up(ctx, { port: app.port, signal: stopAtEvent(ctx), sleep: noSleep, saveTries: 3, hostApp: true }), 0);
    assert.deepEqual(atStart, { file: older, runs: ['bbb scrutifai-local-run-2'], removed: false });
    const before = text(ctx).split('ScrutifAI is running on this PC.')[0]!;
    assert.ok(before.includes('Saving took too long.'), text(ctx));
    assert.ok(before.includes('The files of 1 computer were saved.'), text(ctx));
    assert.ok(before.includes('1 computer is still saving its files, so ScrutifAI starts as it was before. The newer ScrutifAI comes at the next start.'), text(ctx));
    assert.ok(!/lost/.test(before), before);
    assert.equal(eventLines(ctx).length, 1);
  } finally { ctx.cleanup(); await app.close(); }
});

test('N2: Docker does not say whether computers run and the Compose file differs: up refuses with one line and changes nothing, in a terminal and in the app', async () => {
  const w: World = {};
  const app = await appServer();
  const ctx = await installed(app, w);
  try {
    const { path, older } = OLDER(ctx);
    w.runs = [...RUNS];
    w.listFails = true;
    assert.equal(await up(ctx, { port: app.port, signal: ctrlCWhenRunning(ctx), sleep: noSleep }), 1);
    assert.equal(ctx.lines.at(-1), 'Docker did not say whether computers are running, and this newer ScrutifAI would end them when it restarts its parts. Nothing was changed. Wait a moment, then start ScrutifAI again.');
    assert.equal(readFileSync(path, 'utf8'), older);
    assert.ok(!dockerCalls(ctx).some((c) => c.includes(' up -d') || c.startsWith('rm ')));
    forget(ctx);
    assert.equal(await up(ctx, { port: app.port, signal: stopAtEvent(ctx), sleep: noSleep, hostApp: true }), 1);
    assert.equal(ctx.lines.at(-1), 'Docker did not say whether computers are running, and this newer ScrutifAI would end them when it restarts its parts. Nothing was changed. Wait a moment, then press Try again.');
    assert.equal(readFileSync(path, 'utf8'), older);
    assert.ok(!dockerCalls(ctx).some((c) => c.includes(' up -d') || c.startsWith('rm ')));
    assert.deepEqual(eventLines(ctx), []);
    // the same Compose text: nothing would be restarted, so a Docker that does not say stops nothing
    writeFileSync(path, readFileSync(REPO_COMPOSE, 'utf8'));
    forget(ctx);
    assert.equal(await up(ctx, { port: app.port, signal: ctrlCWhenRunning(ctx), sleep: noSleep }), 0);
    assert.ok(dockerCalls(ctx).some((c) => c.endsWith(' up -d')));
  } finally { ctx.cleanup(); await app.close(); }
});

test('N2: a Compose file that is gone from an install counts as another one: up does not write it while computers run', async () => {
  const w: World = {};
  const app = await appServer();
  const ctx = await installed(app, w);
  try {
    const path = join(localDir(ctx), 'docker-compose.yml');
    rmSync(path);
    w.runs = [...ONE];
    assert.equal(await up(ctx, { port: app.port, signal: ctrlCWhenRunning(ctx), sleep: noSleep }), 1);
    assert.ok(ctx.lines.includes('1 computer is running. This newer ScrutifAI restarts its parts, and that would end it.'), text(ctx));
    assert.ok(!existsSync(path), 'not written');
    assert.ok(!dockerCalls(ctx).some((c) => c.includes(' up -d') || c.startsWith('rm ')));
    // in the app, with a save that cannot be done, there is no file to start on: said, and nothing is ended
    forget(ctx);
    assert.equal(await up(ctx, { port: app.port, signal: stopAtEvent(ctx), sleep: noSleep, hostApp: true }), 1);
    assert.deepEqual(ctx.lines.slice(-2), ['1 computer is still running and its files could not be saved, so ScrutifAI was not restarted and nothing is lost.', WAY_OUT(1)]);
    assert.ok(!existsSync(path));
    assert.ok(!dockerCalls(ctx).some((c) => c.includes(' up -d') || c.startsWith('rm ')));
    assert.deepEqual(w.runs, ONE);
    // no computers: the file is written and the parts start, as on any start
    w.runs = [];
    forget(ctx);
    assert.equal(await up(ctx, { port: app.port, signal: ctrlCWhenRunning(ctx), sleep: noSleep }), 0);
    assert.equal(readFileSync(path, 'utf8'), readFileSync(REPO_COMPOSE, 'utf8'));
  } finally { ctx.cleanup(); await app.close(); }
});

test('N3: Quit while the app\'s up saves computers: the wait ends, nothing is ended, written or started', async () => {
  for (const when of ['during the save', 'as the save ends'] as const) {
    const w: World = {};
    const ac = new AbortController();
    const app = await appServer({ signIn: 'ok', teams: [{ id: 't1', live: true }],
      onStop: () => { if (when === 'as the save ends') { w.runs = []; ac.abort(); } } });
    const ctx = await installed(app, w);
    try {
      const { path, older } = OLDER(ctx);
      w.runs = [...ONE];
      let sleeps = 0;
      const sleep = async () => { sleeps += 1; ac.abort(); };
      assert.equal(await up(ctx, { port: app.port, signal: ac.signal, sleep, hostApp: true }), 0, when);
      assert.equal(ctx.lines.at(-1), 'Stopped. Nothing was started.', `${when}\n${text(ctx)}`);
      assert.ok(!dockerCalls(ctx).some((c) => c.includes(' up -d') || c.startsWith('rm ') || c.endsWith(' down')), when);
      assert.equal(readFileSync(path, 'utf8'), older, when);
      assert.ok(!ctx.lines.includes('Saving took too long.'), when);
      if (when === 'during the save') { assert.equal(sleeps, 1, 'the wait ended at the signal'); assert.deepEqual(w.runs, ONE); }
      assert.deepEqual(eventLines(ctx), []);
    } finally { ctx.cleanup(); await app.close(); }
  }
});

// -- round Q ----------------------------------------------------------------------------------------------------

test('Q1: the start that follows kept computers makes no part anew, and it is not made when the computer starter does not run', async () => {
  const w: World = {};
  const app = await appServer();
  const ctx = await installed(app, w);
  try {
    const { path, older } = OLDER(ctx);
    w.runs = [...RUNS];
    // the parts run: the kept start tells Docker to leave every part that is there as it is
    let ups: string[] = [];
    w.composeUp = () => { ups = dockerCalls(ctx).filter((c) => c.includes(' up -d')); return ok(); };
    assert.equal(await up(ctx, { port: app.port, signal: stopAtEvent(ctx), sleep: noSleep, hostApp: true }), 0);
    assert.equal(ups.length, 1);
    assert.ok(ups[0]!.endsWith(' up -d --no-recreate'), ups[0]);
    const asked = dockerCalls(ctx);
    const look = asked.findIndex((c) => c.startsWith('ps ') && c.includes('name=scrutifai-local-host-agent') && c.includes('status=running'));
    assert.ok(look >= 0 && look < asked.findIndex((c) => c.includes(' up -d')), 'the computer starter is looked at before the start');
    // the computer starter does not run: starting it would remove every computer, so nothing is started
    for (const starter of [false, null] as const) {
      w.runs = [...RUNS];
      w.starterRunning = starter;
      forget(ctx);
      assert.equal(await up(ctx, { port: app.port, signal: stopAtEvent(ctx), sleep: noSleep, hostApp: true }), 1);
      assert.deepEqual(ctx.lines.slice(-2), starter === false ? [
        '2 computers are still running with files that are not saved. The part of ScrutifAI that starts computers is not running, and starting it would end them. So ScrutifAI was not started and nothing was changed.',
        WAY_OUT(2),
      ] : [
        '2 computers are still running with files that are not saved. Docker did not say whether the part of ScrutifAI that starts computers is running, and starting it would end them. So ScrutifAI was not started and nothing was changed.',
        'Wait a moment, then press Try again.',
      ], text(ctx));
      assert.ok(!/keeps? running/.test(text(ctx)), text(ctx));
      assert.ok(!dockerCalls(ctx).some((c) => c.includes(' up -d') || c.startsWith('rm ')));
      assert.deepEqual(w.runs, RUNS);
      assert.equal(readFileSync(path, 'utf8'), older);
      assert.deepEqual(eventLines(ctx), []);
      assert.ok(!COMMANDS.test(text(ctx)), text(ctx));
    }
    // a start that keeps nothing is the plain one
    w.starterRunning = undefined;
    w.runs = [];
    forget(ctx);
    assert.equal(await up(ctx, { port: app.port, signal: stopAtEvent(ctx), sleep: noSleep, hostApp: true }), 0);
    assert.ok(dockerCalls(ctx).some((c) => c.endsWith(' up -d')));
  } finally { ctx.cleanup(); await app.close(); }
});

test('Q2: a kept start that fails names the way out for someone in the app, and says that unsaved files are lost by it', async () => {
  const w: World = {};
  const app = await appServer();
  let closed = false;
  const ctx = await installed(app, w);
  try {
    const { path, older } = OLDER(ctx);
    // Docker cannot start the old parts
    w.runs = [...ONE];
    w.composeUp = fail('Error response from daemon: driver failed programming external connectivity');
    assert.equal(await up(ctx, { port: app.port, signal: stopAtEvent(ctx), sleep: noSleep, hostApp: true }), 1);
    assert.ok(ctx.lines.includes('1 computer keeps running, so ScrutifAI starts as it was before. Stop it in the app, and the newer ScrutifAI comes at the next start.'), text(ctx));
    assert.ok(ctx.lines.includes('Docker could not start ScrutifAI. Docker said:'), text(ctx));
    assert.equal(ctx.lines.at(-1), WAY_OUT(1), text(ctx));
    assert.ok(!dockerCalls(ctx).some((c) => c.startsWith('rm ')));
    assert.deepEqual(w.runs, ONE);
    assert.equal(readFileSync(path, 'utf8'), older);
    assert.ok(!COMMANDS.test(text(ctx)), text(ctx));
    // the old parts start but the old app does not answer, which is also the usual reason nothing can be saved
    w.composeUp = ok();
    w.runs = [...RUNS];
    await app.close();
    closed = true;
    forget(ctx);
    assert.equal(await up(ctx, { port: app.port, signal: stopAtEvent(ctx), sleep: noSleep, healthTries: 2, hostApp: true }), 1);
    assert.ok(ctx.lines.includes('ScrutifAI did not answer, so it cannot save the files of 2 computers.'), text(ctx));
    assert.ok(ctx.lines.includes('ScrutifAI did not start in time.'), text(ctx));
    assert.equal(ctx.lines.at(-1), WAY_OUT(2), text(ctx));
    assert.ok(!dockerCalls(ctx).some((c) => c.startsWith('rm ')));
    assert.equal(readFileSync(path, 'utf8'), older);
    // a start that keeps nothing and fails says no such line
    w.runs = [];
    w.composeUp = fail('Error response from daemon: boom');
    forget(ctx);
    assert.equal(await up(ctx, { port: app.port, signal: stopAtEvent(ctx), sleep: noSleep, hostApp: true }), 1);
    assert.ok(!text(ctx).includes('To start ScrutifAI without'), text(ctx));
  } finally { ctx.cleanup(); if (!closed) await app.close(); }
});

test('Q3: in the app, a list of computers that fails after the first look counts as "cannot tell": nothing is written, ended or started', async () => {
  const w: World = {};
  const app = await appServer({ signIn: 'ok', teams: [{ id: 't1', live: true }] });
  const ctx = await installed(app, w);
  try {
    const { path, older } = OLDER(ctx);
    w.runs = [...RUNS];
    // the look in `bringCompose` works, the next one (inside the save) fails
    let looks = 0;
    w.onList = () => { looks += 1; w.listFails = looks === 2; };
    assert.equal(await up(ctx, { port: app.port, signal: stopAtEvent(ctx), sleep: noSleep, hostApp: true }), 1);
    assert.equal(looks, 2);
    assert.deepEqual(ctx.lines.slice(-2), [
      '2 computers are running. This newer ScrutifAI restarts its parts, so their files are saved first.',
      'Docker did not say whether computers are running, and this newer ScrutifAI would end them when it restarts its parts. Nothing was changed. Wait a moment, then press Try again.',
    ]);
    assert.equal(readFileSync(path, 'utf8'), older);
    assert.ok(!dockerCalls(ctx).some((c) => c.includes(' up -d') || c.startsWith('rm ')));
    assert.deepEqual(app.seen.stops, [], 'no team was asked to stop');
    assert.deepEqual(eventLines(ctx), []);
  } finally { ctx.cleanup(); await app.close(); }
});

test('Q4: up with a new port or number of computers, when Docker does not say whether computers run: refused, nothing changed', async () => {
  const w: World = {};
  const app = await appServer();
  const ctx = await installed(app, w);
  try {
    const envBefore = readFileSync(join(localDir(ctx), '.env'), 'utf8');
    w.runs = [...RUNS];
    w.listFails = true;
    assert.equal(await up(ctx, { port: app.port + 1, signal: ctrlCWhenRunning(ctx), sleep: noSleep }), 1);
    assert.equal(ctx.lines.at(-1), 'Docker did not say whether computers are running, and a new port or a new number of computers restarts ScrutifAI, which would end them. Nothing was changed. Wait a moment, then run this again.');
    forget(ctx);
    assert.equal(await up(ctx, { slots: 1, signal: stopAtEvent(ctx), sleep: noSleep, hostApp: true }), 1);
    assert.equal(ctx.lines.at(-1), 'Docker did not say whether computers are running, and a new port or a new number of computers restarts ScrutifAI, which would end them. Nothing was changed. Wait a moment, then press Try again.');
    assert.equal(readFileSync(join(localDir(ctx), '.env'), 'utf8'), envBefore);
    assert.ok(!dockerCalls(ctx).some((c) => c.includes(' up -d') || c.startsWith('rm ')));
    // the same port and number: nothing is restarted, so a Docker that does not say stops nothing
    forget(ctx);
    assert.equal(await up(ctx, { port: app.port, signal: ctrlCWhenRunning(ctx), sleep: noSleep }), 0);
  } finally { ctx.cleanup(); await app.close(); }
});

// -- graphics card computers (src/graphics.ts) ----------------------------------------------------------------

const cardLines = (ctx: TestCtx) => { const e = envOf(ctx); return [e.SCRUTIFAI_GRAPHICS_CARD, e.SCRUTIFAI_GPU_SLOTS, e.SCRUTIFAI_WSL_GPU]; };
const cardChecks = (ctx: TestCtx) => dockerCalls(ctx).filter((c) => c.startsWith('run ') && c.includes('--gpus'));
const CARD_PC = { kernel: WSL_KERNEL, graphics: ok() };
const CARD_CHECK = 'run --rm --pull never --network none --read-only --cap-drop ALL --security-opt no-new-privileges --user 65534:65534 --gpus all --entrypoint sh scrutifai-server:open-dev -c test -c /dev/dxg';

test('up on a PC that can give a computer a graphics card: one short check before the parts start, then graphics card computers are on', async () => {
  const app = await appServer();
  const w: World = { ...CARD_PC };
  const ctx = tempCtx({ onPath: ['docker'], run: fakeDocker(w) });
  try {
    assert.equal(await up(ctx, { port: app.port, certs: certsFolder(ctx), totalMem: 64 * GB, signal: ctrlCWhenRunning(ctx), sleep: noSleep }), 0);
    assert.deepEqual(cardLines(ctx), ['auto', '1', '1']);
    // the check: a container that is removed when it ends, from a part that is on the PC, with no network, no
    // folder of the PC, no rights and no download
    const calls = dockerCalls(ctx);
    assert.deepEqual(cardChecks(ctx), [CARD_CHECK]);
    assert.ok(calls.indexOf(CARD_CHECK) < calls.findIndex((c) => c.endsWith(' up -d')), 'checked before the parts start');
    assert.ok(calls.indexOf(CARD_CHECK) > calls.findIndex((c) => c === 'image inspect scrutifai-server:open-dev'), 'after the part was found on the PC');
    assert.ok(!calls.some((c) => c.startsWith('pull ')));
    assert.ok(ctx.lines.includes('Graphics card computers are on.'), text(ctx));
    // the next start checks again and changes nothing
    const before = readFileSync(join(localDir(ctx), '.env'), 'utf8');
    forget(ctx);
    assert.equal(await up(ctx, { signal: ctrlCWhenRunning(ctx), sleep: noSleep }), 0);
    assert.equal(cardChecks(ctx).length, 1);
    assert.equal(readFileSync(join(localDir(ctx), '.env'), 'utf8'), before);
    // the card is gone (another driver, another Docker): auto turns them off again, and says why
    w.graphics = fail('could not select device driver');
    forget(ctx);
    assert.equal(await up(ctx, { signal: ctrlCWhenRunning(ctx), sleep: noSleep }), 0);
    assert.deepEqual(cardLines(ctx), ['auto', '0', '1']);
    assert.ok(ctx.lines.includes('Graphics card computers are not possible on this PC. Docker on this PC could not give a computer a graphics card. It works with an NVIDIA card and a current driver.'), text(ctx));
  } finally { ctx.cleanup(); await app.close(); }
});

test('up on a PC whose Docker is not on WSL 2: no check container is started, graphics card computers stay off, and one line says why', async () => {
  const app = await appServer();
  for (const platform of ['win32', 'linux'] as const) {
    const ctx = tempCtx({ platform, onPath: ['docker'], run: fakeDocker({ version: '28.0.1', graphics: ok() }) });
    try {
      assert.equal(await up(ctx, { port: app.port, certs: certsFolder(ctx), totalMem: 64 * GB, signal: ctrlCWhenRunning(ctx), sleep: noSleep }), 0);
      assert.deepEqual(cardLines(ctx), ['auto', undefined, undefined]);
      assert.deepEqual(cardChecks(ctx), []);
      assert.ok(ctx.lines.includes('Graphics card computers are not possible on this PC. They need Windows with Docker Desktop set to use WSL 2.'), text(ctx));
    } finally { ctx.cleanup(); }
  }
  await app.close();
});

test('up --graphics-card: off turns them off on a PC that could, auto turns them on again, and on does not ask the check', async () => {
  const app = await appServer();
  const w: World = { ...CARD_PC };
  const ctx = await installed(app, w);
  try {
    assert.deepEqual(cardLines(ctx), ['auto', '1', '1']);
    assert.equal(await up(ctx, { graphics: 'off', signal: ctrlCWhenRunning(ctx), sleep: noSleep }), 0);
    assert.deepEqual(cardLines(ctx), ['off', '0', '1']);
    assert.ok(ctx.lines.includes('Graphics card computers are off. To turn them on, open Programs in the app.'), text(ctx));
    // the setting stays without the option
    forget(ctx);
    assert.equal(await up(ctx, { signal: ctrlCWhenRunning(ctx), sleep: noSleep }), 0);
    assert.deepEqual(cardLines(ctx), ['off', '0', '1']);
    assert.equal(await up(ctx, { graphics: 'auto', signal: ctrlCWhenRunning(ctx), sleep: noSleep }), 0);
    assert.deepEqual(cardLines(ctx), ['auto', '1', '1']);
    // on: turned on whatever the check says, and the line says that the check did not pass
    w.graphics = fail();
    assert.equal(await up(ctx, { graphics: 'off', signal: ctrlCWhenRunning(ctx), sleep: noSleep }), 0);
    forget(ctx);
    assert.equal(await up(ctx, { graphics: 'on', signal: ctrlCWhenRunning(ctx), sleep: noSleep }), 0);
    assert.deepEqual(cardLines(ctx), ['on', '1', '1']);
    assert.ok(ctx.lines.includes('Graphics card computers are on. This PC did not pass the graphics card check, so a graphics card computer may not work.'), text(ctx));
  } finally { ctx.cleanup(); await app.close(); }
});

test('up with computers running never changes the graphics card lines: the change waits for the next start, and the line says so', async () => {
  const app = await appServer();
  const w: World = {};
  const ctx = await installed(app, w);
  try {
    assert.deepEqual(cardLines(ctx), ['auto', undefined, undefined]);
    // the PC can do it now, but computers of this install are running (left by a window that was closed the hard way)
    Object.assign(w, CARD_PC, { runs: [...RUNS] });
    let atStart = '';
    w.composeUp = () => { atStart = readFileSync(join(localDir(ctx), '.env'), 'utf8'); return ok(); };
    assert.equal(await up(ctx, { signal: ctrlCWhenRunning(ctx), sleep: noSleep }), 0);
    assert.deepEqual([parseEnv(atStart).SCRUTIFAI_GPU_SLOTS, parseEnv(atStart).SCRUTIFAI_WSL_GPU], [undefined, undefined], 'the parts started with the lines as they were');
    assert.deepEqual(cardLines(ctx), ['auto', undefined, undefined]);
    assert.ok(ctx.lines.includes('Graphics card computers turn on the next time ScrutifAI starts. Computers are running now, and this change would end them.'), text(ctx));
    // the same when Docker does not say whether computers run
    Object.assign(w, { runs: [...RUNS], listFails: true });
    forget(ctx);
    assert.equal(await up(ctx, { signal: ctrlCWhenRunning(ctx), sleep: noSleep }), 0);
    assert.deepEqual(cardLines(ctx), ['auto', undefined, undefined]);
    assert.ok(ctx.lines.includes('Graphics card computers turn on the next time ScrutifAI starts. Docker did not say whether computers are running, and this change would end them.'), text(ctx));
    // an option does not get past it either: the setting is saved, the two lines are not
    forget(ctx);
    Object.assign(w, { runs: [...RUNS], listFails: false });
    assert.equal(await up(ctx, { graphics: 'on', signal: ctrlCWhenRunning(ctx), sleep: noSleep }), 0);
    assert.deepEqual(cardLines(ctx), ['on', undefined, undefined]);
    // the next start, with no computer running, makes the change
    Object.assign(w, { runs: [] });
    forget(ctx);
    assert.equal(await up(ctx, { graphics: 'auto', signal: ctrlCWhenRunning(ctx), sleep: noSleep }), 0);
    assert.deepEqual(cardLines(ctx), ['auto', '1', '1']);
    assert.ok(ctx.lines.includes('Graphics card computers are on.'), text(ctx));
  } finally { ctx.cleanup(); await app.close(); }
});

test('up --host-app says the graphics card line too, and it names no command', async () => {
  const app = await appServer();
  const ctx = tempCtx({ onPath: ['docker'], run: fakeDocker({ ...CARD_PC }), appWindow: true });
  try {
    assert.equal(await up(ctx, { port: app.port, certs: certsFolder(ctx), totalMem: 64 * GB, signal: stopAtEvent(ctx), sleep: noSleep, hostApp: true }), 0);
    assert.deepEqual(cardLines(ctx), ['auto', '1', '1']);
    assert.ok(ctx.lines.includes('Graphics card computers are on.'), text(ctx));
    assert.ok(!COMMANDS.test(text(ctx)), text(ctx));
  } finally { ctx.cleanup(); await app.close(); }
});

test('a start that keeps computers running never changes the graphics card lines, even when those computers end while it starts', async () => {
  const w: World = {};
  const app = await appServer();
  const ctx = await installed(app, w);
  try {
    // a newer copy with computers whose files cannot be saved: the app keeps them and makes no part anew
    OLDER(ctx);
    Object.assign(w, { kernel: WSL_KERNEL, runs: [...RUNS] });
    // the kept computers end just as the check runs. The computer starter is not made anew, so it still runs with
    // the lines it was started with, and the file must go on saying the same
    Object.defineProperty(w, 'graphics', { configurable: true, get: () => { w.runs = []; return ok(); } });
    assert.equal(await up(ctx, { port: app.port, signal: stopAtEvent(ctx), sleep: noSleep, hostApp: true }), 0);
    assert.ok(dockerCalls(ctx).some((c) => c.endsWith(' up -d --no-recreate')), text(ctx));
    assert.deepEqual(w.runs, []);
    assert.deepEqual(cardLines(ctx), ['auto', undefined, undefined]);
    assert.ok(ctx.lines.includes('Graphics card computers turn on the next time ScrutifAI starts. Computers are running now, and this change would end them.'), text(ctx));
    // the next start keeps nothing, makes the parts anew and makes the change
    forget(ctx);
    assert.equal(await up(ctx, { port: app.port, signal: stopAtEvent(ctx), sleep: noSleep, hostApp: true }), 0);
    assert.ok(!dockerCalls(ctx).some((c) => c.endsWith(' up -d --no-recreate')), text(ctx));
    assert.deepEqual(cardLines(ctx), ['auto', '1', '1']);
  } finally { ctx.cleanup(); await app.close(); }
});

test('update brings the graphics card lines in line with the setting: its computers are ended first, so nothing is in the way', async () => {
  const app = await appServer();
  const w: World = {};
  const ctx = await installed(app, w);
  try {
    Object.assign(w, CARD_PC);
    let atStart = '';
    w.composeUp = () => { atStart = readFileSync(join(localDir(ctx), '.env'), 'utf8'); return ok(); };
    assert.equal(await update(ctx, { sleep: noSleep }), 0);
    assert.equal(parseEnv(atStart).SCRUTIFAI_GPU_SLOTS, '1', 'written before the parts are made anew');
    assert.deepEqual(cardLines(ctx), ['auto', '1', '1']);
    assert.ok(ctx.lines.includes('Graphics card computers are on.'), text(ctx));
  } finally { ctx.cleanup(); await app.close(); }
});

test('the scrutifai command: --graphics-card takes auto, on or off and nothing else, is in the help, and is a change another window refuses', async () => {
  const app = await appServer();
  const ctx = await installed(app, { ...CARD_PC });
  try {
    assert.equal(await main(['up', '--graphics-card', 'maybe'], ctx), 1);
    assert.deepEqual(ctx.lines, ['Error: --graphics-card is one of: auto, on, off']);
    assert.deepEqual(dockerCalls(ctx), []);
    forget(ctx);
    assert.equal(await main(['up', '--graphics-card', 'OFF', '--no-shortcut'], ctx, { signal: ctrlCWhenRunning(ctx) }), 0);
    assert.deepEqual(cardLines(ctx), ['off', '0', '1']);
    forget(ctx);
    assert.equal(await main(['--help'], ctx), 0);
    assert.match(text(ctx), /--graphics-card <auto\|on\|off>/);
    // --gpu stays the team command's own option: `up` does not read it as this setting
    assert.match(text(ctx), /--gpu {2,}With --workers/);
    // while another window runs this install, the option changes nothing and the start fails, as --port does
    writeFileSync(upLock(ctx), String(process.ppid));
    forget(ctx);
    assert.equal(await up(ctx, { graphics: 'auto', signal: ctrlCWhenRunning(ctx), sleep: noSleep }), 1);
    assert.deepEqual(cardLines(ctx), ['off', '0', '1']);
    assert.match(text(ctx), /already open in another window/);
  } finally { ctx.cleanup(); await app.close(); }
});
