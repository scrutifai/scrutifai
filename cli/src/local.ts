// ScrutifAI on this PC: `scrutifai up`, `down`, `update`, `open` and the local part of `status` (docs/install.md).
//
// The install lives in ~/.scrutifai/local: a copy of the Compose file (deploy/open/docker-compose.yml, carried in the
// package as compose/docker-compose.yml), a .env with the install's secrets and settings, certs/ with this PC's own
// proxy certificate (cert.ts makes it at the first start), and apps.json with the programs the owner chose for the
// computers (image.ts builds this PC's own desktop image from them). Docker holds the database and the saved files in
// volumes. Everything goes through `docker compose`, so this works the same on Windows and Linux.
//
// A computer keeps its work in memory until the app stops it: only then is its output folder saved. So before the
// services go down, this asks the app to stop every running computer the way the Stop button does, and waits until
// Docker shows none of them (the host agent removes a computer after its files are saved).
import { createHmac, randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { totalmem, uptime } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { CERT_FILES, certPair, certsBelong, certState, makeCertificate, MIXED, NOT_A_PAIR } from './cert.ts';
import { loadLocalPlace, saveLocalPlace, scrutifaiDir, upLock } from './config.ts';
import { badName, dk, IMAGE_NAME, lastLines, makePrivate } from './docker.ts';
import { DOCKER_URL, offerDockerDesktop, startDockerDesktop, tellApp, type DockerHelp } from './docker_desktop.ts';
import { downloadParts } from './download.ts';
import type { Ctx } from './env.ts';
import { checkGraphics, graphicsChange, GRAPHICS_KEY, graphicsLine, graphicsMode, graphicsState, lastCheck, rememberCheck,
  SET_SAY, SLOTS_KEY, WSL_KEY, type GraphicsCheck, type GraphicsMode, type GraphicsState } from './graphics.ts';
import { runHelper, samePc } from './helper.ts';
import { holdLock, LOCK_STALE_MINUTES } from './lock.ts';
import { ensureImage, LOCAL_IMAGE } from './image.ts';
import { endAgentsOf, type EndOptions } from './launcher.ts';
import type { Choice } from './packs.ts';
import { PKG_ROOT } from './paths.ts';
import { BUILT_HERE, partName as nameOf, PARTS as RELEASE_PARTS, releaseOf, type Release } from './release.ts';
import { makeShortcut, type ShortcutOptions } from './shortcut.ts';

export { DOCKER_URL };

/** The same defaults as deploy/open/docker-compose.yml (test/local.test.ts checks they agree). */
export const DEFAULTS = {
  project: 'scrutifai-local',
  port: 8642,
  serverImage: 'scrutifai-server:open-dev',
  egressImage: 'scrutifai-egress:open-dev',
  /** This PC's own image, built from the programs its owner chose (image.ts). */
  desktopImage: LOCAL_IMAGE,
  /** The Compose service name other containers call the server by. The server refuses any other Host. */
  allowedHosts: 'server',
} as const;

const COMPOSE_SOURCE = join(PKG_ROOT, 'compose', 'docker-compose.yml');
/** The lines of an install's settings file that name an image. Each reaches a Docker command of this file. */
const NAME_SETTINGS = ['SCRUTIFAI_SERVER_IMAGE', 'SCRUTIFAI_HOST_AGENT_IMAGE', 'SCRUTIFAI_EGRESS_IMAGE', 'SCRUTIFAI_DESKTOP_IMAGE', 'SCRUTIFAI_DESKTOP_BASE_IMAGE'] as const;
/** The setting of an install's .env that names a part itself. A part named there is the install's own: it is used
 *  as it is and never downloaded. */
const PART_SETTING = { server: 'SCRUTIFAI_SERVER_IMAGE', egress: 'SCRUTIFAI_EGRESS_IMAGE', base: 'SCRUTIFAI_DESKTOP_BASE_IMAGE' } as const;

/** The Compose file of an install. Its defaults name the parts built on the PC. With a release to download from
 *  they name the release's parts instead: the names live here and not in .env, so a name a person writes in .env
 *  still wins, and an install made by an earlier version takes the new names at its next start. */
function composeText(release: Release): string {
  let text = readFileSync(COMPOSE_SOURCE, 'utf8');
  if (!release.registry) return text;
  for (const part of ['server', 'egress'] as const) {
    const from = `:-${BUILT_HERE[part]}}`;
    if (!text.includes(from)) throw new Error('This copy of ScrutifAI has a Compose file it does not know. Install ScrutifAI again.');
    text = text.replaceAll(from, `:-${nameOf(release, part)}}`);
  }
  return text;
}

/** The Compose text this copy writes for an install, and how the file on disk stands against it. `differs`: there is
 *  a file and it is another text (an older or newer copy wrote it, or another place to download from is set). Docker
 *  then makes the parts anew at the next start, and the part that starts computers ends every running one. An
 *  install (its settings file is there) whose Compose file is gone counts the same: nothing says what its parts
 *  were started from. */
function composeOf(ctx: Ctx, dir: string): { path: string; text: string; there: boolean; differs: boolean } {
  const path = join(dir, 'docker-compose.yml');
  const text = composeText(releaseOf(ctx.env));
  let onDisk: string | null = null;
  try { onDisk = readFileSync(path, 'utf8'); } catch { /* no file yet */ }
  return { path, text, there: onDisk !== null, differs: onDisk !== null ? onDisk !== text : existsSync(join(dir, '.env')) };
}

/** Under another name first, then renamed, as the settings file: a stop in the middle never leaves a cut file. */
function writeCompose(c: { path: string; text: string }): void {
  const tmp = `${c.path}.tmp`;
  writeFileSync(tmp, c.text);
  renameSync(tmp, c.path);
}
const SECRETS = ['SCRUTIFAI_DB_PASSWORD', 'SCRUTIFAI_LOCAL_TOKEN', 'SCRUTIFAI_HOST_TOKEN', 'SCRUTIFAI_FILE_LINK_SECRET'];
/** The Compose volumes of an install: the database, the saved files, the proxy's log and its list of harmful
 *  packages, snapshots on their way. */
const VOLUMES = ['db', 'files', 'egress-logs', 'egress-data', 'snapshot-spool'];
const GB = 2 ** 30;
const SYSTEM_GB = 4;
const COMPUTER_GB = 3;
const CODE_SECONDS = 300;

/** Computers at once for this much memory: 3 GB each after leaving 4 GB for the system, at least 1 (spec I7). */
export function slotsForMemory(bytes: number): number {
  return Math.max(1, Math.floor((bytes / GB - SYSTEM_GB) / COMPUTER_GB));
}

export function localDir(ctx: Ctx): string { return join(scrutifaiDir(ctx), 'local'); }

/** The code of a sign-in link (contract C2): `<exp>.<nonce>.<sig>`. It works once, until `exp` (5 minutes on).
 * `sig` is the HMAC-SHA256 of `scrutifai-local-sign-in:<exp>.<nonce>` with the install's local token as the key, so
 * the token itself is never in a link, a browser's history or a command line. */
export function signInCode(token: string, nowSeconds: number, nonce: string): string {
  const exp = Math.floor(nowSeconds) + CODE_SECONDS;
  const sig = createHmac('sha256', Buffer.from(token, 'utf8')).update(`scrutifai-local-sign-in:${exp}.${nonce}`, 'ascii').digest('hex');
  return `${exp}.${nonce}.${sig}`;
}

/** A fresh sign-in link. Make one for each use: a code works once. `serverNow` is the server's clock in seconds
 * (`codeClock`), or undefined for this PC's clock. The server checks the code's time against its own clock, and
 * Docker's clock can be away from this PC's (Docker Desktop falls behind after the PC sleeps). */
function signInLink(i: Install, serverNow: number | undefined): string {
  return `${i.url}/auth/local?code=${signInCode(i.token, serverNow ?? Date.now() / 1000, randomBytes(16).toString('hex'))}`;
}

/** NAME=value lines. Comments and blank lines are skipped. */
export function parseEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    const eq = line.indexOf('=');
    if (!line || line.startsWith('#') || eq < 1) continue;
    out[line.slice(0, eq).trim()] = line.slice(eq + 1).trim().replace(/^(["'])(.*)\1$/, '$2');
  }
  return out;
}

const ENV_HEADER = [
  '# The settings of ScrutifAI on this PC. Made by: npx scrutifai start',
  '# Keep this file private: whoever has SCRUTIFAI_LOCAL_TOKEN can sign in to this install.',
  '# You may change SCRUTIFAI_PORT and SCRUTIFAI_SLOTS (computers at once). Then run: npx scrutifai start',
  '# SCRUTIFAI_WEB_URL is set from SCRUTIFAI_PORT each time.',
  '# SCRUTIFAI_GRAPHICS_CARD is auto, on or off: change it on the Programs page of the app. SCRUTIFAI_GPU_SLOTS and',
  '# SCRUTIFAI_WSL_GPU are worked out from it at each start.',
];
const ENV_ORDER = ['SCRUTIFAI_PROJECT', 'SCRUTIFAI_PORT', 'SCRUTIFAI_WEB_URL', 'SCRUTIFAI_ALLOWED_HOSTS', 'SCRUTIFAI_SLOTS',
  GRAPHICS_KEY, SLOTS_KEY, WSL_KEY, 'SCRUTIFAI_DESKTOP_IMAGE', 'SCRUTIFAI_RUN_LABEL', ...SECRETS];

function formatEnv(env: Record<string, string>): string {
  const keys = [...ENV_ORDER.filter((k) => k in env), ...Object.keys(env).filter((k) => !ENV_ORDER.includes(k))];
  return [...ENV_HEADER, '', ...keys.map((k) => `${k}=${env[k]}`), ''].join('\n');
}

export interface Install {
  dir: string; envPath: string; composePath: string; env: Record<string, string>;
  project: string; label: string; port: number; slots: number; url: string; token: string;
}

function describe(dir: string, env: Record<string, string>): Install {
  const project = env.SCRUTIFAI_PROJECT || DEFAULTS.project;
  const port = Number(env.SCRUTIFAI_PORT) || DEFAULTS.port;
  return {
    dir, envPath: join(dir, '.env'), composePath: join(dir, 'docker-compose.yml'), env, project, port,
    label: env.SCRUTIFAI_RUN_LABEL || 'scrutifai.local.run',
    slots: Number(env.SCRUTIFAI_SLOTS) || 1,
    url: `http://127.0.0.1:${port}`,
    token: env.SCRUTIFAI_LOCAL_TOKEN ?? '',
  };
}

/** The install on this PC, or null when `up` never ran here. */
export function readInstall(ctx: Ctx): Install | null {
  const dir = localDir(ctx);
  const envPath = join(dir, '.env');
  if (!existsSync(envPath)) return null;
  return describe(dir, parseEnv(readFileSync(envPath, 'utf8')));
}

const computers = (n: number) => `${n} computer${n === 1 ? '' : 's'}`;

export interface StopOptions {
  /** Do not ask before ending computers whose files could not be saved. */
  force?: boolean;
  /** Ask a yes/no question. null: there is nobody to ask (no terminal). Tests pass their own. */
  ask?: (question: string) => Promise<boolean | null>;
  /** Tests: the wait between two looks, and how many looks at the computers before saving counts as too slow. */
  sleep?: (ms: number) => Promise<void>; saveTries?: number;
  /** Tests: how the agents of this PC's teams are ended (launcher.ts EndOptions). */
  agents?: EndOptions;
  /** Started by the ScrutifAI desktop app (--host-app): open nothing, hand the link to the app (`linkForApp`), and
   *  name no terminal command in any sentence. */
  hostApp?: boolean;
}

export interface UpOptions extends StopOptions {
  port?: number; slots?: number; certs?: string; signal?: AbortSignal;
  /** Graphics card computers (--graphics-card): auto, on or off (graphics.ts). Without it the setting stays. */
  graphics?: GraphicsMode;
  /** The programs the computers have (--apps): Recommended, Basic, or names. Without it the first start asks when
   *  there is a terminal, and takes Recommended when there is none. */
  apps?: Choice;
  /** Tests: the PC's memory in bytes, and how many health checks before giving up. */
  totalMem?: number; healthTries?: number;
  /** Tests: how many looks at Docker after Docker Desktop was started, and whether a file is there (docker_desktop.ts). */
  dockerTries?: number; fileThere?: (path: string) => boolean;
  /** Open ScrutifAI in a browser tab, not in a window of its own (--browser). */
  browser?: boolean;
  /** Make the desktop and menu icon after the first good start (shortcut.ts). The command passes its own entry file;
   *  without this (and with --no-shortcut) no icon is made. */
  shortcut?: ShortcutOptions;
}

/** Show a sign-in link: in ScrutifAI's own window when this PC has a program for one, otherwise in the browser.
 *  `browser`: the user asked for the browser tab. Returns which one it was. */
async function show(ctx: Ctx, link: string, browser?: boolean): Promise<'window' | 'browser'> {
  if (browser) { ctx.openUrl(link); return 'browser'; }
  return await ctx.openApp(link);
}
const whereOf = (how: 'window' | 'browser') => (how === 'window' ? 'its own window' : 'your browser');

/** For the ScrutifAI desktop app (--host-app), which shows the app in its own window: the sign-in link as one line
 *  of JSON on standard output, `{"event":"open","url":"<link>"}`. Nothing is opened, and no other line names the
 *  link: the app keeps every line but this one in a log. `attached`: ScrutifAI was already running, started from a
 *  terminal, so it is not the app's to stop.
 *  `key`: this command also prints text it did not write (Docker's last lines, a server's error). So the app puts a
 *  random value in this command's environment (SCRUTIFAI_HOST_APP_KEY), the line gives it back, and the app drops
 *  every event line without it. The value is written nowhere else, and no program this command starts gets it
 *  (env.ts childEnv, docker.ts dk). A value that is not plain letters, digits, - and _ is left out. */
function linkForApp(ctx: Ctx, link: string, attached = false): void {
  const given = ctx.env.SCRUTIFAI_HOST_APP_KEY;
  const key = given !== undefined && /^[A-Za-z0-9_-]{16,128}$/.test(given) ? { key: given } : {};
  ctx.out(JSON.stringify(attached ? { event: 'open', url: link, attached: true, ...key } : { event: 'open', url: link, ...key }));
}

// What to do next, for someone in the ScrutifAI desktop app (--host-app). Nobody there is at a terminal, so no
// sentence names a command: the app's start screen has the buttons Try again and Quit, and what only Docker can show
// or stop is found in Docker Desktop.
const APP_AGAIN = 'press Try again';
const appLook = (container: string) => `To see what went wrong, open Docker Desktop, go to Containers and click ${container}.`;
const appStop = (i: Install) => `open Docker Desktop, go to Containers and press Stop on ${i.project}.`;

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Write the settings file. Under another name first, then renamed: a crash never leaves a half-written file with
 *  the secrets gone. */
async function saveEnv(ctx: Ctx, envPath: string, env: Record<string, string>): Promise<void> {
  const tmp = `${envPath}.tmp`;
  writeFileSync(tmp, formatEnv(env), { encoding: 'utf8', mode: 0o600 });
  await makePrivate(ctx, tmp, envPath);
  renameSync(tmp, envPath);
}

/** Write (or bring up to date) ~/.scrutifai/local. Secrets and settings already there are kept, keys a newer version
 * needs are added. null (after saying why) when a new database password would be made over an old database. */
async function writeInstall(ctx: Ctx, docker: string, o: UpOptions, dockerMem: number | undefined): Promise<Install | null> {
  const dir = localDir(ctx);
  const envPath = join(dir, '.env');
  const had = existsSync(envPath);
  const env = had ? parseEnv(readFileSync(envPath, 'utf8')) : {};
  const compose = composeOf(ctx, dir); // before anything is written: a wrong setting changes nothing
  // --certs: both files are looked at before either is copied, and this PC's own certificate is never replaced
  // without a word (its computers trust it, and its programs were built with it).
  const certsTo = join(dir, 'certs');
  let copyCerts = false;
  if (o.certs) {
    const from = o.certs;
    for (const f of CERT_FILES) if (!existsSync(join(from, f))) throw new Error(`--certs: ${join(from, f)} is not there`);
    // a pair with no key in it, or the two swapped, would be copied and then stop the proxy or the build
    if (!certPair(from)) throw new Error(`--certs: ${NOT_A_PAIR}`);
    if (!certsBelong(from)) throw new Error(`--certs: ${MIXED}`);
    const same = CERT_FILES.every((f) => existsSync(join(certsTo, f)) && readFileSync(join(certsTo, f)).equals(readFileSync(join(from, f))));
    if (!same && certState(certsTo) !== 'none') {
      throw new Error(`--certs: this PC already has certificate files, in ${certsTo}. Its computers trust those. To replace them on purpose, stop ScrutifAI, delete that folder, then run this again.`);
    }
    copyCerts = !same;
  }
  const named = ctx.env.SCRUTIFAI_LOCAL_PROJECT; // a developer's second install on the same Docker
  if (named && !/^[a-z0-9][a-z0-9_-]*$/.test(named)) throw new Error('SCRUTIFAI_LOCAL_PROJECT: lower-case letters, digits, - and _ only');
  env.SCRUTIFAI_PROJECT ||= named || DEFAULTS.project;
  const project = env.SCRUTIFAI_PROJECT;
  // Postgres keeps the password its database was made with. A new one would lock the server out of the old data.
  if (!env.SCRUTIFAI_DB_PASSWORD && (await dk(ctx, docker, ['volume', 'inspect', `${project}_db`])).code === 0) {
    ctx.out(had
      ? 'A ScrutifAI database from before is still on this PC, but its settings file has lost the database password:'
      : 'A ScrutifAI database from before is still on this PC, but its settings file is gone:');
    ctx.out(`  ${envPath}`);
    ctx.out('A new password would not open that database, so nothing was changed and nothing was started.');
    if (o.hostApp) {
      ctx.out(`If you have a copy of that file, put it back and ${APP_AGAIN}.`);
      ctx.out('Or start fresh. In Docker Desktop, open Volumes and delete these. This deletes the old database and its saved files for good:');
      ctx.out(`  ${VOLUMES.map((v) => `${project}_${v}`).join(', ')}`);
      return null;
    }
    ctx.out('If you have a copy of that file, put it back and run this again: npx scrutifai start');
    ctx.out('Or start fresh. This deletes the old database and its saved files for good:');
    ctx.out(`  docker volume rm ${VOLUMES.map((v) => `${project}_${v}`).join(' ')}`);
    return null;
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  env.SCRUTIFAI_RUN_LABEL ||= `${project.replace(/[-_]+/g, '.')}.run`;
  if (o.port !== undefined) env.SCRUTIFAI_PORT = String(o.port);
  env.SCRUTIFAI_PORT ||= String(DEFAULTS.port);
  // The address the owner opens. It follows the port, so it is set every time.
  env.SCRUTIFAI_WEB_URL = `http://127.0.0.1:${env.SCRUTIFAI_PORT}`;
  env.SCRUTIFAI_ALLOWED_HOSTS ||= DEFAULTS.allowedHosts;
  if (o.slots !== undefined) env.SCRUTIFAI_SLOTS = String(o.slots);
  // Computers run inside Docker, so Docker's memory counts when it is less than the PC's (Docker Desktop).
  env.SCRUTIFAI_SLOTS ||= String(slotsForMemory(Math.min(o.totalMem ?? totalmem(), dockerMem ?? Infinity)));
  // Graphics card computers: the setting as a line of its own. A file from before it, with graphics card computers
  // turned on by hand, gets `on`, and its two values stay as they are (graphics.ts). The values the part that starts
  // computers reads are worked out just before the parts start (`applyGraphics`), never here.
  env[GRAPHICS_KEY] = o.graphics ?? graphicsMode(env);
  // An install whose settings name another image keeps it (a developer's own image). --apps changes it to this
  // PC's own image only after that image is built (preflight).
  env.SCRUTIFAI_DESKTOP_IMAGE ||= DEFAULTS.desktopImage;
  for (const k of SECRETS) env[k] ||= randomBytes(32).toString('hex'); // 64 characters each
  await saveEnv(ctx, envPath, env);
  // A first start gets its Compose file here. One that is there stays as it is until the parts are started
  // (`bringCompose`): a start that fails before that leaves the install as it was.
  if (!compose.there && !compose.differs) writeCompose(compose);
  if (o.certs && copyCerts) {
    mkdirSync(certsTo, { recursive: true, mode: 0o700 });
    for (const f of CERT_FILES) copyFileSync(join(o.certs, f), join(certsTo, f));
    await makePrivate(ctx, join(certsTo, CERT_FILES[0]!));
  }
  return describe(dir, env);
}

/** The docker command when Docker is installed and running, with the memory Docker has. Says what is wrong otherwise.
 *  `again`: the command to run again then. `hostApp`: the person is in the desktop app, which has a button for that.
 *  `help`: only `start` passes it. On Windows it then starts a Docker Desktop that is not running and waits for it,
 *  and offers to install one that is missing (docker_desktop.ts). The other commands only say what is wrong. When
 *  the person stops it with Ctrl+C (`signal`), null comes back and nothing more is said. */
export async function dockerReady(ctx: Ctx, again: string, o: { hostApp?: boolean; help?: boolean } & Omit<DockerHelp, 'again' | 'hostApp'> = {}): Promise<{ docker: string; mem?: number; old: boolean } | null> {
  const desktop = ctx.platform !== 'linux';
  const then = o.hostApp ? `Then ${APP_AGAIN}.` : `Then run this again: ${again}`;
  const helps = o.help === true && ctx.platform === 'win32';
  const help: DockerHelp = { again, hostApp: o.hostApp, signal: o.signal, sleep: o.sleep, dockerTries: o.dockerTries, fileThere: o.fileThere };
  const docker = ctx.which('docker');
  if (!docker) {
    ctx.out('ScrutifAI runs its computers in Docker, and Docker is not installed on this PC.');
    // The desktop app has a button for the install. At a terminal the person is asked. With nobody to ask, the
    // lines below, as before.
    if (helps && o.hostApp) { tellApp(ctx, help); return null; }
    if (helps && (await offerDockerDesktop(ctx, help)) !== 'nobody') return null;
    ctx.out(`Install ${desktop ? 'Docker Desktop' : 'Docker Engine'} from: ${DOCKER_URL}`);
    ctx.out(then);
    return null;
  }
  const INFO = ['info', '--format', '{{.MemTotal}} {{.ServerVersion}}'];
  let info = await dk(ctx, docker, INFO);
  if (info.code !== 0 && helps) {
    ctx.out('Docker is installed, but it is not running.');
    const answer = await startDockerDesktop(ctx, docker, INFO, then, help);
    if (!answer) return null;
    info = answer;
  }
  if (info.code !== 0) {
    ctx.out('Docker is installed, but it is not running.');
    ctx.out(desktop
      ? 'Start Docker Desktop and wait until it says it is running.'
      : 'Start it with: sudo systemctl start docker   (your user also needs to be in the "docker" group)');
    ctx.out(`${then}   Help: ${DOCKER_URL}`);
    return null;
  }
  if ((await dk(ctx, docker, ['compose', 'version'])).code !== 0) {
    ctx.out('Docker is running, but its Compose part is missing.');
    ctx.out('Install it from: https://docs.docker.com/compose/install/');
    ctx.out(then);
    return null;
  }
  const [memText, version] = info.stdout.trim().split(/\s+/);
  const mem = Number(memText);
  // Docker Engine before 28 let a machine on the same network reach a port published on 127.0.0.1 (moby#45610).
  const old = !desktop && Number.parseInt(version ?? '', 10) < 28;
  return { docker, mem: Number.isFinite(mem) && mem > 0 ? mem : undefined, old };
}

function composeArgs(i: Install, ...rest: string[]): string[] {
  return ['compose', '-p', i.project, '--env-file', i.envPath, '-f', i.composePath, ...rest];
}

interface Owned { id: string; name: string }

/** This install's computers (or their networks): its label and its own name prefix. null when Docker did not say. */
async function listOwn(ctx: Ctx, docker: string, i: Install, what: 'run' | 'runnet'): Promise<Owned[] | null> {
  const args = what === 'run'
    ? ['ps', '-a', '--filter', `label=${i.label}`, '--format', '{{.ID}} {{.Names}}']
    : ['network', 'ls', '--filter', `label=${i.label}`, '--format', '{{.ID}} {{.Name}}'];
  const r = await dk(ctx, docker, args);
  if (r.code !== 0) return null;
  return r.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
    .map((l) => { const [id, name] = l.split(/\s+/, 2); return { id: id!, name: name ?? '' }; })
    .filter((x) => x.name.startsWith(`${i.project}-${what}-`));
}

// -- the window of `up`, and Ctrl+C --------------------------------------------------------------------------

export type Phase = 'idle' | 'starting' | 'helping' | 'stopping' | 'busy';
let phase: Phase = 'idle';

/** What this module is doing now, for the Ctrl+C handler of the command (index.ts). */
export function localPhase(): Phase { return phase; }

/** What one more Ctrl+C does, after `earlier` presses. The first always asks the command to stop (the caller aborts
 * its signal). A start or a stop under way is never cut short by the next ones: half-stopped services would stay up
 * while the owner believes they are down. Many presses still end the command, for a stop that hangs. */
export function interruptAction(now: Phase, earlier: number): { say?: string; exit?: boolean } {
  if (now === 'idle') return earlier ? { exit: true } : {};
  if (now === 'helping' && !earlier) return {};
  if (earlier >= 4) {
    return { exit: true, say: now === 'busy'
      ? 'Stopped waiting. See how ScrutifAI is with: npx scrutifai status'
      : 'Stopped waiting. If ScrutifAI is still running, stop it with: npx scrutifai down' };
  }
  if (now === 'starting' && !earlier) return { say: 'Stopping as soon as the start has finished, please wait.' };
  return { say: now === 'busy' ? 'Still working, please wait.' : 'Still stopping, please wait.' };
}

/** True while another `scrutifai up` window is open for this install (its process id is in the lock file). */
function otherWindow(ctx: Ctx): boolean {
  const path = upLock(ctx);
  let pid: number;
  let written: number;
  try { pid = Number(readFileSync(path, 'utf8').trim()); written = statSync(path).mtimeMs; } catch { return false; }
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false;
  // Written before this PC last started: that window is gone, whichever program has its process id now.
  if (written < Date.now() - uptime() * 1000) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
}

/** Ask on the terminal. null when there is no terminal to ask on. Ctrl+C at the question is a no. */
function askYes(question: string): Promise<boolean | null> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return Promise.resolve(null);
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    rl.on('SIGINT', () => rl.close());
    rl.on('close', () => resolve(false)); // only counts when no answer came first
    rl.question(question, (a) => { resolve(/^y(es)?$/i.test(a.trim())); rl.close(); });
  });
}

