// This PC's own desktop image, `scrutifai-desktop:local`: the set of programs every computer on this PC starts with.
// Each PC builds it once, from the base image, this PC's own proxy certificate (public part only) and the app packs
// its owner chose (images/local/README.md is the contract with the people who make the base and the packs).
//
// The choice is kept in ~/.scrutifai/local/apps.json, with a hash of everything the image was built from. `up` builds
// again only when the image is missing or that hash changed: another choice, a new version of a chosen pack, a new
// base, another certificate.
//
// The build folder (~/.scrutifai/local/image-build) holds only what the build needs: the Dockerfile, the public
// certificate and the files of the chosen packs. The private key is never copied there. Nothing from a pack runs on
// this PC: its install.sh runs inside the Docker build only.
//
// One build at a time on a PC: a small file (apps-build.json) names the process that builds, and the line it last
// said, for the app's own page.
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { uptime } from 'node:os';
import { dirname, join } from 'node:path';
import { MIXED, publicCertificate } from './cert.ts';
import { badName, dk, lastLines } from './docker.ts';
import { downloadParts } from './download.ts';
import type { Ctx } from './env.ts';
import { pruneCommunity } from './community.ts';
import { BASE_NAME,
  allPacks, ChoiceError, findPack, imagesDir, PACK_ID, readFragments, renderDockerfile, resolveChoice, sayable, sizeText,
  type Choice, type Pack, type Packs,
} from './packs.ts';
import { partName, releaseOf } from './release.ts';

/** The image the computers of this PC start from. */
export const LOCAL_IMAGE = 'scrutifai-desktop:local';

const APPS_FILE = 'apps.json';
const LOCK_FILE = 'apps-build.json';
const BUILD_DIR = 'image-build';
const IMAGE_ID = /^sha256:[0-9a-f]{64}$/;
const PACK_FILES_MAX = 2000;
const PACK_BYTES_MAX = 64 * 1024 * 1024;

// -- what people read -----------------------------------------------------------------------------------------------

export const SAY = {
  noList: 'This copy of ScrutifAI has no list of programs for the computers. Install ScrutifAI again.',
  // `why`: a copy from before a release downloads nothing. A released copy does, but not a starting set the
  // install's settings file names itself.
  noBase: (base: string, why: 'early' | 'named' | 'again') => [
    `The starting set of programs for your computers (${base}) is not on this PC yet.`,
    why === 'early' ? 'Downloading it is not available in this early version. Build it first: see "Build the images" in docs/install.md.'
      : why === 'named' ? 'The settings file of this install names it itself, so ScrutifAI does not download it. Build it first: see "Build the images" in docs/install.md.'
        : 'Start ScrutifAI again to download it.',
  ],
  defaulted: 'Your computers get the recommended programs. To choose others, run: npx scrutifai apps',
  // The desktop app: it opens after minutes, not after a long download. Its page Programs adds the rest.
  basicForNow: 'Your computers get the basic programs for now. To add more, open Programs in ScrutifAI.',
  question: 'Which programs should your computers have?',
  pick: 'Type 1, 2 or 3 and press Enter. Enter alone means Recommended: ',
  pickAgain: 'Type 1, 2 or 3.',
  noneOfThree: 'None of the answers was 1, 2 or 3, so your computers get the basic programs. To choose others, run: npx scrutifai apps',
  list: 'Type the numbers of the programs you want, with commas between them, then press Enter: ',
  nonePicked: 'Nothing was picked, so your computers get the basic programs.',
  basic: 'a browser, LibreOffice, Python and the everyday tools',
  starting: (n: number, mb: number) => (n
    ? `Setting up ${n} program${n === 1 ? '' : 's'} for your computers${mb ? `, about ${sizeText(mb)} on your disk` : ''}. This is done once. It downloads a lot and can take a long time.`
    : 'Setting up your computers. This is done once and takes a few minutes.'),
  getting: (name: string, k: number, n: number) => `Getting ${name}, ${k} of ${n}`,
  finishing: 'Finishing up.',
  packFailed: (name: string) => `${name} could not be installed. Your computers will work without it.`,
  packReason: (why: string) => `What went wrong: ${why}`,
  packWithout: (name: string, needs: string) => `${name} was left out too: it needs ${needs}.`,
  packAgain: (id: string) => `To try again later, run: npx scrutifai apps add ${id}`,
  packAgainApp: 'To try again later, open Programs in ScrutifAI.',
  keptOld: 'The programs for your computers could not be changed this time, so your computers keep the programs they had. To try again, open Programs in ScrutifAI.',
  failed: 'The programs for your computers could not be set up. Docker said:',
  done: (names: string[]) => (names.length ? `Your computers now have: ${names.join(', ')}.` : 'Your computers have the basic programs.'),
  busy: 'The programs for your computers are being set up in another window. Wait until that is done, then try again.',
  gone: (ids: string[]) => (ids.length === 1
    ? `This program is no longer in ScrutifAI's list, so it was left out: ${ids[0]}.`
    : `These programs are no longer in ScrutifAI's list, so they were left out: ${ids.join(', ')}.`),
  unknown: (typed: string) => `There is no program called ${typed}. See the list with: npx scrutifai apps`,
  badCert: (dir: string) => `The certificate file in ${dir} cannot be used. Delete that folder, then run: npx scrutifai start`,
  badCertApp: (dir: string) => `The certificate file in ${dir} cannot be used. Delete that folder, then press Try again.`,
  again: 'Try again with: npx scrutifai start',
  againApp: 'Press Try again.',
  mixedCert: (dir: string) => [MIXED, `They are in ${dir}. Put back the two that belong together, or delete that folder and run this again: npx scrutifai start`],
  mixedCertApp: (dir: string) => [MIXED, `They are in ${dir}. Put back the two that belong together, or delete that folder and press Try again.`],
  // For the app's page: the same, without the full path of a folder of this PC.
  badCertPage: 'The certificate file of this PC cannot be used. It is in the folder .scrutifai/local/certs of your user folder.',
  mixedCertPage: `${MIXED} They are in the folder .scrutifai/local/certs of your user folder.`,
} as const;

