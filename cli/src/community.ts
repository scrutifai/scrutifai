// The community list: packs that other people made, on a public list (the repository scrutifai/packs). A PC's owner
// can add one to the computers of their own PC. ScrutifAI's servers never install one.
//
// The list is one JSON file (index.json). For every pack it names each of the pack's files with its size and sha256.
// The files are next to the list, under packs/<id>/. This PC reads the list itself and checks every file against it,
// so a file that changed after the list was made is refused. Nothing the app's page sends is trusted here: the page
// gives a pack id and nothing else.
//
// Safety. ScrutifAI does not check what a community pack does. Its install.sh runs inside the Docker build of this
// PC's desktop image, and its programs run inside the computers, never on this PC itself. What is checked here is only
// that the files are the ones the list names, that they are plain files with plain names, and that the pack does not
// take the name of one of ScrutifAI's own packs. The person is told so, and has to say yes, before anything is
// downloaded (apps.ts on the command line, the warning box on the app's page).
//
// Where the list is: SCRUTIFAI_COMMUNITY_PACKS_URL, in this command's environment or the install's settings file
// (the server reads the same setting to show the list). An empty value switches the list off. It must be an
// https:// address. A plain http:// one counts only on this PC itself (a developer's own copy of the list).
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { COMMUNITY_DIR, PACK_ID, type Packs } from './packs.ts';

export const LIST_URL = 'https://raw.githubusercontent.com/scrutifai/packs/main/index.json';
export const LIST_PAGE = 'https://github.com/scrutifai/packs';
export const SETTING = 'SCRUTIFAI_COMMUNITY_PACKS_URL';

const LIST_BYTES_MAX = 2 * 1024 * 1024;
const PACKS_MAX = 2000;
const FILES_MAX = 200;
const PACK_BYTES_MAX = 16 * 1024 * 1024;
const NEEDS_DEPTH_MAX = 20;
const SHA = /^[0-9a-f]{64}$/;
// One part of a file's path: letters, digits and . _ - only. Never `.` or `..`, so a path cannot leave its folder.
const PART = /^[A-Za-z0-9._-]{1,80}$/;
const AUTHOR = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;
const plain = (max: number) => new RegExp(`^[^\\p{C}\\p{Zl}\\p{Zp}]{1,${max}}$`, 'u');
const NAME = plain(60);
const SUMMARY = plain(200);
const REASON = plain(200);
const WORDS = ['recommended', 'basic'];

export const SAY = {
  off: 'The community list is switched off on this PC.',
  badSetting: `The address of the community list cannot be used. It must start with https://. Correct the line ${SETTING} in the settings file of this install, or take it out.`,
  unreachable: 'The community list cannot be reached right now. Check the internet connection, then try again.',
  badList: 'The community list could not be read. Try again later.',
  unknown: (id: string) => `There is no community program called "${id}". See the list with: npx scrutifai apps community`,
  removed: (name: string, reason: string) => `${name} was taken off the community list: ${reason}${/[.!?]$/.test(reason) ? '' : '.'} It was not installed.`,
  ours: (id: string) => `${id} is one of ScrutifAI's own programs. Add it with: npx scrutifai apps add ${id}`,
  needsGone: (name: string, need: string) => `${name} needs "${need}", which is not in the community list. It was not installed.`,
  changed: (name: string) => `The files of ${name} are not the ones the community list names. They may have just changed. Try again in a few minutes.`,
  noDownload: (name: string) => `The files of ${name} could not be downloaded. Check the internet connection, then try again.`,
  getting: (name: string) => `Getting the files of ${name} from the community list.`,
  // The warning, before anything is downloaded. The app's page shows the same three sentences in its own box.
  warning: (names: string[], authors: string[]) => [
    `${and(names)} ${names.length === 1 ? 'is' : 'are'} made by ${authors.length ? and(authors) : 'someone else'}, not by ScrutifAI. ScrutifAI has not checked ${names.length === 1 ? 'it' : 'them'} for safety.`,
    `${names.length === 1 ? 'It' : 'They'} will be installed on the computers ScrutifAI runs on this PC. ${names.length === 1 ? 'It' : 'They'} can read the files you give those computers and use the internet from them.`,
    `Install ${names.length === 1 ? 'it' : 'them'} only if you trust ${authors.length > 1 ? 'their authors' : names.length === 1 ? 'its author' : 'their author'}.`,
  ],
  question: 'Type yes and press Enter to install: ',
  notNow: 'Nothing was installed.',
  nobodyToAsk: (ids: string[]) => `To install without the question, add --yes: npx scrutifai apps add ${ids.map((id) => `community/${id}`).join(' ')} --yes`,
} as const;