const CLOCK_GAP_SECONDS = 24 * 3600;
const RECENT_STOP_SECONDS = 10 * 60;

/** The clock a sign-in code is timed by: the server's time `now` (the Date header of its health answer), or
 * undefined for this PC's clock. Whoever answers on the port must not choose when a signed code works, so the
 * server's time counts only when Docker shows this install's server container running (then the port is Docker's
 * and the answer is the server's), and only within 24 hours of this PC's clock: Docker's clock falls hours behind
 * after a sleep, never years ahead. */
async function codeClock(ctx: Ctx, i: Install, now: number | undefined): Promise<number | undefined> {
  if (now === undefined || Math.abs(now - Date.now() / 1000) > CLOCK_GAP_SECONDS) return undefined;
  const docker = ctx.which('docker');
  if (!docker) return undefined;
  const name = containerOf(i, 'server');
  const ps = await dk(ctx, docker, ['ps', '--filter', `name=${name}`, '--filter', 'status=running', '--format', '{{.Names}}']);
  return ps.code === 0 && ps.stdout.split(/\r?\n/).some((l) => l.trim() === name) ? now : undefined;
}

/** A time the API wrote (Python's isoformat: six digits of a second, +00:00 or no zone for UTC), in seconds. */
function apiTime(text: string | null | undefined): number | undefined {
  if (!text) return undefined;
  const t = text.replace(/(\.\d{3})\d+/, '$1');
  const ms = Date.parse(/(Z|[+-]\d\d:?\d\d)$/i.test(t) ? t : `${t}Z`);
  return Number.isFinite(ms) ? ms / 1000 : undefined;
}