// -- the saved choice -----------------------------------------------------------------------------------------------

export interface Built {
  /** The hash of everything the image was built from (the choice as it was wanted, failed packs included). */
  hash: string;
  /** The packs that are in the image, in build order. */
  packs: string[];
  /** The chosen packs that could not be installed, and so are not in it. */
  failed: string[];
  at: string;
  /** The id of the image that was built. The image under the name counts as this PC's own only while it has this
   *  id: a build that was cut off and ended later, or a hand, can put another image under the name. */
  id?: string;
  /** What the image stands on besides the programs: a hash of the starting set's id and this PC's certificate. An
   *  image is kept in place of a failed build (`keepOld`) only while both are still the same. */
  ground?: string;
}
export interface AppsState { choice?: Choice; built?: Built }

const ids = (v: unknown): string[] | null => (Array.isArray(v) && v.length <= 500 && v.every((x) => typeof x === 'string' && PACK_ID.test(x)) ? v as string[] : null);

/** The saved choice and what was built from it. Anything in the file that is not as this writes it is left out. */
export function readApps(dir: string): AppsState {
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(join(dir, APPS_FILE), 'utf8')); } catch { return {}; }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const f = raw as Record<string, unknown>;
  const s: AppsState = {};
  if (f.choice === 'recommended' || f.choice === 'basic') s.choice = f.choice;
  else if (ids(f.choice)) s.choice = ids(f.choice)!;
  const b = f.built as Record<string, unknown> | undefined;
  if (b && typeof b === 'object' && typeof b.hash === 'string' && /^[0-9a-f]{64}$/.test(b.hash) && ids(b.packs) && ids(b.failed)) {
    s.built = { hash: b.hash, packs: ids(b.packs)!, failed: ids(b.failed)!, at: typeof b.at === 'string' ? b.at.slice(0, 40) : '' };
    if (typeof b.id === 'string' && IMAGE_ID.test(b.id)) s.built.id = b.id;
    if (typeof b.ground === 'string' && /^[0-9a-f]{64}$/.test(b.ground)) s.built.ground = b.ground;
  }
  return s;
}