function and(names: string[]): string {
  return names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : names[0] ?? '';
}

/** What went wrong, in a sentence for the person. */
export class CommunityError extends Error {}

export interface ListFile { path: string; sha256: string; size: number }
export interface Entry {
  id: string; name: string; summary: string; category: string; version: string; sizeMb: number;
  licence: string; source: string; author: string; tested: boolean; needs: string[]; apps: string[];
  files: ListFile[];
}
export interface CommunityList {
  /** Where the list was read from. The packs' files are under packs/<id>/ next to it. */
  url: string;
  packs: Map<string, Entry>;
  /** Packs that were taken off the list, with the reason. One of these is never installed. */
  removed: Map<string, string>;
}

type Fetch = typeof fetch;
export interface Net { fetch?: Fetch; signal?: AbortSignal }

/** The address of the list for this command, null when the list is switched off. Throws when the setting cannot be
 *  used. `settings`: the install's own settings file, when there is an install. */
export function listUrl(env: NodeJS.ProcessEnv, settings: Record<string, string> = {}): string | null {
  const set = env[SETTING] ?? settings[SETTING];
  if (set === undefined) return LIST_URL;
  const value = set.trim();
  if (!value) return null;
  let url: URL;
  try { url = new URL(value); } catch { throw new CommunityError(SAY.badSetting); }
  const onThisPc = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (url.username || url.password || url.hash || !(url.protocol === 'https:' || (url.protocol === 'http:' && onThisPc))) {
    throw new CommunityError(SAY.badSetting);
  }
  return url.href;
}

/** At most `max` bytes of an answer. null: it is longer, so it is not what was asked for. */
async function bodyOf(res: Response, max: number): Promise<Buffer | null> {
  // A compressed answer states the length of its compressed form, which for a file of a few bytes is the longer
  // one. What is read below is the file itself, and that is counted in every case.
  const declared = res.headers.get('content-encoding') ? NaN : Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > max) return null;
  if (!res.body) return Buffer.alloc(0);
  const parts: Buffer[] = [];
  let total = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) { await reader.cancel().catch(() => undefined); return null; }
    parts.push(Buffer.from(value));
  }
  return Buffer.concat(parts);
}

async function get(url: string, max: number, net: Net): Promise<Buffer | null | 'unreachable'> {
  const timeout = AbortSignal.timeout(30_000);
  const signal = net.signal ? AbortSignal.any([net.signal, timeout]) : timeout;
  try {
    // No redirect is followed: the list and its files are served from the address that was asked, or not at all.
    const res = await (net.fetch ?? fetch)(url, { redirect: 'error', signal, headers: { accept: 'application/json, text/plain, */*' } });
    if (!res.ok) { await res.body?.cancel().catch(() => undefined); return 'unreachable'; }
    return await bodyOf(res, max);
  } catch { return 'unreachable'; }
}

const str = (v: unknown, ok: RegExp, otherwise = ''): string => (typeof v === 'string' && ok.test(v) ? v : otherwise);
const isObj = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

/** A file's path inside its pack, as the list may name it: plain parts with `/` between them, at most 8 folders deep. */
export function plainPath(path: unknown): path is string {
  if (typeof path !== 'string' || path.length > 400) return false;
  const parts = path.split('/');
  return parts.length <= 9 && parts.every((p) => PART.test(p) && p !== '.' && p !== '..');
}