// -- stopping the computers so that their files are saved -------------------------------------------------------

/** A session of the install's owner: the cookie the sign-in link sets (contract C2). */
async function appSession(ctx: Ctx, i: Install): Promise<{ cookie?: string; why?: 'no-answer' | 'refused' }> {
  const h = await health(i);
  if (!h.answered) return { why: 'no-answer' };
  const link = signInLink(i, await codeClock(ctx, i, h.now));
  let res: Response;
  try {
    res = await fetch(link, { redirect: 'manual', signal: AbortSignal.timeout(10_000) });
  } catch { return { why: 'no-answer' }; }
  await res.body?.cancel().catch(() => {});
  const cookie = res.headers.getSetCookie().map((c) => c.split(';')[0]!.trim()).filter(Boolean).join('; ');
  return res.status >= 400 || !cookie ? { why: 'refused' } : { cookie };
}

/** Ask the app to stop every live team, the same stop as the Stop button: it saves each computer's output folder.
 * Every computer belongs to a team. `ok` false: the app could not take the request. `asked`: the teams it took.
 * `recent`: teams that were stopped in the app in the last 10 minutes. Such a team is not live any more, but its
 * computers may still be saving (one computer's stop may take minutes), so they get the same wait. */
async function askAppToStop(i: Install, cookie: string): Promise<{ ok: boolean; asked: number; recent: number }> {
  // The origin is the app's own address: the server takes a state-changing request from nowhere else.
  const headers = { cookie, origin: i.url, accept: 'application/json' };
  try {
    const res = await fetch(`${i.url}/teams`, { headers, signal: AbortSignal.timeout(15_000) });
    if (!res.ok) return { ok: false, asked: 0, recent: 0 };
    const teams = (await res.json()) as { id: string; live?: boolean; stopped_at?: string | null }[];
    const live = teams.filter((t) => t.live);
    // By the server's own clock (this answer's Date header): that is the clock that wrote `stopped_at`.
    const said = Date.parse(res.headers.get('date') ?? '');
    const now = (Number.isFinite(said) ? said : Date.now()) / 1000;
    const recent = teams.filter((t) => {
      const at = t.live ? undefined : apiTime(t.stopped_at);
      return at !== undefined && now - at <= RECENT_STOP_SECONDS && now - at >= -60;
    }).length;
    let refused = 0;
    for (const t of live) {
      try {
        const r = await fetch(`${i.url}/teams/${encodeURIComponent(t.id)}/stop`, { method: 'POST', headers, signal: AbortSignal.timeout(60_000) });
        await r.body?.cancel().catch(() => {});
        if (!r.ok) refused += 1;
      } catch { refused += 1; }
    }
    return { ok: !live.length || refused < live.length, asked: live.length - refused, recent };
  } catch { return { ok: false, asked: 0, recent: 0 }; }
}

