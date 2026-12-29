// The app packs and the Dockerfile of a PC's own desktop image. Everything that depends on the exact format of
// images/packs and images/local is in this one file. The contract is images/local/README.md: for the same base and
// the same choice, `renderDockerfile` gives the same text as images/local/generate.py, byte for byte.
//
// A pack is a folder images/packs/<id>/ with pack.json and install.sh. Outside contributors write packs, so a
// pack.json is untrusted text:
// - a pack id counts only when it is plain (PACK_ID) and is the name of a real pack folder. That list of folders is
//   the allow-list. An id is checked against it before it gets near a file path or the Dockerfile text.
// - the texts people see (name, summary, category, version) are shown only when they are plain: no control or
//   formatting characters, a sane length. Anything else is replaced by a stand-in, never passed on.
// - nothing from a pack is ever run on this PC. install.sh runs only inside the Docker build.
//
// Where the packs are (`imagesDir`), first match:
// 1. SCRUTIFAI_IMAGES_DIR, a full path: a developer's own images folder (it holds local/ and packs/).
// 2. In a clone of the repository: its images/ folder, next to cli/.
// 3. In the published package: its own images/ folder (scripts/copy-assets.mjs copies images/local's two fragments
//    and images/packs there, package.json `files` lists it).
//
// Community packs (community.ts) are packs other people made, from the public list. A PC's owner downloads one into
// the install's own folder (<install>/community/<id>/), never into the images folder. `allPacks` reads both. A
// community pack can never take the id of one of ScrutifAI's own packs, and is never part of Recommended.
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { basename, isAbsolute, join, sep } from 'node:path';
import type { Ctx } from './env.ts';
import { PKG_ROOT } from './paths.ts';

/** A pack's id: lower-case letters, digits and `-`, at most 40, never starting with `-`. */
export const PACK_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
/** A base image name as Docker takes it. Nothing that could end the FROM line. */
export const BASE_NAME = /^[a-z0-9][a-z0-9._/:@-]{0,199}$/;
const HEADER = "# ScrutifAI made this file for this PC's own desktop image. It is written again at every build.\n";
/** The two words that are a choice of their own, so never a pack. */
const WORDS = ['recommended', 'basic'];
const PACK_JSON_MAX = 64 * 1024;
// Text a person reads: letters, digits, signs and spaces of any language, but no control or formatting character
// (\p{C} also covers the ones that reorder text on screen) and no line break.
const plain = (max: number) => new RegExp(`^[^\\p{C}\\p{Zl}\\p{Zp}]{1,${max}}$`, 'u');
const NAME = plain(60);
const SUMMARY = plain(200);
const VERSION = /^[A-Za-z0-9][A-Za-z0-9._+~:-]{0,39}$/;
const SIZE_MAX_MB = 500_000;

/** The choice cannot be built. The message is for the person at the PC. */
export class ChoiceError extends Error {}

export interface Pack {
  id: string;
  /** What people see: "Blender". The id when the pack's own name is not plain. */
  name: string;
  summary: string;
  category: string;
  version: string;
  /** Disk space the pack adds, measured by the image builder. 0: not measured yet. */
  sizeMb: number;
  recommended: boolean;
  needs: string[];
  /** false: the image builder has not built and started this pack yet, so it may fail. */
  tested: boolean;
  /** The names of the pack's programs (the plain ones). */
  apps: string[];
  /** Only on a pack from the community list: it was made by someone else and ScrutifAI has not checked it. */
  community?: true;
  /** Only on a community pack: who added it to the list (a GitHub name), or '' when the pack does not say. */
  author?: string;
  /** Only on a community pack: its folder on this PC. ScrutifAI's own packs are in the images folder. */
  dir?: string;
}
export type Packs = Map<string, Pack>;
/** Recommended (every pack marked so), Basic (none), or pack ids. */
export type Choice = 'recommended' | 'basic' | string[];

const isFile = (p: string) => { try { return lstatSync(p).isFile(); } catch { return false; } };
const isDir = (p: string) => { try { return lstatSync(p).isDirectory(); } catch { return false; } };

function holdsImages(dir: string): boolean {
  return isFile(join(dir, 'local', 'certificate.dockerfile')) && isFile(join(dir, 'local', 'finish.dockerfile'))
    && isFile(join(dir, 'packs', 'lib.sh')) && isFile(join(dir, 'packs', 'finish.sh'));
}