/** One pack of the list, or null when the list's text for it cannot be used. */
function entryOf(raw: unknown): Entry | null {
  if (!isObj(raw)) return null;
  const id = raw.id;
  if (typeof id !== 'string' || !PACK_ID.test(id) || WORDS.includes(id)) return null;
  const name = str(raw.name, NAME);
  if (!name) return null;
  const needs = raw.needs === undefined ? [] : raw.needs;
  if (!Array.isArray(needs) || needs.length > 50 || needs.some((n) => typeof n !== 'string' || !PACK_ID.test(n) || n === id)) return null;
  if (!Array.isArray(raw.files) || raw.files.length > FILES_MAX) return null;
  const files: ListFile[] = [];
  const seen = new Set<string>();
  let bytes = 0;
  for (const f of raw.files) {
    if (!isObj(f) || !plainPath(f.path) || typeof f.sha256 !== 'string' || !SHA.test(f.sha256)) return null;
    if (typeof f.size !== 'number' || !Number.isInteger(f.size) || f.size < 0) return null;
    // Windows and macOS do not tell A.txt from a.txt: two such names would be one file on this PC.
    const key = f.path.toLowerCase();
    if (seen.has(key)) return null;
    seen.add(key);
    bytes += f.size;
    if (bytes > PACK_BYTES_MAX) return null;
    files.push({ path: f.path, sha256: f.sha256, size: f.size });
  }
  if (!seen.has('pack.json') || !seen.has('install.sh')) return null;
  const size = raw.size_mb;
  return {
    id, name,
    summary: str(raw.summary, SUMMARY),
    category: str(raw.category, NAME, 'Other'),
    version: str(raw.version, /^[A-Za-z0-9][A-Za-z0-9._+~:-]{0,39}$/),
    sizeMb: typeof size === 'number' && Number.isInteger(size) && size >= 0 && size <= 500_000 ? size : 0,
    licence: str(raw.licence, plain(80)),
    source: str(raw.source, plain(120)),
    author: str(raw.author, AUTHOR),
    tested: raw.tested === true,
    needs: needs as string[],
    apps: (Array.isArray(raw.apps) ? raw.apps : []).filter((a): a is string => typeof a === 'string' && NAME.test(a)).slice(0, 50),
    files,
  };
}

/** The list's text as a list. Entries that cannot be used are left out. Throws when the whole text is not a list. */
export function parseList(text: string, url: string): CommunityList {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { throw new CommunityError(SAY.badList); }
  if (!isObj(raw) || raw.format !== 1 || !Array.isArray(raw.packs) || raw.packs.length > PACKS_MAX) throw new CommunityError(SAY.badList);
  const removed = new Map<string, string>();
  for (const r of Array.isArray(raw.removed) ? raw.removed.slice(0, PACKS_MAX) : []) {
    if (isObj(r) && typeof r.id === 'string' && PACK_ID.test(r.id)) removed.set(r.id, str(r.reason, REASON, 'no reason was given'));
  }
  const packs = new Map<string, Entry>();
  for (const p of raw.packs) {
    const e = entryOf(p);
    if (e && !removed.has(e.id) && !packs.has(e.id)) packs.set(e.id, e);
  }
  return { url, packs, removed };
}

/** Read the list from where it is published. */
export async function fetchList(url: string, net: Net = {}): Promise<CommunityList> {
  const body = await get(url, LIST_BYTES_MAX, net);
  if (body === 'unreachable') throw new CommunityError(SAY.unreachable);
  if (body === null) throw new CommunityError(SAY.badList);
  return parseList(body.toString('utf8'), url);
}

/** The community packs to download for `ids`: each one and the community packs it needs, the needed ones first.
 *  `ours`: ScrutifAI's own packs, which a community pack may need and can never replace. Throws the sentence that says
 *  why one of them cannot be installed. */