interface Ended {
  go: boolean; saved: number; lost: number;
  /** `keep`: the computers that still run, and whether the app is stopping them (they are saving their files). */
  left?: number; saving?: boolean;
  /** `keep`: Docker did not list the computers, so whether any runs is not known. Nothing was done. */
  unknown?: boolean;
}

/** One sentence for each: the computers whose files were saved, and the ones ended without. '' when none ran. */
function endedWords(e: Ended): string {
  return [
    e.saved ? `The files of ${computers(e.saved)} were saved.` : '',
    e.lost ? `${computers(e.lost)} ${e.lost === 1 ? 'was' : 'were'} ended before ${e.lost === 1 ? 'its' : 'their'} files could be saved. Those files are lost.` : '',
  ].filter(Boolean).join(' ');
}

/** End this install's running computers before its services stop. First the app's own stop, which saves their files.
 * When that cannot be done or takes too long, `down` and `update` (how.ask) say what will be lost and ask first,
 * unless --force. Ctrl+C cannot ask: it ends them, and the caller says what was lost. `go` false: nothing may stop.
 * `how.keep`: there is nobody to ask and nothing forces the stop (the desktop app starting a newer copy). A computer
 * whose files are not saved is then left running, and `go` is false. `how.signal` (with `keep` only) ends the wait
 * for the save early: the computers that are left keep running. */
async function endComputers(ctx: Ctx, docker: string, i: Install, o: StopOptions,
  how: { ask: boolean; cmd: 'down' | 'update'; keep?: boolean; signal?: AbortSignal }): Promise<Ended> {
  const listed = await listOwn(ctx, docker, i, 'run');
  // Docker did not say. A start that must keep computers does not read that as "none run".
  if (listed === null && how.keep) return { go: false, saved: 0, lost: 0, left: 0, unknown: true };
  const runs = listed ?? [];
  if (!runs.length) return { go: true, saved: 0, lost: 0 };
  const all = computers(runs.length);
  const one = runs.length === 1;
  let left = runs;
  let saving = false; // the app is stopping them: the computers that are left are saving their files
  const quit = () => Boolean(how.keep && how.signal?.aborted);
  const session = await appSession(ctx, i);
  const stop = session.cookie ? await askAppToStop(i, session.cookie) : null;
  if (session.why === 'no-answer') {
    ctx.out(`ScrutifAI did not answer, so it cannot save the files of ${all}.`);
  } else if (session.why === 'refused') {
    ctx.out(`ScrutifAI refused the sign-in of this command, so it cannot save the files of ${all}.`);
  } else if (!stop?.ok) {
    ctx.out(`ScrutifAI could not stop ${all} the normal way, so it cannot save ${one ? 'its' : 'their'} files.`);
  } else {
    // The app is stopping them when this command just asked it to, or the owner pressed Stop there in the last 10
    // minutes: 5 minutes to save. Otherwise nobody is stopping them, and half a minute is only a last chance.
    const stopping = stop.asked > 0 || stop.recent > 0;
    if (stopping) {
      ctx.out(`Saving the files of ${all}...`);
    } else {
      ctx.out(`${all} ${one ? 'is' : 'are'} running, but ScrutifAI does not list a team for ${one ? 'it' : 'them'} that is running or was stopped in the last 10 minutes.`);
      ctx.out(`Waiting half a minute in case ${one ? 'it is' : 'they are'} still saving.`);
    }
    const sleep = o.sleep ?? realSleep;
    const tries = Math.min(o.saveTries ?? 150, stopping ? Infinity : 15);
    for (let n = 0; ; n++) {
      left = (await listOwn(ctx, docker, i, 'run')) ?? left; // Docker did not say: nothing is known to be saved
      if (!left.length || n >= tries || quit()) break;
      if (stopping && n && n % 15 === 0) ctx.out(`Still saving. ${computers(left.length)} left.`);
      await sleep(2000);
    }
    saving = stopping && left.length > 0;
    if (left.length && !quit()) ctx.out(stopping ? 'Saving took too long.' : `So ScrutifAI cannot save ${left.length === 1 ? 'its' : 'their'} files.`);
  }
  // By container, not by count: a computer that started during the wait is one more to end, not one fewer saved.
  const leftIds = new Set(left.map((r) => r.id));
  const saved = runs.filter((r) => !leftIds.has(r.id)).length;
  const n = left.length;
  if (!n) return { go: true, saved, lost: 0 };
  if (how.keep) return { go: false, saved, lost: 0, left: n, saving };
  if (how.ask) {
    ctx.out(`${computers(n)} ${n === 1 ? 'is' : 'are'} still running. Files ${n === 1 ? 'it has' : 'they have'} not saved will be lost.`);
    if (!o.force) {
      const isDown = how.cmd === 'down';
      const yes = await (o.ask ?? askYes)(`${isDown ? 'Stop' : 'Restart'} anyway? Type yes and press Enter: `);
      if (!yes) {
        const done = isDown ? 'stopped' : 'restarted';
        // True in each case: the app may have stopped teams already, and their computers may still be saving.
        ctx.out(saved || saving
          ? [`ScrutifAI was not ${done}.`, endedWords({ go: false, saved, lost: 0 }),
            saving ? `${computers(n)} ${n === 1 ? 'is' : 'are'} still saving ${n === 1 ? 'its' : 'their'} files.` : ''].filter(Boolean).join(' ')
          : `Nothing was ${done}.`);
        if (yes === null) ctx.out(`To ${isDown ? 'stop' : 'restart'} anyway, run: npx scrutifai ${how.cmd} --force`);
        return { go: false, saved, lost: 0 };
      }
    }
  }
  await dk(ctx, docker, ['rm', '-f', ...left.map((r) => r.id)]);
  return { go: true, saved, lost: n };
}

/** Stop everything of this install: its computers (files saved first), its services, the computers' networks.
 * Volumes are kept. The exit code: 0 when it is stopped. */
async function stopAll(ctx: Ctx, docker: string, i: Install, o: StopOptions, ask: boolean): Promise<number> {
  const ended = await endComputers(ctx, docker, i, o, { ask, cmd: 'down' });
  if (!ended.go) return 1;
  const r = await dk(ctx, docker, composeArgs(i, 'down'));
  for (const n of (await listOwn(ctx, docker, i, 'runnet')) ?? []) await dk(ctx, docker, ['network', 'rm', n.id]);
  const what = endedWords(ended);
  if (r.code !== 0) {
    ctx.out('Docker could not stop ScrutifAI. Docker said:');
    ctx.out(lastLines(r.stderr || r.stdout));
    if (what) ctx.out(what);
    ctx.out(o.hostApp ? `To stop it yourself, ${appStop(i)}` : 'Try again with: npx scrutifai down');
    return 1;
  }
  ctx.out(['ScrutifAI is stopped.', what].filter(Boolean).join(' '));
  // The agents this PC still runs for its own teams have nothing left to work on. Only agents are ended, never a
  // launcher: one that runs (in the window of `up`, or a `team` command) ends for those teams by itself. Only a
  // program that is still the agent ScrutifAI started is ended (launcher.ts endHere), and only one that really
  // ended is counted.
  const agents = await endAgentsOf({ ...ctx, out: () => undefined }, 'local', o.agents);
  if (agents.teams) ctx.out(`The agents of ${agents.teams} ${agents.teams === 1 ? 'team' : 'teams'} on this PC were stopped.`);
  for (const line of agents.notEnded) ctx.out(line);
  const kept = ended.lost ? 'Files saved before this are kept.' : 'Your saved files and settings are kept.';
  ctx.out(o.hostApp ? kept : `${kept} Start it again with: npx scrutifai start`);
  return 0;
}

// -- starting ---------------------------------------------------------------------------------------------------

/** The parts of an install in plain words, by Compose service. */
const PARTS: Record<string, string> = {
  postgres: 'database', server: 'app', worker: 'worker', egress: 'internet proxy', 'host-agent': 'computer starter',
};
const partName = (service: string) => PARTS[service] ?? service;
const containerOf = (i: Install, service: string) =>
  service === 'egress' || service === 'host-agent' ? `${i.project}-${service}` : `${i.project}-${service}-1`;

interface Service { Service?: string; State?: string; Health?: string }

/** `docker compose ps --format json`: one JSON object a line (newer Compose) or one JSON list (older). */
function parseServices(text: string): Service[] {
  const t = text.trim();
  if (!t) return [];
  try {
    if (t.startsWith('[')) return JSON.parse(t) as Service[];
    return t.split(/\r?\n/).filter((l) => l.trim()).map((l) => JSON.parse(l) as Service);
  } catch { return []; }
}

/** What an install needs before it starts: its parts, this PC's own certificate and this PC's own desktop image.
 * The certificate is made here the first time, and the image is built when it is missing or the choice of programs
 * changed. Says what is missing or went wrong. `stopped`: Ctrl+C came while the programs were being set up. */