export function saveApps(dir: string, s: AppsState): void {
  const tmp = join(dir, `${APPS_FILE}.tmp`);
  writeFileSync(tmp, JSON.stringify(s, null, 2) + '\n', 'utf8');
  renameSync(tmp, join(dir, APPS_FILE));
}

// -- one build at a time ----------------------------------------------------------------------------------------------

/** The build this process runs now, by install folder: the line it last said. */
const BUILDING = new Map<string, { line: string }>();

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
}

/** A build of this install's image that is under way, in this process or another, with the line it last said. */
export function buildUnderWay(dir: string): { line: string; here: boolean } | null {
  const mine = BUILDING.get(dir);
  if (mine) return { line: mine.line, here: true };
  const path = join(dir, LOCK_FILE);
  try {
    const f = JSON.parse(readFileSync(path, 'utf8')) as { pid?: unknown; line?: unknown };
    const pid = Number(f.pid);
    // Written before this PC last started: that build is gone, whichever program has its process id now.
    if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid || statSync(path).mtimeMs < Date.now() - uptime() * 1000 || !alive(pid)) return null;
    return { line: typeof f.line === 'string' ? f.line.replace(/[^\x20-\x7e]/g, '').slice(0, 200) : '', here: false };
  } catch { return null; }
}

function lock(dir: string): { say: (line: string) => void; free: () => void } {
  const path = join(dir, LOCK_FILE);
  const state = { line: '' };
  BUILDING.set(dir, state);
  const write = () => { try { writeFileSync(path, JSON.stringify({ pid: process.pid, line: state.line })); } catch { /* the lock in memory still holds */ } };
  write();
  return {
    say: (line) => { state.line = line; write(); },
    free: () => { BUILDING.delete(dir); rmSync(path, { force: true }); },
  };
}

// -- what Docker says while it builds ---------------------------------------------------------------------------------

/** Reads the plain output of `docker build` as it comes (images/local/README.md section 7): which pack is being
 *  installed, when the last step starts, and which pack a failed build stopped at. A pack id read from the output
 *  counts only when it is one of the packs of this build. */
export class BuildWatch {
  private rest = '';
  private readonly steps = new Map<string, string>(); // Docker's step number -> pack id
  private readonly said = new Map<string, string>();  // step number -> the pack script's last line
  private readonly started = new Set<string>();
  private finishing = false;
  private errorStep: string | undefined;
  private errorId: string | undefined;
  private readonly ids: Set<string>;
  private readonly on: { start: (id: string) => void; finish: () => void };

  constructor(packIds: string[], on: { start: (id: string) => void; finish: () => void }) {
    this.ids = new Set(packIds);
    this.on = on;
  }

  feed(text: string): void {
    const lines = (this.rest + text).split(/\r?\n/);
    this.rest = lines.pop() ?? '';
    if (this.rest.length > 100_000) this.rest = '';
    for (const line of lines) this.line(line);
  }