/** The folder with local/ (the two Dockerfile fragments) and packs/, or null when this copy of ScrutifAI has none. */
export function imagesDir(ctx: Ctx): string | null {
  const named = ctx.env.SCRUTIFAI_IMAGES_DIR;
  if (named) return isAbsolute(named) && holdsImages(named) ? named : null;
  // A clone: cli/ with the repo's images/ and deploy/ beside it. A published package is never in a folder named cli
  // outside node_modules with those beside it, so a stranger's folder next to an installed package is never read.
  const repo = join(PKG_ROOT, '..');
  if (basename(PKG_ROOT.replace(/[\\/]+$/, '')) === 'cli' && !PKG_ROOT.split(sep).includes('node_modules')
    && isFile(join(repo, 'deploy', 'open', 'docker-compose.yml')) && holdsImages(join(repo, 'images'))) {
    return join(repo, 'images');
  }
  const own = join(PKG_ROOT, 'images');
  return holdsImages(own) ? own : null;
}

/** The two pieces of Dockerfile text the image builder wrote: the certificate steps and the last settings. */
export function readFragments(images: string): { certificate: string; finish: string } {
  return {
    certificate: readFileSync(join(images, 'local', 'certificate.dockerfile'), 'utf8'),
    finish: readFileSync(join(images, 'local', 'finish.dockerfile'), 'utf8'),
  };
}

const text = (v: unknown, ok: RegExp, otherwise: string) => (typeof v === 'string' && ok.test(v) ? v : otherwise);

/** The folder inside an install that holds the community packs its owner downloaded. */
export const COMMUNITY_DIR = 'community';
const AUTHOR = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;

/** Every real pack folder: id -> pack. This is the allow-list a chosen id is checked against. A folder counts only
 *  with a plain id for a name, an install.sh, and a pack.json that names that same id and lists its needs as ids. */
export function loadPacks(packsDir: string): Packs {
  return readPacks(packsDir, false);
}

/** ScrutifAI's own packs and the community packs this install downloaded. One of ScrutifAI's own ids always means
 *  ScrutifAI's own pack: a community folder with that name is not read. */
export function allPacks(images: string, installDir: string | null | undefined): Packs {
  const packs = loadPacks(join(images, 'packs'));
  if (!installDir) return packs;
  for (const [id, p] of readPacks(join(installDir, COMMUNITY_DIR), true)) if (!packs.has(id)) packs.set(id, p);
  return packs;
}

function readPacks(packsDir: string, community: boolean): Packs {
  const packs: Packs = new Map();
  let names: string[];
  try { names = readdirSync(packsDir).sort(); } catch { return packs; }
  for (const id of names) {
    const dir = join(packsDir, id);
    if (!PACK_ID.test(id) || WORDS.includes(id) || !isDir(dir) || !isFile(join(dir, 'install.sh')) || !isFile(join(dir, 'pack.json'))) continue;
    let raw: unknown;
    try {
      if (lstatSync(join(dir, 'pack.json')).size > PACK_JSON_MAX) continue;
      raw = JSON.parse(readFileSync(join(dir, 'pack.json'), 'utf8'));
    } catch { continue; }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const p = raw as Record<string, unknown>;
    if (p.id !== id) continue;
    const needs = p.needs === undefined ? [] : p.needs;
    if (!Array.isArray(needs) || needs.some((n) => typeof n !== 'string' || !PACK_ID.test(n))) continue;
    const size = p.size_mb;
    const pack: Pack = {
      id,
      name: text(p.name, NAME, id),
      summary: text(p.summary, SUMMARY, ''),
      category: text(p.category, NAME, 'Other'),
      version: text(p.version, VERSION, ''),
      sizeMb: typeof size === 'number' && Number.isInteger(size) && size >= 0 && size <= SIZE_MAX_MB ? size : 0,
      recommended: !community && p.recommended === true,
      needs: needs as string[],
      tested: p.tested !== false,
      apps: (Array.isArray(p.apps) ? p.apps : [])
        .map((a) => (a && typeof a === 'object' ? (a as Record<string, unknown>).name : undefined))
        .filter((n): n is string => typeof n === 'string' && NAME.test(n)).slice(0, 50),
    };
    if (community) Object.assign(pack, { community: true, author: text(p.author, AUTHOR, ''), dir });
    packs.set(id, pack);
  }
  return packs;
}

/** A name someone typed, as it may be said back: plain letters and digits only, or "that name". */
export function sayable(v: unknown): string {
  return typeof v === 'string' && /^[A-Za-z0-9 ._()+-]{1,40}$/.test(v) ? `"${v}"` : 'that name';
}