async function preflight(ctx: Ctx, docker: string, w: UpOptions, mem: number | undefined,
  o: { apps?: Choice; ask?: boolean; signal?: AbortSignal; hostApp?: boolean } = {}): Promise<{ i: Install; pre: 'ok' | 'no' | 'stopped' } | null> {
  // One start at a time sets ScrutifAI up: two within the same seconds would each make their own secrets and their
  // own certificate. So the lock is taken before the settings file is written.
  const dir = localDir(ctx);
  const made = !existsSync(dir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const held = holdLock(join(dir, 'setup.lock'));
  if (!held) {
    // A lock that was left behind is taken over when its program has ended, or after LOCK_STALE_MINUTES without a
    // sign of life (lock.ts), so the line names a wait and no file.
    ctx.out(o.hostApp ? 'ScrutifAI is already being set up on this PC. Wait until that is done, then press Try again.'
      : 'ScrutifAI is being set up in another window on this PC. Wait until that is done, then start it again.');
    ctx.out(o.hostApp ? `If nothing else is being set up, wait ${LOCK_STALE_MINUTES} minutes, then press Try again.`
      : `If no other window is open, wait ${LOCK_STALE_MINUTES} minutes, then start it again.`);
    return null;
  }
  let i: Install | null = null;
  try {
    i = await writeInstall(ctx, docker, w, mem);
    return i && { i, pre: await prepare(ctx, docker, i, o) };
  } finally {
    held.free();
    // nothing was written (the refusal above): the folder made for the lock goes too
    if (!i && made) { try { rmdirSync(dir); } catch { /* something is in it */ } }
  }
}

/** Docker did not list the computers: whether any runs is not known, so the parts are not restarted. */
const cannotTell = (hostApp: boolean | undefined) => 'Docker did not say whether computers are running, and this newer ScrutifAI would end them when it restarts its parts. '
  + `Nothing was changed. Wait a moment, then ${hostApp ? APP_AGAIN : 'start ScrutifAI again'}.`;

/** In the desktop app, when computers whose files are not saved stand in the way of a start: the one way out that
 *  needs no terminal. The names are the ones `listOwn` goes by. */
const wayOut = (i: Install, n: number) => `To start ScrutifAI without ${n === 1 ? 'it' : 'them'}, open Docker Desktop, go to Containers, `
  + `delete every entry whose name starts with ${i.project}-run- (files ${n === 1 ? 'it has' : 'they have'} not saved are lost), then ${APP_AGAIN}.`;

const restartsParts = (n: number) => `${computers(n)} ${n === 1 ? 'is' : 'are'} running. This newer ScrutifAI restarts its parts`;

/** `up` from a terminal on an install whose Compose file another copy wrote, while computers run: said, and not
 *  done. `update` is the way: it saves their files first. true: it was said. */
async function refusesRestart(ctx: Ctx, docker: string, i: Install): Promise<boolean> {
  if (!composeOf(ctx, i.dir).differs) return false;
  const runs = await listOwn(ctx, docker, i, 'run');
  if (runs === null) { ctx.out(cannotTell(false)); return true; }
  const n = runs.length;
  if (!n) return false;
  ctx.out(`${restartsParts(n)}, and that would end ${n === 1 ? 'it' : 'them'}.`);
  ctx.out(`Run this instead. It saves ${n === 1 ? 'its' : 'their'} files first: npx scrutifai update   Nothing was changed.`);
  return true;
}

/** Does Docker show the container of the part that starts computers as running? null: Docker did not say. That
 *  part removes every computer of its install when it starts (host_agent: remove_orphans), so a start that must
 *  keep computers may only be made while it runs. */
async function starterRuns(ctx: Ctx, docker: string, i: Install): Promise<boolean | null> {
  const name = containerOf(i, 'host-agent');
  const ps = await dk(ctx, docker, ['ps', '--filter', `name=${name}`, '--filter', 'status=running', '--format', '{{.Names}}']);
  return ps.code !== 0 ? null : ps.stdout.split(/\r?\n/).some((l) => l.trim() === name);
}

/** What `bringCompose` did. `no`: said why, nothing may start. `kept`: so many computers keep running, and the parts
 *  start from the Compose file that was there. */
type Brought = 'no' | 'go' | { kept: number };

/** Just before the parts are started: put this copy's Compose file in place. `no` (after saying why): not done.
 *  In the desktop app there is no command to name, so the files of running computers are saved first, as `update`
 *  does, and then it goes on. A computer whose files could not be saved is never ended here, since nobody can be
 *  asked: the file that is there stays and the next start moves over. The parts are then started only when the part
 *  that starts computers already runs, and with no part made anew (`up` passes --no-recreate). */
async function bringCompose(ctx: Ctx, docker: string, i: Install, o: UpOptions): Promise<Brought> {
  const c = composeOf(ctx, i.dir);
  if (c.there && !c.differs) return 'go';
  if (c.differs && !o.hostApp && (await refusesRestart(ctx, docker, i))) return 'no'; // one that started since the first look
  if (c.differs && o.hostApp) {
    const runs = await listOwn(ctx, docker, i, 'run');
    if (runs === null) { ctx.out(cannotTell(true)); return 'no'; }
    const n = runs.length;
    if (n) {
      ctx.out(`${restartsParts(n)}, so ${n === 1 ? 'its' : 'their'} files are saved first.`);
      const ended = await endComputers(ctx, docker, i, o, { ask: false, cmd: 'update', keep: true, signal: o.signal });
      if (ended.unknown) { ctx.out(cannotTell(true)); return 'no'; }
      const what = endedWords(ended);
      if (what) ctx.out(what);
      if (o.signal?.aborted) return 'go'; // Quit during the save: nothing is written, and `up` says it stopped
      if (!ended.go) {
        const k = ended.left ?? n;
        if (!c.there) {
          // The Compose file is gone, so there is nothing to start from, and writing one would restart the parts.
          const stays = `${computers(k)} ${k === 1 ? 'is' : 'are'} still running and ${k === 1 ? 'its' : 'their'} files could not be saved, so ScrutifAI was not restarted and nothing is lost.`;
          // Still saving: a wait can end it. Otherwise no wait helps, and the app cannot open to stop them.
          if (ended.saving) ctx.out(`${stays} Wait a few minutes, then ${APP_AGAIN}.`);
          else { ctx.out(stays); ctx.out(wayOut(i, k)); }
          return 'no';
        }
        const starter = await starterRuns(ctx, docker, i);
        if (!starter) {
          const unsaved = `${computers(k)} ${k === 1 ? 'is' : 'are'} still running with files that are not saved.`;
          const so = `and starting it would end ${k === 1 ? 'it' : 'them'}. So ScrutifAI was not started and nothing was changed.`;
          ctx.out(starter === null
            ? `${unsaved} Docker did not say whether the part of ScrutifAI that starts computers is running, ${so}`
            : `${unsaved} The part of ScrutifAI that starts computers is not running, ${so}`);
          ctx.out(starter === null ? `Wait a moment, then ${APP_AGAIN}.` : wayOut(i, k));
          return 'no';
        }
        ctx.out(ended.saving
          ? `${computers(k)} ${k === 1 ? 'is' : 'are'} still saving ${k === 1 ? 'its' : 'their'} files, so ScrutifAI starts as it was before. The newer ScrutifAI comes at the next start.`
          : `${computers(k)} ${k === 1 ? 'keeps' : 'keep'} running, so ScrutifAI starts as it was before. Stop ${k === 1 ? 'it' : 'them'} in the app, and the newer ScrutifAI comes at the next start.`);
        return { kept: k };
      }
    }
  }
  writeCompose(c);
  return 'go';
}

/** One line for a released copy whose settings file names an image of its own in place of the release's: the
 *  settings, their images and the way back. Null when nothing differs, and for a copy from before a release, which
 *  has nothing to compare with. On 2026-12-25 tool 0.3.0 ran an older server for this reason and said nothing, and
 *  the page had no Start again. `skip` is a setting this start is about to change itself. */
export function ownImagesLine(i: Install, release: Release, o: { hostApp?: boolean; skip?: readonly string[] } = {}): string | null {
  if (!release.registry) return null;
  const server = nameOf(release, 'server');
  const theirs: Record<(typeof NAME_SETTINGS)[number], string> = {
    SCRUTIFAI_SERVER_IMAGE: server, SCRUTIFAI_HOST_AGENT_IMAGE: server, SCRUTIFAI_EGRESS_IMAGE: nameOf(release, 'egress'),
    SCRUTIFAI_DESKTOP_IMAGE: LOCAL_IMAGE, SCRUTIFAI_DESKTOP_BASE_IMAGE: nameOf(release, 'base'),
  };
  const own = NAME_SETTINGS.filter((s) => i.env[s] && i.env[s] !== theirs[s] && !o.skip?.includes(s));
  if (!own.length) return null;
  const one = own.length === 1;
  return `This install does not run all of ScrutifAI ${release.version}: its settings file names ${one ? 'an image' : 'images'} of its own `
    + `(${own.map((s) => `${s}=${i.env[s]}`).join(', ')}), so parts of this version may be missing. To go back to the release, `
    + `delete ${one ? 'that line' : 'those lines'} from ${i.envPath}, then ${o.hostApp ? APP_AGAIN : 'run: npx scrutifai start'}`;
}

async function prepare(ctx: Ctx, docker: string, i: Install, o: { apps?: Choice; ask?: boolean; signal?: AbortSignal; hostApp?: boolean }): Promise<'ok' | 'no' | 'stopped'> {
  // A name the person wrote is checked before Docker is given it: it must not be read as an option.
  for (const setting of NAME_SETTINGS) {
    if (i.env[setting] && !IMAGE_NAME.test(i.env[setting]!)) { ctx.out(badName(setting)); return 'no'; }
  }
  const desktop = i.env.SCRUTIFAI_DESKTOP_IMAGE || DEFAULTS.desktopImage;
  // An image of the install's own (a developer's): it is used as it is, with the certificate it was built with.
  // --apps asks for this PC's own image instead. The settings file is changed only when that image is built.
  const switching = desktop !== LOCAL_IMAGE && o.apps !== undefined;
  const own = desktop !== LOCAL_IMAGE && !switching;
  const release = releaseOf(ctx.env);
  // Said, never changed: the person or a developer wrote the name, and the release's own may not even be wanted.
  const ownLine = ownImagesLine(i, release, { hostApp: o.hostApp, skip: switching ? ['SCRUTIFAI_DESKTOP_IMAGE'] : [] });
  if (ownLine) ctx.out(ownLine);
  const egress = i.env.SCRUTIFAI_EGRESS_IMAGE || nameOf(release, 'egress');
  const server = i.env.SCRUTIFAI_SERVER_IMAGE || nameOf(release, 'server');
  const images = [
    server,
    i.env.SCRUTIFAI_HOST_AGENT_IMAGE || server,
    egress,
    // With a release to download from, the starting set is fetched here with the other parts (image.ts builds on it).
    ...(own ? [desktop] : release.registry ? [i.env.SCRUTIFAI_DESKTOP_BASE_IMAGE || nameOf(release, 'base')] : []),
  ];
  const missing: string[] = [];
  for (const image of new Set(images)) {
    if ((await dk(ctx, docker, ['image', 'inspect', image])).code !== 0) missing.push(image);
  }
  // Only the release's own parts are downloaded, by names this command builds itself (download.ts).
  const fetch = release.registry ? RELEASE_PARTS.filter((p) => !i.env[PART_SETTING[p]] && missing.includes(nameOf(release, p))) : [];
  const theirs = missing.filter((m) => !fetch.some((p) => nameOf(release, p) === m));
  if (theirs.length) {
    const one = theirs.length === 1;
    ctx.out(`${one ? 'This part of ScrutifAI is' : 'These parts of ScrutifAI are'} not on this PC yet: ${theirs.join(', ')}`);
    ctx.out(release.registry
      ? `The settings file of this install names ${one ? 'it' : 'them'} itself, so ScrutifAI does not download ${one ? 'it' : 'them'}. Build ${one ? 'it' : 'them'} first: see "Build the images" in docs/install.md.`
      : 'Downloading them is not available in this early version. Build them first: see "Build the images" in docs/install.md.');
    return 'no';
  }
  if (fetch.length) {
    const got = await downloadParts(ctx, docker, release, fetch, { signal: o.signal, still: true });
    if (!got.ok) {
      if (got.stopped) return 'stopped';
      for (const line of got.hint ? [...got.lines, got.hint] : got.lines) ctx.out(line);
      return 'no';
    }
  }
  const certs = join(i.dir, 'certs');
  const have = certState(certs);
  if (have === 'broken') {
    ctx.out(`The certificate files in ${certs} are not complete: ${CERT_FILES.join(' and ')} belong together.`);
    ctx.out(o.hostApp ? `Put the missing one back, or delete that folder and ${APP_AGAIN}.`
      : 'Put the missing one back, or delete that folder and run this again: npx scrutifai start');
    return 'no';
  }
  if (have === 'ready' && !certsBelong(certs)) {
    ctx.out(MIXED);
    ctx.out(`They are in ${certs}. Put back the two that belong together, or delete that folder and ${o.hostApp ? `${APP_AGAIN}.` : 'run this again: npx scrutifai start'}`);
    return 'no';
  }
  // Only the user may read the key. Done at every start: a start that was cut off may have left it as it was made.
  if (have === 'ready') await makePrivate(ctx, join(certs, CERT_FILES[0]!));
  if (have === 'none' && own) {
    ctx.out(`This install uses a set of programs of its own (${desktop}). It needs the certificate files that set was built with,`);
    ctx.out(`${CERT_FILES.join(' and ')}, in ${certs}`);
    ctx.out(o.hostApp ? `Copy them there, then ${APP_AGAIN}.` : 'Copy them there, or name their folder: npx scrutifai start --certs <folder>');
    return 'no';
  }
  if (have === 'none') {
    ctx.out('Making a certificate for this PC. Your computers need it to reach the internet.');
    const made = await makeCertificate(ctx, docker, certs, egress);
    if (!made.ok) {
      ctx.out('ScrutifAI could not make the certificate for this PC. Docker said:');
      ctx.out(made.why);
      ctx.out(o.hostApp ? 'Press Try again.' : 'Try again with: npx scrutifai start');
      return 'no';
    }
  }
  if (own) return 'ok';
  // The desktop app opens after minutes, not after a long download: Basic when nothing was chosen yet. Its page
  // Programs adds the rest.
  const image = await ensureImage(ctx, docker, i, { apps: o.apps, ask: o.ask, signal: o.signal,
    ...(o.hostApp ? { otherwise: 'basic' as const, inApp: true, keepOld: true } : {}) });
  if (!image.ok) return image.stopped ? 'stopped' : 'no';
  if (switching) {
    i.env.SCRUTIFAI_DESKTOP_IMAGE = LOCAL_IMAGE;
    await saveEnv(ctx, i.envPath, i.env);
  }
  return 'ok';
}

/** The API's health answer: whether it answered at all, whether it is up, and the server's clock in seconds (the
 * Date header of the answer), which the sign-in codes are timed by. */
async function health(i: Install): Promise<{ answered: boolean; ok: boolean; now?: number }> {
  try {
    const res = await fetch(`${i.url}/health`, { signal: AbortSignal.timeout(3000) });
    await res.body?.cancel().catch(() => {});
    const at = Date.parse(res.headers.get('date') ?? '');
    return { answered: true, ok: res.ok, now: Number.isFinite(at) ? at / 1000 : undefined };
  } catch { return { answered: false, ok: false }; }
}

async function waitForApi(i: Install, o: UpOptions): Promise<boolean> {
  const sleep = o.sleep ?? realSleep;
  for (let n = 0; n < (o.healthTries ?? 180); n++) {
    if (o.signal?.aborted) return false;
    if ((await health(i)).ok) return true;
    await sleep(1000);
  }
  return false;
}

const PORT_TAKEN = /port is already allocated|address already in use|ports are not available|only one usage of each socket address/i;
const stopHint = (i: Install, o: UpOptions) => (o.hostApp
  ? `The parts that did start keep running. To stop them, ${appStop(i)}`
  : 'To stop the parts that did start, run: npx scrutifai down');
const lookHint = (container: string, o: UpOptions) => (o.hostApp ? appLook(container) : `See what went wrong with: docker logs ${container}`);

/** Bring the services up, wait for the API and check that every part stayed up. Says what went wrong and returns
 * false otherwise. After a Ctrl+C (o.signal) it returns false at once and says nothing: the caller stops it all. */
async function start(ctx: Ctx, docker: string, i: Install, o: UpOptions, ...flags: string[]): Promise<boolean> {
  const r = await dk(ctx, docker, composeArgs(i, 'up', '-d', ...flags));
  if (o.signal?.aborted) return false;
  if (r.code !== 0) {
    const why = r.stderr || r.stdout;
    if (PORT_TAKEN.test(why)) {
      ctx.out(`Port ${i.port} is already in use on this PC.`);
      // The app has no place to type a port. The settings file has, and `up` keeps what is written there.
      ctx.out(o.hostApp ? `Close the program that uses it, or change SCRUTIFAI_PORT in this file, then ${APP_AGAIN}: ${i.envPath}`
        : `Pick another one, for example: npx scrutifai start --port ${i.port + 1}`);
    } else {
      ctx.out('Docker could not start ScrutifAI. Docker said:');
      ctx.out(lastLines(why));
      const named = /container ([\w.-]+) (?:is unhealthy|exited)/.exec(why)?.[1] ?? containerOf(i, 'server');
      ctx.out(lookHint(named, o));
      ctx.out(stopHint(i, o));
    }
    return false;
  }
  if (!(await waitForApi(i, o))) {
    if (o.signal?.aborted) return false;
    ctx.out('ScrutifAI did not start in time.');
    ctx.out(lookHint(containerOf(i, 'server'), o));
    ctx.out(stopHint(i, o));
    return false;
  }
  // The API answers. The other parts must be up too: without the proxy, for one, no computer has internet.
  const ps = await dk(ctx, docker, composeArgs(i, 'ps', '-a', '--format', 'json'));
  const bad = parseServices(ps.stdout).filter((s) => s.Service && s.State !== 'running').map((s) => s.Service!);
  if (bad.length) {
    ctx.out(`${bad.length === 1 ? 'This part of ScrutifAI' : 'These parts of ScrutifAI'} did not start: ${bad.map((s) => `the ${partName(s)}`).join(', ')}.`);
    for (const s of bad) ctx.out(lookHint(containerOf(i, s), o));
    ctx.out(stopHint(i, o));
    return false;
  }
  return true;
}

// -- graphics card computers (graphics.ts) ----------------------------------------------------------------------

/** The part the check's container starts from: the one the part that starts computers runs from. `prepare` has
 *  made sure it is on the PC. */
function starterImage(ctx: Ctx, i: Install): string {
  return i.env.SCRUTIFAI_HOST_AGENT_IMAGE || i.env.SCRUTIFAI_SERVER_IMAGE || nameOf(releaseOf(ctx.env), 'server');
}

/** Just before the parts start: check whether this PC can give a computer a graphics card, and write into the
 *  settings file what the part that starts computers must read for the setting. Docker makes that part anew when
 *  those lines change, and that ends every running computer. So they are written only when Docker lists no computer
 *  of this install: otherwise they stay as they are and the change waits for the next start (`waits` says why).
 *  `kept`: this start keeps computers running and makes no part anew, so nothing is written whatever Docker lists
 *  now: the lines must say what the running part was started with. */
async function applyGraphics(ctx: Ctx, docker: string, i: Install, o: { signal?: AbortSignal; kept?: boolean } = {}): Promise<{ state: GraphicsState; waits?: 'running' | 'notListed' }> {
  const check = await checkGraphics(ctx, docker, starterImage(ctx, i), { signal: o.signal });
  rememberCheck(check);
  const change = graphicsChange(i.env, graphicsMode(i.env), check);
  let waits: 'running' | 'notListed' | undefined;
  if (change) {
    const runs = o.kept ? undefined : await listOwn(ctx, docker, i, 'run');
    if (runs === undefined) waits = 'running';
    else if (runs === null) waits = 'notListed';
    else if (runs.length) waits = 'running';
    else {
      Object.assign(i.env, change);
      await saveEnv(ctx, i.envPath, i.env);
    }
  }
  return { state: graphicsState(i.env, check), ...(waits ? { waits } : {}) };
}

/** What the app's page shows about graphics card computers (helper_graphics.ts). `available` false: there is no
 *  install on this PC to say it of. */
export type GraphicsAnswer = { available: false } | ({ available: true } & GraphicsState);

const NOT_CHECKED: GraphicsCheck = { possible: null, wsl: false, why: 'unknown' };

/** The setting and the state, from the settings file and the check this start made. Changes nothing. Only a helper
 *  that `up` did not start has no check yet, and makes it here. */
export async function graphicsStatus(ctx: Ctx): Promise<GraphicsAnswer> {
  const i = readInstall(ctx);
  if (!i) return { available: false };
  let check = lastCheck();
  if (!check) {
    const docker = ctx.which('docker');
    check = docker ? await checkGraphics(ctx, docker, starterImage(ctx, i)) : NOT_CHECKED;
    if (check.possible !== null) rememberCheck(check);
  }
  return { available: true, ...graphicsState(i.env, check) };
}

export interface GraphicsSet { ok: boolean; message: string; status: GraphicsAnswer }

/** One change at a time: a second press of the switch waits for the first. */
let graphicsTurn: Promise<unknown> = Promise.resolve();

/** The switch on the app's page: save the setting and, when that is safe, make the change now. The part that starts
 *  computers must be started again for it, and it ends every running computer when it starts. So it is restarted
 *  only when Docker lists no computer of this install. With computers running, or when Docker does not say, only the
 *  setting is saved: `up` makes the change at the next start, and `message` says so. No other part is touched. */
export function setGraphics(ctx: Ctx, mode: GraphicsMode, o: { signal?: AbortSignal } = {}): Promise<GraphicsSet> {
  const next = graphicsTurn.then(() => setGraphicsNow(ctx, mode, o));
  graphicsTurn = next.catch(() => undefined);
  return next;
}

async function setGraphicsNow(ctx: Ctx, mode: GraphicsMode, o: { signal?: AbortSignal }): Promise<GraphicsSet> {
  const i = readInstall(ctx);
  if (!i) return { ok: false, message: SET_SAY.notSetUp, status: { available: false } };
  const no = async (message: string): Promise<GraphicsSet> => ({ ok: false, message, status: await graphicsStatus(ctx) });
  if (o.signal?.aborted) return no(SET_SAY.closing);
  const docker = ctx.which('docker');
  if (!docker || (await dk(ctx, docker, ['info', '--format', '{{.ServerVersion}}'])).code !== 0) return no(SET_SAY.noDocker);
  // checked again: the answer is for now, not for when ScrutifAI started
  const check = await checkGraphics(ctx, docker, starterImage(ctx, i), { signal: o.signal });
  if (o.signal?.aborted) return no(SET_SAY.closing);
  rememberCheck(check);
  i.env[GRAPHICS_KEY] = mode;
  const change = graphicsChange(i.env, mode, check);
  const answer = (ok: boolean, message: string): GraphicsSet => ({ ok, message, status: { available: true, ...graphicsState(i.env, check) } });
  if (!change) {
    await saveEnv(ctx, i.envPath, i.env);
    ctx.out(graphicsLine(graphicsState(i.env, check)));
    return answer(true, '');
  }
  // Looked at last, right before the restart: a computer that started while the check ran is seen.
  const runs = await listOwn(ctx, docker, i, 'run');
  if (runs === null || runs.length) {
    await saveEnv(ctx, i.envPath, i.env); // the setting only
    return answer(true, runs === null ? SET_SAY.notListed : SET_SAY.running);
  }
  const before = { ...i.env };
  Object.assign(i.env, change);
  await saveEnv(ctx, i.envPath, i.env);
  // Only the part that starts computers: Docker makes it anew because its settings changed. No other part is touched.
  const r = await dk(ctx, docker, composeArgs(i, 'up', '-d', '--no-deps', 'host-agent'));
  if (r.code !== 0) {
    // Back to the lines the running part was started with, so that the page says what is true. The setting stays.
    for (const k of Object.keys(change)) { if (k in before) i.env[k] = before[k]!; else delete i.env[k]; }
    await saveEnv(ctx, i.envPath, i.env);
    ctx.out('Docker could not restart the part of ScrutifAI that starts computers. Docker said:');
    ctx.out(lastLines(r.stderr || r.stdout));
    return answer(false, SET_SAY.failed);
  }
  ctx.out(graphicsLine(graphicsState(i.env, check)));
  return answer(true, '');
}

export async function up(ctx: Ctx, o: UpOptions): Promise<number> {
  const ready = await dockerReady(ctx, 'npx scrutifai start', { hostApp: o.hostApp, help: true, signal: o.signal, sleep: o.sleep, dockerTries: o.dockerTries, fileThere: o.fileThere });
  if (!ready) {
    // Ctrl+C while Docker Desktop was being installed or was starting
    if (o.signal?.aborted) { ctx.out('Stopped. Nothing was started.'); return 0; }
    return 1;
  }
  const { docker } = ready;
  if (ready.old) {
    ctx.out('Docker on this PC is older than version 28. With it, a machine on the same network could reach the port of ScrutifAI.');
    ctx.out('Update Docker when you can.');
    ctx.out('');
  }
  if (otherWindow(ctx)) {
    // --apps is not dropped without a word: the programs are changed with `apps add` while ScrutifAI runs.
    if (o.apps !== undefined) {
      ctx.out(Array.isArray(o.apps)
        ? 'ScrutifAI is already running. To change the programs, run: npx scrutifai apps add NAME'
        : `ScrutifAI is already running. To change the programs, close it first, then run: npx scrutifai start --apps ${o.apps}`);
      return 1;
    }
    // Started a second time (the desktop icon was clicked again): when it runs and answers, open it, as `open` does.
    // Not when this start asks for a change (--port, --slots, --certs, --graphics-card): nothing would be changed,
    // so it says what is in the way and fails, as it did before the icon.
    const asksChange = o.port !== undefined || o.slots !== undefined || o.certs !== undefined || o.graphics !== undefined;
    const running = asksChange ? null : readInstall(ctx);
    const h = running ? await health(running) : undefined;
    if (running && h?.ok) {
      const link = signInLink(running, await codeClock(ctx, running, h.now));
      if (o.hostApp) {
        ctx.out('ScrutifAI is already running on this PC.');
        // the same advice as below, for someone in the app: there is no terminal window to close
        ctx.out(`If ScrutifAI says that this PC does not answer, choose Quit ScrutifAI on its icon by the clock, delete the file ${upLock(ctx)} and start ScrutifAI again.`);
        linkForApp(ctx, link, true);
        return 0;
      }
      ctx.out(`ScrutifAI is already running on this PC. Opening it in ${whereOf(await show(ctx, link, o.browser))}.`);
      ctx.out(`If it does not open, use this link. It signs you in, and it works once, for 5 minutes. Do not share it: ${link}`);
      // The other window is known only by its lock file. When that window is gone and its number went to another
      // program, the app runs with nothing behind it that does its work on this PC.
      ctx.out(`If the app says this PC does not answer and no other ScrutifAI window is open, delete the file ${upLock(ctx)} and start ScrutifAI again.`);
      return 0;
    }
    if (o.hostApp) {
      // In the app the other one is most often a start of the app itself that was ended by force and is still
      // stopping what it started, or one that hangs. Neither has a window.
      ctx.out(`ScrutifAI is already starting or stopping on this PC. Wait a minute, then ${APP_AGAIN}.`);
      ctx.out(`If it stays like this, delete this file and ${APP_AGAIN}: ${upLock(ctx)}`);
      return 1;
    }
    ctx.out('ScrutifAI is already open in another window on this PC. Use that window, or close it and run this again.');
    ctx.out(`If no such window is open, delete this file and run this again: ${upLock(ctx)}`);
    return 1;
  }
  // A new port or slot count makes Docker restart the part that starts computers, and that ends the running ones.
  // So does --apps on an install that used an image of its own: its computers start from another image from then on.
  const before = readInstall(ctx);
  const resized = before && ((o.port !== undefined && o.port !== before.port) || (o.slots !== undefined && o.slots !== before.slots));
  const reimaged = before && o.apps !== undefined && (before.env.SCRUTIFAI_DESKTOP_IMAGE || LOCAL_IMAGE) !== LOCAL_IMAGE;
  if (before && (resized || reimaged)) {
    const what = resized ? 'A new port or a new number of computers' : 'Changing this install to programs you choose';
    const runs = await listOwn(ctx, docker, before, 'run');
    if (runs === null) {
      // Docker did not say: that is not "no computers"
      ctx.out(`Docker did not say whether computers are running, and ${what[0]!.toLowerCase()}${what.slice(1)} restarts ScrutifAI, which would end them. Nothing was changed. Wait a moment, then ${o.hostApp ? APP_AGAIN : 'run this again'}.`);
      return 1;
    }
    const n = runs.length;
    if (n) {
      ctx.out(`${computers(n)} ${n === 1 ? 'is' : 'are'} running. ${what} restarts ScrutifAI, and that would end ${n === 1 ? 'it' : 'them'}.`);
      ctx.out(`Stop ${n === 1 ? 'it' : 'them'} in the app first, then ${o.hostApp ? APP_AGAIN : 'run this again'}. Nothing was changed.`);
      return 1;
    }
  }
  // So does a newer copy of ScrutifAI, or another place to download from: its Compose file names other parts.
  // Looked at before anything is written or downloaded (the desktop app saves the files itself, in `bringCompose`).
  if (before && !o.hostApp && (await refusesRestart(ctx, docker, before))) return 1;
  // The first start asks which programs the computers should have, when there is a terminal to ask on. The desktop
  // app never asks: it reads this command's input itself, to know when to stop.
  const set = await preflight(ctx, docker, o, ready.mem, { apps: o.apps, ask: !o.hostApp, signal: o.signal, hostApp: o.hostApp });
  if (!set) return 1;
  const { i, pre } = set;
  if (pre === 'stopped') { ctx.out('Stopped. Nothing was started.'); return 0; }
  if (pre !== 'ok') return 1;
  if (o.signal?.aborted) { ctx.out('Stopped. Nothing was started.'); return 0; }
  const brought = await bringCompose(ctx, docker, i, o);
  if (brought === 'no') return 1;
  const kept = typeof brought === 'object' ? brought.kept : 0;
  // The desktop app may have waited minutes here for computers to save. A Quit in that time starts nothing.
  if (o.signal?.aborted) { ctx.out('Stopped. Nothing was started.'); return 0; }
  // Graphics card computers: the check, and the lines the part that starts computers reads. Kept computers are
  // running computers, so with them nothing is written.
  const graphics = await applyGraphics(ctx, docker, i, { signal: o.signal, kept: kept > 0 });
  if (o.signal?.aborted) { ctx.out('Stopped. Nothing was started.'); return 0; }

  const lock = upLock(ctx);
  writeFileSync(lock, String(process.pid));
  let over = false; // this command has ended: nothing more is said
  try {
    ctx.out('Starting ScrutifAI on this PC...');
    phase = 'starting';
    // With computers kept, Docker is told to leave every part that is there as it is: a part made anew from a
    // changed image or setting would be the part that starts computers, and it ends them when it starts.
    const started = await start(ctx, docker, i, o, ...(kept ? ['--no-recreate'] : []));
    if (o.signal?.aborted) { // Ctrl+C during the start: stop what did start, open nothing
      ctx.out('');
      ctx.out('Stopping ScrutifAI...');
      phase = 'stopping';
      return await stopAll(ctx, docker, i, o, false);
    }
    // The parts as they were did not come up, so the app cannot open and "stop them in the app" cannot be done.
    if (!started && kept) ctx.out(wayOut(i, kept));
    if (!started) return 1;

    const link = signInLink(i, await codeClock(ctx, i, (await health(i)).now));
    saveLocalPlace(ctx, { api: i.url, web: i.url, token: loadLocalPlace(ctx)?.token });
    ctx.out('');
    ctx.out('ScrutifAI is running on this PC.');
    ctx.out('');
    if (o.hostApp) {
      // The desktop app shows the link in its own window, has its own icon (its installer makes it) and stops this
      // through standard input: the lines about a window, a browser, the icon and Ctrl+C would not be true there.
      linkForApp(ctx, link);
      ctx.out(`This PC can run ${computers(i.slots)} at once.`);
      ctx.out(graphicsLine(graphics.state, graphics.waits));
    } else {
      const how = await show(ctx, link, o.browser);
      ctx.out(how === 'window' ? `Opening ScrutifAI in its own window: ${link}` : `Opening it in your browser: ${link}`);
      ctx.out('This link signs you in. It works once, for 5 minutes. Do not share it.');
      ctx.out('To open ScrutifAI again, run: npx scrutifai open');
      ctx.out('');
      ctx.out(how === 'window'
        ? 'Do the rest in that window: pick your AI there, then start a team.'
        : 'Do the rest in your browser: pick your AI there, then start a team.');
      ctx.out('');
      ctx.out(`This PC can run ${computers(i.slots)} at once.`);
      ctx.out(graphicsLine(graphics.state, graphics.waits));
      // The icon, once. It is not waited for: on a PC where PowerShell is slow or blocked that can take half a minute,
      // and until then nothing the app asks of this PC would be done and Ctrl+C would not stop. Its line is said when
      // it is made, unless this command has ended by then.
      if (o.shortcut) {
        void makeShortcut(ctx, o.shortcut).then((line) => { if (line && !over) ctx.out(line); }, () => undefined);
      }
      ctx.out('');
      ctx.out(how === 'window'
        ? 'Keep this window open while you use ScrutifAI. Closing the ScrutifAI window does not stop it. Press Ctrl+C here to stop.'
        : 'Keep this window open while you use ScrutifAI. Press Ctrl+C to stop.');
    }

    phase = 'helping';
    try {
      await runHelper(ctx, { api: i.url, token: i.token, signal: o.signal, keepSignIn: true });
    } catch (e) {
      ctx.out(`The part that starts your agents on this PC stopped: ${(e as Error).message}`);
    }
    phase = 'stopping';
    ctx.out('');
    ctx.out('Stopping ScrutifAI...');
    return await stopAll(ctx, docker, i, o, false); // Ctrl+C cannot be asked a question
  } finally {
    over = true;
    phase = 'idle';
    rmSync(lock, { force: true });
  }
}

export const NOT_SET_UP = 'ScrutifAI is not set up on this PC. Start it with: npx scrutifai start';

export async function down(ctx: Ctx, o: StopOptions = {}): Promise<number> {
  const i = readInstall(ctx);
  if (!i) { ctx.out(NOT_SET_UP); return 1; }
  const ready = await dockerReady(ctx, 'npx scrutifai down');
  if (!ready) return 1;
  phase = 'stopping';
  try {
    const code = await stopAll(ctx, ready.docker, i, o, true);
    if (code === 0 && otherWindow(ctx)) ctx.out('The window where "npx scrutifai start" runs can be closed now.');
    return code;
  } finally { phase = 'idle'; }
}

export async function update(ctx: Ctx, all: StopOptions & Pick<UpOptions, 'healthTries' | 'signal'> = {}): Promise<number> {
  // The signal (Ctrl+C) stops only what comes before the restart: a download or the setting up of the programs.
  const { signal, ...o } = all;
  if (!readInstall(ctx)) { ctx.out(NOT_SET_UP); return 1; }
  const ready = await dockerReady(ctx, 'npx scrutifai update');
  if (!ready) return 1;
  const { docker } = ready;
  try {
    if (!releaseOf(ctx.env).registry) ctx.out('Downloading new versions is not available yet.');
    // The same checks as `up`: a fresh Compose file, the keys a newer version needs, the certificate, the images.
    // No question is asked here: the programs are the ones chosen before.
    const set = await preflight(ctx, docker, {}, ready.mem, { signal });
    if (!set) return 1;
    const { i, pre } = set;
    if (pre === 'stopped' || (pre === 'ok' && signal?.aborted)) { ctx.out('Stopped. Nothing was restarted.'); return 0; }
    if (pre !== 'ok') return 1;
    phase = 'busy'; // from here on a Ctrl+C does not cut it short: half-restarted services would stay down
    ctx.out('Restarting ScrutifAI with the versions that are on this PC.');
    const ended = await endComputers(ctx, docker, i, o, { ask: true, cmd: 'update' });
    if (!ended.go) return 1;
    const what = endedWords(ended);
    const compose = composeOf(ctx, i.dir); // written only now: a restart that was not made leaves the file as it was
    if (!compose.there || compose.differs) writeCompose(compose);
    // no computer runs any more, so the graphics card lines are brought in line with the setting here too
    const graphics = await applyGraphics(ctx, docker, i);
    if (!(await start(ctx, docker, i, o, '--force-recreate'))) {
      if (what) ctx.out(what);
      return 1;
    }
    ctx.out(`ScrutifAI is restarted: ${i.url}`);
    if (what) ctx.out(what);
    ctx.out(graphicsLine(graphics.state, graphics.waits));
    ctx.out('To open it, run: npx scrutifai open');
    if (!otherWindow(ctx)) ctx.out('Your agents can only be started on this PC while this runs in a window: npx scrutifai start');
    return 0;
  } finally { phase = 'idle'; }
}

/** `scrutifai open`: a fresh sign-in link for the install on this PC, opened in ScrutifAI's own window, or in the
 *  browser when this PC has no program for such a window or `browser` asks for the tab. `hostApp`: for the ScrutifAI
 *  desktop app, which opens it itself (`linkForApp`). */
export async function openApp(ctx: Ctx, o: { browser?: boolean; hostApp?: boolean } = {}): Promise<number> {
  // the desktop app asks for a link when its page stopped answering: it has a button, so no line names a command
  const i = readInstall(ctx);
  if (!i) { ctx.out(o.hostApp ? 'ScrutifAI is not set up on this PC.' : NOT_SET_UP); return 1; }
  const h = await health(i);
  if (!h.ok) {
    ctx.out(o.hostApp ? 'ScrutifAI is not running on this PC.' : 'ScrutifAI is not running on this PC. Start it with: npx scrutifai start');
    return 1;
  }
  const link = signInLink(i, await codeClock(ctx, i, h.now));
  if (o.hostApp) { linkForApp(ctx, link); return 0; }
  ctx.out(`Opening ScrutifAI in ${whereOf(await show(ctx, link, o.browser))}: ${link}`);
  ctx.out('This link signs you in. It works once, for 5 minutes. Do not share it.');
  return 0;
}

/** For `connect`: when `web` is the address of the install on this PC and it answers, open it signed in, as `open`
 *  does, and say nothing. False when it is another address, there is no install here or it does not answer: nothing
 *  was opened. */
export async function openInstall(ctx: Ctx, web: string): Promise<boolean> {
  const i = readInstall(ctx);
  if (!i || !samePc(i.url, web)) return false;
  const h = await health(i);
  if (!h.ok) return false;
  await show(ctx, signInLink(i, await codeClock(ctx, i, h.now)));
  return true;
}

function plainState(s: Service): string {
  if (s.State === 'running') return s.Health === 'starting' ? 'starting' : s.Health === 'unhealthy' ? 'not working' : 'running';
  if (s.State === 'restarting') return 'restarting, it keeps stopping';
  if (s.State === 'paused') return 'paused';
  return 'stopped';
}

/** The lines `scrutifai status` shows for this PC when ScrutifAI is set up on it: its parts and its computers, under
 * `head` (the caller's name for this PC, so it is named once). Nothing, and false, for someone who never ran `up` here. */
export async function localStatus(ctx: Ctx, head = 'This PC:'): Promise<boolean> {
  const i = readInstall(ctx);
  if (!i) return false;
  const docker = ctx.which('docker');
  if (!docker) { ctx.out(`${head} Docker is not installed, so ScrutifAI cannot run here.`); return true; }
  const ps = await dk(ctx, docker, composeArgs(i, 'ps', '-a', '--format', 'json'));
  if (ps.code !== 0) { ctx.out(`${head} Docker is not running, so ScrutifAI is stopped.`); return true; }
  const services = parseServices(ps.stdout).filter((s) => s.Service);
  if (!services.length) { ctx.out(`${head} stopped. Start it with: npx scrutifai start`); return true; }
  ctx.out(`${head} ${i.url}`);
  const dockerVersion = await dk(ctx, docker, ['info', '--format', '{{.ServerVersion}}']);
  const dockerVer = dockerVersion.code === 0 ? dockerVersion.stdout.trim().split(/\s+/).at(-1) : '';
  const dockerPart = dockerVer ? `, Docker ${dockerVer}` : '';
  ctx.out(`  Versions: ScrutifAI ${releaseOf(ctx.env).version}${dockerPart}`);
  const order = Object.keys(PARTS);
  const place = (s: Service) => (order.indexOf(s.Service!) + 1) || order.length + 1;
  for (const s of services.sort((a, b) => place(a) - place(b))) {
    const name = partName(s.Service!);
    ctx.out(`  ${(name[0]!.toUpperCase() + name.slice(1)).padEnd(17)} ${plainState(s)}`);
  }
  const runs = (await listOwn(ctx, docker, i, 'run')) ?? [];
  ctx.out(`  Computers running now: ${runs.length} of ${i.slots}`);
  ctx.out('  Open it with: npx scrutifai open');
  return true;
}