export function wantedFrom(list: CommunityList, ids: string[], ours: Packs): Entry[] {
  const out: Entry[] = [];
  const add = (id: string, by: Entry | null, depth: number): void => {
    if (out.some((e) => e.id === id)) return;
    const mine = ours.get(id);
    if (mine && !mine.community) {
      if (by) return; // one of ScrutifAI's own packs is needed: it is in the images folder already
      throw new CommunityError(SAY.ours(id));
    }
    if (list.removed.has(id)) throw new CommunityError(by ? SAY.needsGone(by.name, id) : SAY.removed(id, list.removed.get(id)!));
    const e = list.packs.get(id);
    if (!e || depth > NEEDS_DEPTH_MAX) throw new CommunityError(by ? SAY.needsGone(by.name, id) : SAY.unknown(id));
    for (const need of e.needs) add(need, e, depth + 1);
    if (!out.some((x) => x.id === id)) out.push(e);
  };
  for (const id of ids) add(id, null, 0);
  return out;
}

const sha256 = (data: Buffer) => createHash('sha256').update(data).digest('hex');

/** Download one pack into the install's own folder (<install>/community/<id>/), every file checked against the list.
 *  The folder is put in place only when every file is right: a download that stops halfway leaves the pack as it was. */
export async function downloadPack(list: CommunityList, entry: Entry, installDir: string, net: Net = {}): Promise<void> {
  const base = new URL(`packs/${entry.id}/`, list.url);
  const home = join(installDir, COMMUNITY_DIR);
  const tmp = join(home, `.new-${entry.id}-${process.pid}`);
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(tmp, { recursive: true });
  try {
    for (const f of entry.files) {
      const url = new URL(f.path, base);
      // The file is under the pack's own folder next to the list, whatever its name is.
      if (url.origin !== base.origin || !url.pathname.startsWith(base.pathname) || url.search || url.hash) throw new CommunityError(SAY.changed(entry.name));
      const body = await get(url.href, f.size, net);
      if (net.signal?.aborted) throw new CommunityError(SAY.notNow);
      if (body === 'unreachable') throw new CommunityError(SAY.noDownload(entry.name));
      if (body === null || body.byteLength !== f.size || sha256(body) !== f.sha256) throw new CommunityError(SAY.changed(entry.name));
      const to = join(tmp, ...f.path.split('/'));
      mkdirSync(dirname(to), { recursive: true });
      writeFileSync(to, body);
    }
    // The pack's own file must name the id it is listed under: the id is the folder's name and the build's step.
    let named: unknown;
    try { named = (JSON.parse(readFileSync(join(tmp, 'pack.json'), 'utf8')) as { id?: unknown }).id; } catch { named = undefined; }
    if (named !== entry.id) throw new CommunityError(SAY.changed(entry.name));
    const to = join(home, entry.id);
    rmSync(to, { recursive: true, force: true });
    renameSync(tmp, to);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** Take the community packs that are no longer chosen off this PC. `keep`: the ids the image is built from. */
export function pruneCommunity(installDir: string, keep: Iterable<string>): void {
  const home = join(installDir, COMMUNITY_DIR);
  if (!existsSync(home)) return;
  const kept = new Set(keep);
  let names: string[];
  try { names = readdirSync(home); } catch { return; }
  for (const name of names) {
    // Only this module's own folders: a pack's id, or what a download that was cut off left behind an hour ago or
    // more (a download that is under way now keeps its folder).
    let old = false;
    if (/^\.new-[a-z0-9-]{1,40}-\d{1,10}$/.test(name)) {
      try { old = statSync(join(home, name)).mtimeMs < Date.now() - 3_600_000; } catch { old = false; }
    }
    if ((PACK_ID.test(name) && !kept.has(name)) || old) {
      try { rmSync(join(home, name), { recursive: true, force: true }); } catch { /* it stays until the next time */ }
    }
  }
}