/** The chosen packs in build order, with the packs they need added (README section 3).
 *  Order: recommended packs first, then the others, each group by id. A pack that needs another comes after it. So
 *  adding a pack that is not recommended never builds a recommended one again. */
export function resolveChoice(choice: Choice, packs: Packs): string[] {
  let chosen: unknown[];
  if (choice === 'recommended') chosen = [...packs.values()].filter((p) => p.recommended).map((p) => p.id);
  else if (choice === 'basic') chosen = [];
  else chosen = Array.isArray(choice) ? choice : [choice];
  for (const id of chosen) {
    if (typeof id !== 'string' || !PACK_ID.test(id) || !packs.has(id)) throw new ChoiceError(`There is no program pack called ${sayable(id)}.`);
  }
  const wanted = new Set<string>();
  const add = (id: string, trail: string[]): void => {
    if (trail.includes(id)) throw new ChoiceError(`The packs ${trail.join(', ')} need each other in a circle.`);
    if (!packs.has(id)) throw new ChoiceError(`The pack ${trail[trail.length - 1]} needs "${id}", which does not exist.`);
    wanted.add(id);
    for (const need of packs.get(id)!.needs) add(need, [...trail, id]);
  };
  for (const id of chosen as string[]) add(id, []);
  const ordered: string[] = [];
  const place = (id: string): void => {
    if (ordered.includes(id)) return;
    for (const need of [...packs.get(id)!.needs].sort()) place(need);
    ordered.push(id);
  };
  const rank = (id: string) => (packs.get(id)!.recommended ? 0 : 1);
  for (const id of [...wanted].sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0))) place(id);
  return ordered;
}

/** The Dockerfile text. `ids` come from `resolveChoice`; they and the base name are checked again here, so no caller
 *  can put other text into the file. `certificate` and `finish` are the two fragments' texts. */
export function renderDockerfile(base: string, ids: string[], certificate: string, finish: string): string {
  if (typeof base !== 'string' || !BASE_NAME.test(base)) throw new ChoiceError("The base image's name is not a valid image name.");
  for (const id of ids) {
    if (typeof id !== 'string' || !PACK_ID.test(id)) throw new ChoiceError(`There is no program pack called ${sayable(id)}.`);
  }
  for (const [name, part] of [['certificate', certificate], ['finish', finish]] as const) {
    if (!part.endsWith('\n') || part.includes('\r')) throw new ChoiceError(`The ${name} fragment must end with a line feed and have no carriage returns.`);
  }
  const step = (id: string) => `# pack: ${id}\n`
    + `RUN --mount=type=bind,source=packs/lib.sh,target=/packs/lib.sh --mount=type=bind,source=packs/${id},target=/packs/${id}`
    + ` --mount=type=cache,target=/cache bash /packs/${id}/install.sh\n`;
  return HEADER + `FROM ${base}\n` + certificate + ids.map(step).join('')
    + '# what this computer has\n'
    + `RUN --mount=type=bind,source=packs/finish.sh,target=/packs/finish.sh bash /packs/finish.sh${ids.map((i) => ` ${i}`).join('')}\n`
    + finish;
}

/** What `--apps` takes: `recommended`, `basic`, or names with commas between them. The names are not checked here. */
export function choiceFromText(value: string): Choice {
  const v = value.trim().toLowerCase();
  if (v === 'recommended' || v === 'basic') return v;
  return value.split(',').map((s) => s.trim()).filter(Boolean);
}

/** The pack someone means: its id, its name or the name of one of its programs, whatever the capitals. */
export function findPack(packs: Packs, typed: string): Pack | undefined {
  const t = typed.trim().toLowerCase();
  if (!t || t.length > 60) return undefined;
  if (PACK_ID.test(t) && packs.has(t)) return packs.get(t);
  const all = [...packs.values()];
  return all.find((p) => p.name.toLowerCase() === t) ?? all.find((p) => p.apps.some((a) => a.toLowerCase() === t));
}

/** A size for people: "350 MB", "1.4 GB". Nothing for a size that was not measured. */
export function sizeText(mb: number): string {
  if (!(mb > 0)) return '';
  if (mb < 1000) return `${Math.round(mb)} MB`;
  const gb = mb / 1000;
  return `${gb >= 10 ? Math.round(gb) : Math.round(gb * 10) / 10} GB`;
}