  private line(line: string): void {
    const step = /^#(\d+) \[[^\]]*\] RUN .*\bbash \/packs\/([a-z0-9][a-z0-9-]{0,39})\/install\.sh\s*$/.exec(line);
    if (step && this.ids.has(step[2]!)) { this.steps.set(step[1]!, step[2]!); return; }
    if (!this.finishing && /^#\d+ \[[^\]]*\] RUN .*\bbash \/packs\/finish\.sh\b/.test(line)) {
      this.finishing = true;
      this.on.finish();
      return;
    }
    const out = /^#(\d+) [\d.]+ (pack(?: [a-z0-9-]+)?: .*)$/.exec(line);
    if (out) {
      const id = this.steps.get(out[1]!);
      if (id && /^pack [a-z0-9-]+: installing\s*$/.test(out[2]!)) {
        if (!this.started.has(id)) { this.started.add(id); this.on.start(id); }
      } else if (id) this.said.set(out[1]!, out[2]!);
      return;
    }
    const error = /^#(\d+) ERROR/.exec(line);
    if (error) this.errorStep = error[1];
    // Docker's own line, never a line a pack's script printed (those come after the step's number and a time).
    const named = /^(?:#\d+ )?ERROR: [^"]*process "[^"]*\bbash \/packs\/([a-z0-9][a-z0-9-]{0,39})\/install\.sh" did not complete/.exec(line);
    if (named && this.ids.has(named[1]!)) this.errorId = named[1];
  }

  /** The pack whose install step failed, or null when the build did not fail at a pack. */
  failed(): string | null {
    this.feed('\n');
    return this.errorId ?? (this.errorStep !== undefined ? this.steps.get(this.errorStep) : undefined) ?? null;
  }

  /** The failed pack's own last words, as plain text: "could not download ...". '' when it said nothing. */
  reason(id: string): string {
    const step = [...this.steps].find(([, v]) => v === id)?.[0];
    const said = step !== undefined ? this.said.get(step) ?? '' : '';
    return said.replace(/^pack(?: [a-z0-9-]+)?: /, '').replace(/[^\x20-\x7e]/g, '').trim().slice(0, 200);
  }
}

// -- the build folder and the hash ------------------------------------------------------------------------------------

interface ContextFile { rel: string; from: string }

/** The files of the build folder's packs/ part: lib.sh, finish.sh and every file of the chosen packs. Only plain
 *  files and folders: a link could point at any file of this PC, the private key included. One of ScrutifAI's own
 *  packs is read from the images folder, a community pack from the folder it was downloaded to (`Pack.dir`). */
function contextFiles(images: string, packIds: string[], packs: Packs): ContextFile[] {
  const files: ContextFile[] = ['lib.sh', 'finish.sh'].map((f) => ({ rel: `packs/${f}`, from: join(images, 'packs', f) }));
  for (const id of packIds) {
    if (!PACK_ID.test(id)) throw new ChoiceError('There is no program pack called that name.');
    let count = 0;
    let bytes = 0;
    const bad = () => new ChoiceError(`The files of the program pack "${id}" cannot be used: there are too many, or one is a link or not a plain file.`);
    const walk = (dir: string, rel: string, depth: number): void => {
      if (depth > 8) throw bad();
      for (const name of readdirSync(dir).sort()) {
        const from = join(dir, name);
        const st = lstatSync(from);
        if (st.isDirectory()) { walk(from, `${rel}/${name}`, depth + 1); continue; }
        if (!st.isFile()) throw bad();
        count += 1;
        bytes += st.size;
        if (count > PACK_FILES_MAX || bytes > PACK_BYTES_MAX) throw bad();
        files.push({ rel: `${rel}/${name}`, from });
      }
    };
    walk(packs.get(id)?.dir ?? join(images, 'packs', id), `packs/${id}`, 0);
  }
  return files;
}

const sha = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');

/** One hash of everything an image is built from. */
function inputsHash(baseId: string, dockerfile: string, certificate: string, files: ContextFile[]): string {
  return sha(JSON.stringify({ v: 1, base: baseId, dockerfile: sha(dockerfile), certificate: sha(certificate),
    files: files.map((f) => [f.rel, sha(readFileSync(f.from))]) }));
}

/** Make the build folder anew: the Dockerfile, the public certificate and the packs' files, copied as bytes. */
function writeContext(buildDir: string, dockerfile: string, certificate: string, files: ContextFile[]): void {
  rmSync(buildDir, { recursive: true, force: true });
  mkdirSync(buildDir, { recursive: true });
  writeFileSync(join(buildDir, 'Dockerfile'), dockerfile, 'utf8');
  writeFileSync(join(buildDir, 'proxy-ca.crt'), certificate, 'utf8');
  for (const f of files) {
    const to = join(buildDir, ...f.rel.split('/'));
    mkdirSync(dirname(to), { recursive: true });
    copyFileSync(f.from, to);
  }
}

// -- the question -----------------------------------------------------------------------------------------------------

const byCategory = (packs: Packs): Pack[] => [...packs.values()].sort((a, b) => a.category.localeCompare(b.category) || a.name.localeCompare(b.name));
const totalMb = (packIds: string[], packs: Packs): number => {
  const sizes = packIds.map((id) => packs.get(id)?.sizeMb ?? 0);
  return sizes.every((s) => s > 0) ? sizes.reduce((a, b) => a + b, 0) : 0;
};

/** One line of the list of packs: "Blender (1.4 GB): A full 3D suite ..." */
export function packLine(p: Pack, packs: Packs): string {
  const size = sizeText(p.sizeMb);
  const needs = p.needs.map((n) => packs.get(n)?.name ?? n);
  return `${p.name}${size ? ` (${size})` : ''}${p.summary ? `: ${p.summary}` : ''}`
    + (needs.length ? ` Needs ${needs.join(' and ')}.` : '') + (p.tested ? '' : ' Not tested yet, it may fail.');
}

/** Ask which programs the computers should have. null: there is nobody to ask. */
async function askChoice(ctx: Ctx, packs: Packs, say: (line: string) => void): Promise<Choice | null> {
  if (!ctx.ask) return null;
  const rec = resolveChoice('recommended', packs);
  const recMb = totalMb(rec, packs);
  say(SAY.question);
  say(`  1. Recommended: ${rec.map((id) => packs.get(id)!.name).join(', ') || 'the basic programs'}${recMb ? ` (about ${sizeText(recMb)})` : ''}`);
  say(`  2. Basic: ${SAY.basic} only`);
  say('  3. Pick from a list');
  let picked: string | undefined;
  for (let n = 0; n < 3 && picked === undefined; n++) {
    const a = await ctx.ask(SAY.pick);
    if (a === null) return null;
    const t = a.trim().toLowerCase();
    // The number or the whole word: "blender" is not an answer here, and must not count as "basic".
    if (t === '' || t === '1' || t === 'recommended') picked = 'recommended';
    else if (t === '2' || t === 'basic') picked = 'basic';
    else if (t === '3' || t === 'pick' || t === 'list') picked = 'list';
    else if (n < 2) say(SAY.pickAgain);
  }
  // No answer that counts: the small set, and a line that says so. Never a large download nobody chose.
  if (picked === undefined) { say(SAY.noneOfThree); return 'basic'; }
  if (picked === 'recommended') return 'recommended';
  if (picked === 'basic') return 'basic';
  const listed = byCategory(packs);
  let category = '';
  listed.forEach((p, n) => {
    if (p.category !== category) { category = p.category; say(''); say(category); }
    say(`${String(n + 1).padStart(4)}. ${packLine(p, packs)}`);
  });
  say('');
  for (let n = 0; n < 3; n++) {
    const a = await ctx.ask(SAY.list);
    if (a === null) return null;
    const tokens = a.split(/[,;]+/).map((t) => t.trim()).filter(Boolean);
    const chosen: string[] = [];
    let bad: string | undefined;
    for (const t of tokens) {
      const p = /^\d{1,4}$/.test(t) ? listed[Number(t) - 1] : findPack(packs, t);
      if (!p) { bad = t; break; }
      chosen.push(p.id);
    }
    if (bad !== undefined) { say(/^\d{1,4}$/.test(bad) ? `There is no program number ${bad}.` : SAY.unknown(sayable(bad))); continue; }
    if (!chosen.length) { say(SAY.nonePicked); return 'basic'; }
    return [...new Set(chosen)];
  }
  say(SAY.nonePicked);
  return 'basic';
}

/** A choice with names in it (what a person typed) as a choice of pack ids. */
export function namedChoice(choice: Choice, packs: Packs): Choice {
  if (!Array.isArray(choice)) return choice;
  const out: string[] = [];
  for (const typed of choice) {
    const p = typeof typed === 'string' ? findPack(packs, typed) : undefined;
    if (!p) throw new ChoiceError(SAY.unknown(sayable(typed)));
    if (!out.includes(p.id)) out.push(p.id);
  }
  return out;
}

// -- building ---------------------------------------------------------------------------------------------------------

/** What `ensureImage` needs of an install: its folder and its settings. */
export interface ImageInstall { dir: string; env: Record<string, string> }

export interface EnsureOptions {
  /** A new choice (`--apps`, `apps add`, the app's own page): the two words, pack ids or names. */
  apps?: Choice;
  /** `up`: when nothing was chosen yet, ask on the terminal if there is one. */
  ask?: boolean;
  /** What to take when nothing was chosen and nobody was asked or could be (default: Recommended). The desktop app
   *  takes Basic. A saved choice, `apps` and an answer to the question always come first. */
  otherwise?: 'recommended' | 'basic';
  /** The person is in the ScrutifAI desktop app (`up --host-app`): what to do next is said in the app's own words
   *  (its button Try again, its page Programs), never as a command for a terminal. */
  inApp?: boolean;
  /** The start of the desktop app: when the build fails as a whole and the image of the last build is still on
   *  this PC, on the same starting set and certificate, go on with it and say one line. The app then opens, and
   *  its page Programs is where the choice is changed or tried again. */
  keepOld?: boolean;
  /** Build again when a pack could not be installed the last time, even though nothing else changed. */
  retry?: boolean;
  /** Stops a build that is under way (Ctrl+C). */
  signal?: AbortSignal;
  /** Where the lines for the person go (default: ctx.out). */
  say?: (line: string) => void;
  /** Do not say why it could not be done: the caller shows the result's message itself (the app's own page). */
  quietFailure?: boolean;
}

export type EnsureResult =
  | { ok: true; /** a build ran */ built: boolean; /** the build failed and the last one is used (`keepOld`) */ kept?: true;
      choice: Choice; installed: string[]; failed: string[] }
  | { ok: false; stopped?: boolean; busy?: boolean; message: string };

async function imageId(ctx: Ctx, docker: string, image: string): Promise<string | null> {
  // the image's name is the third argument, before the options
  const r = await dk(ctx, docker, ['image', 'inspect', image, '--format', '{{.Id}}']);
  return r.code === 0 ? r.stdout.trim() : null;
}

/** Take the image the last build replaced off the disk, when nothing names it any more. A computer that still runs
 *  on it keeps it: Docker refuses to remove an image that is in use, and this never forces it. */
async function removeOld(ctx: Ctx, docker: string, oldId: string | null, newId: string | null): Promise<void> {
  if (!oldId || !newId || oldId === newId || !IMAGE_ID.test(oldId)) return;
  const tags = await dk(ctx, docker, ['image', 'inspect', oldId, '--format', '{{len .RepoTags}}']);
  if (tags.code !== 0 || tags.stdout.trim() !== '0') return;
  await dk(ctx, docker, ['image', 'rm', oldId]);
}

/** Make sure this PC's own desktop image is there and is what the owner chose. Builds it when it is missing or
 *  anything it is built from changed. Says what it does and what went wrong, in plain words. */
export async function ensureImage(ctx: Ctx, docker: string, inst: ImageInstall, o: EnsureOptions = {}): Promise<EnsureResult> {
  const say = o.say ?? ctx.out;
  // `hint`: what to type next, for someone at a terminal. It is said, but is not part of the message a page shows.
  // `page`: the message for a page, when the lines for the terminal name a folder of this PC by its full path.
  const no = (lines: string[], hint?: string, page?: string): EnsureResult => {
    if (!o.quietFailure) for (const l of hint ? [...lines, hint] : lines) say(l);
    return { ok: false, message: page ?? lines.join(' ') };
  };
  // The one name from the install's settings file that reaches Docker here: checked before Docker is given it.
  const namedBase = inst.env.SCRUTIFAI_DESKTOP_BASE_IMAGE;
  if (namedBase && !BASE_NAME.test(namedBase)) return no([badName('SCRUTIFAI_DESKTOP_BASE_IMAGE')]);
  const images = imagesDir(ctx);
  if (!images) return no([SAY.noList]);
  const packs = allPacks(images, inst.dir);
  let state = readApps(inst.dir);
  // A saved choice may name a program that a newer ScrutifAI no longer has. It is left out, said once and saved, so
  // the start goes on with the rest.
  if (o.apps === undefined && Array.isArray(state.choice) && state.choice.some((id) => !packs.has(id))) {
    const kept = state.choice.filter((id) => packs.has(id));
    const gone = state.choice.filter((id) => !packs.has(id) && typeof id === 'string' && PACK_ID.test(id));
    if (gone.length) say(SAY.gone(gone));
    state = { ...state, choice: kept.length ? kept : 'basic' };
    saveApps(inst.dir, state);
  }

  let choice: Choice | undefined;
  let wanted: string[];
  try {
    choice = o.apps !== undefined ? namedChoice(o.apps, packs) : state.choice;
    if (choice === undefined) {
      if (o.ask) {
        // Ctrl+C before or at the question: nothing is chosen and nothing is asked.
        if (o.signal?.aborted) return { ok: false, stopped: true, message: '' };
        choice = (await askChoice(ctx, packs, say)) ?? undefined;
        if (o.signal?.aborted) return { ok: false, stopped: true, message: '' };
      }
      if (choice === undefined) {
        choice = o.otherwise ?? 'recommended';
        say(choice === 'basic' ? SAY.basicForNow : SAY.defaulted);
      }
    }
    wanted = resolveChoice(choice, packs);
  } catch (e) {
    if (e instanceof ChoiceError) return no([e.message]);
    throw e;
  }

  const release = releaseOf(ctx.env);
  const base = inst.env.SCRUTIFAI_DESKTOP_BASE_IMAGE || partName(release, 'base');
  let baseId = await imageId(ctx, docker, base);
  // The choice is kept for the next start, when the base may be there.
  const keepChoice = () => { if (o.apps !== undefined || state.choice === undefined) saveApps(inst.dir, { ...state, choice }); };
  if (baseId === null && release.registry && !inst.env.SCRUTIFAI_DESKTOP_BASE_IMAGE) {
    // The release's own starting set, by the name this command builds itself: never a name from the install's file.
    const got = await downloadParts(ctx, docker, release, ['base'], { signal: o.signal, say });
    if (!got.ok) {
      keepChoice();
      return got.stopped ? { ok: false, stopped: true, message: '' } : no(got.lines, got.hint);
    }
    baseId = await imageId(ctx, docker, base);
  }
  if (baseId === null) {
    keepChoice();
    return no(SAY.noBase(base, !release.registry ? 'early' : inst.env.SCRUTIFAI_DESKTOP_BASE_IMAGE ? 'named' : 'again'));
  }

  let certificate: string;
  let files: ContextFile[];
  let dockerfile: string;
  const fragments = readFragments(images);
  try {
    certificate = publicCertificate(join(inst.dir, 'certs'));
  } catch (e) {
    const dir = join(inst.dir, 'certs');
    return (e as Error).message === MIXED
      ? no((o.inApp ? SAY.mixedCertApp : SAY.mixedCert)(dir), undefined, SAY.mixedCertPage)
      : no([(o.inApp ? SAY.badCertApp : SAY.badCert)(dir)], undefined, SAY.badCertPage);
  }
  try {
    files = contextFiles(images, wanted, packs);
    dockerfile = renderDockerfile(base, wanted, fragments.certificate, fragments.finish);
  } catch (e) {
    if (e instanceof ChoiceError) return no([e.message]);
    throw e;
  }
  const hash = inputsHash(baseId, dockerfile, certificate, files);
  const ground = sha(JSON.stringify({ v: 1, base: baseId, certificate: sha(certificate) }));
  const oldId = await imageId(ctx, docker, LOCAL_IMAGE);
  const current = oldId !== null && state.built?.hash === hash && state.built.id === oldId && !(o.retry && state.built.failed.length);
  if (current) {
    if (o.apps !== undefined || state.choice === undefined) saveApps(inst.dir, { ...state, choice });
    if (o.apps !== undefined) pruneCommunity(inst.dir, wanted);
    return { ok: true, built: false, choice, installed: state.built!.packs, failed: state.built!.failed };
  }
  if (buildUnderWay(inst.dir)) return no([SAY.busy]);

  const held = lock(inst.dir);
  const tell = (line: string) => { held.say(line); say(line); };
  try {
    saveApps(inst.dir, { ...state, choice });
    const buildDir = join(inst.dir, BUILD_DIR);
    writeContext(buildDir, dockerfile, certificate, files);
    tell(SAY.starting(wanted.length, totalMb(wanted, packs)));
    const nameOf = (id: string) => packs.get(id)?.name ?? id;
    let now = wanted;
    const failed: string[] = [];
    for (;;) {
      const watch = new BuildWatch(now, {
        start: (id) => tell(SAY.getting(nameOf(id), wanted.indexOf(id) + 1, wanted.length)),
        finish: () => tell(SAY.finishing),
      });
      // BuildKit, for `RUN --mount`. Nothing is fetched by this call, and that rests on two things: the base is on
      // this PC (checked above, and downloaded first when the release says so), and Docker's default builder
      // reads FROM out of this PC's own images (a build does not look for a newer one unless --pull is given, and
      // it is not). A person who made another builder their default (a "docker-container" builder) would not see
      // the local base: the build then fails with Docker's own words, it does not take another image.
      const r = await dk(ctx, docker, ['build', '--progress=plain', '-t', LOCAL_IMAGE, '-f', join(buildDir, 'Dockerfile'), buildDir],
        { signal: o.signal, onOutput: (t) => watch.feed(t), env: { DOCKER_BUILDKIT: '1' } });
      if (o.signal?.aborted) return { ok: false, stopped: true, message: '' };
      if (r.code === 0) break;
      const bad = watch.failed();
      if (!bad || !now.includes(bad)) {
        // A failed build leaves the image under the name as it was. The saved state keeps the new choice and the
        // old build, which is what the list of programs then shows: chosen, and not on the computers yet.
        if (o.keepOld && oldId !== null && state.built?.id === oldId && state.built.ground === ground) {
          tell(SAY.keptOld);
          return { ok: true, built: false, kept: true, choice, installed: state.built.packs, failed: state.built.failed };
        }
        return no([SAY.failed, lastLines(r.stderr || r.stdout)], o.inApp ? SAY.againApp : SAY.again);
      }
      // Leave the pack out, and with it the packs that need it. The packs before it come from Docker's cache.
      const out = new Set([bad]);
      for (let grew = true; grew;) {
        grew = false;
        for (const id of now) {
          if (!out.has(id) && packs.get(id)!.needs.some((n) => out.has(n))) { out.add(id); grew = true; }
        }
      }
      tell(SAY.packFailed(nameOf(bad)));
      const why = watch.reason(bad);
      if (why) tell(SAY.packReason(why));
      for (const id of now) if (id !== bad && out.has(id)) tell(SAY.packWithout(nameOf(id), packs.get(id)!.needs.filter((n) => out.has(n)).map(nameOf).join(' and ')));
      tell(o.inApp ? SAY.packAgainApp : SAY.packAgain(bad));
      failed.push(...now.filter((id) => out.has(id)));
      now = now.filter((id) => !out.has(id));
      writeFileSync(join(buildDir, 'Dockerfile'), renderDockerfile(base, now, fragments.certificate, fragments.finish), 'utf8');
    }
    const newId = await imageId(ctx, docker, LOCAL_IMAGE);
    const built: Built = { hash, packs: now, failed, at: new Date().toISOString(), ground };
    if (newId !== null && IMAGE_ID.test(newId)) built.id = newId;
    saveApps(inst.dir, { choice, built });
    // A new choice was built: the community packs that are no longer part of it leave this PC.
    if (o.apps !== undefined) pruneCommunity(inst.dir, wanted);
    await removeOld(ctx, docker, oldId, newId);
    tell(SAY.done(now.map(nameOf)));
    return { ok: true, built: true, choice, installed: now, failed };
  } finally { held.free(); }
}

/** This PC's own image is there, and it is the one that was built (`built`, from the saved state). */
export async function imageThere(ctx: Ctx, docker: string, built: Built | undefined): Promise<boolean> {
  const id = await imageId(ctx, docker, LOCAL_IMAGE);
  return id !== null && built?.id === id;
}

/** For tests: where the build folder and the lock file of an install are. */
export const buildDirOf = (dir: string) => join(dir, BUILD_DIR);
export const lockFileOf = (dir: string) => join(dir, LOCK_FILE);
export const hasAppsFile = (dir: string) => existsSync(join(dir, APPS_FILE));
