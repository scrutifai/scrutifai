// Open folder, the part that writes: a team's saved files are copied out of ScrutifAI into a normal folder of the PC,
// <home>/ScrutifAI/<team name>/<computer>/..., with their real names. helper_folder.ts asks the server which files
// (ids only come from the page), this file decides where each one goes and fetches it.
//
// The rules, each with a test (test/folder-copy.test.ts):
//  - One fixed root, <home>/ScrutifAI. Every name from the server is cleaned (folder/names.ts), every folder on the
//    way is made by this file or must be a real folder (never a link), and after links are resolved the folder a file
//    goes to must be inside the root. Otherwise the file is not written.
//  - Only normal files and folders are made.
//  - A file that is there as ScrutifAI left it, and has not changed on the server, is not fetched again.
//  - A file that is there as ScrutifAI left it, and has changed on the server, is replaced.
//  - A file the person changed or put there is never deleted and never written over. When the team's file has
//    changed on the server too, or the person put a file there under a name the team also has, the copy from
//    ScrutifAI gets a number in its name, "report (2).pdf", as a download whose name is taken does. When the person
//    changed their copy and the team's file is as it was, nothing is copied for it.
//  - A file is fetched only from the install's own address, by the signed link the server gave for it. A link that
//    leads elsewhere is refused, and so is an answer that sends on to another address.
//  - A file is written under a part name first and gets its real name only when all of it is there, with the size
//    the server named. More bytes than that are never written.
//
// What ScrutifAI left is remembered in a record of its own, <home>/.scrutifai/folders/<team id>.json: the team's
// folder name, and for each file where it was put, its size and time on the server, and its time on the PC. The
// record is not in the person's folder, and the agents on this PC cannot reach it. Without it (deleted, or a first
// press) a file that is in the way counts as the person's.
import { randomBytes } from 'node:crypto';
import { createWriteStream, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync,
  utimesSync, writeFileSync, type Stats } from 'node:fs';
import { statfs } from 'node:fs/promises';
import { isAbsolute, join, relative } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { cleanName, nameKey, numbered } from './names.ts';

/** The folder in the person's home folder that holds every team's folder. */
export const ROOT_NAME = 'ScrutifAI';
/** The folder of a team whose name is empty after cleaning. */
export const NO_TEAM_NAME = 'Team';
/** Before more than this is copied, the person is asked once. */
export const BIG_BYTES = 2 * 1024 ** 3;
/** Two times within this are one time: some disks keep a file's time to 2 seconds only. */
const SAME_TIME_MS = 2000;
const MAX_COPIES = 999;
const MAX_DEPTH = 64;
const LANES = 4;
/** A file while it is fetched. One that an ended copy left behind is removed when its folder is used again. */
const PART = /^\.scrutifai-[0-9a-f]{12}\.part$/;

/** One file of the scope, as the server lists it (api/team_folder.py). `path`: the folders and the name below the
 *  team's folder. `time`: milliseconds. `url`: a signed link on the install's own address, as a path. */
export interface ServerFile { path: string[]; size: number; time: number; url: string }

/** What ScrutifAI left for one file. `to`: its place below the team's folder, parts joined by `/`. `size`, `time`:
 *  the file on the server then. `mtime`: the copy's own time on the PC, right after it was written. */
export interface Kept { to: string; size: number; time: number; mtime: number }
export interface FolderRecord { folder: string; files: Map<string, Kept> }

export function recordPath(home: string, teamId: string): string {
  return join(home, '.scrutifai', 'folders', `${teamId}.json`);
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const isTime = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;

/** The parts of a place below the team's folder, or null when any part is not a name this file would have made. */
function partsOf(to: unknown): string[] | null {
  if (typeof to !== 'string' || !to) return null;
  const parts = to.split('/');
  return parts.length <= MAX_DEPTH && parts.every((p) => p !== '' && p !== '.' && p !== '..' && cleanName(p, '') === p) ? parts : null;
}

/** The record of a team's folder. A missing or broken one reads as none: then nothing on the PC counts as ScrutifAI's. */
export function readRecord(home: string, teamId: string): FolderRecord | null {
  try {
    const v: unknown = JSON.parse(readFileSync(recordPath(home, teamId), 'utf8'));
    if (!isObj(v) || typeof v.folder !== 'string' || !isObj(v.files)) return null;
    const files = new Map<string, Kept>();
    for (const [key, k] of Object.entries(v.files)) {
      if (isObj(k) && partsOf(k.to) && isCount(k.size) && isTime(k.time) && isTime(k.mtime)) {
        files.set(key, { to: k.to as string, size: k.size, time: k.time, mtime: k.mtime });
      }
    }
    return { folder: v.folder, files };
  } catch { return null; }
}

export function writeRecord(home: string, teamId: string, record: FolderRecord): void {
  const path = recordPath(home, teamId);
  mkdirSync(join(home, '.scrutifai', 'folders'), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify({ folder: record.folder, files: Object.fromEntries(record.files) }), { encoding: 'utf8', mode: 0o600 });
  renameSync(tmp, path);
}

function look(path: string): Stats | null {
  try { return lstatSync(path); } catch { return null; }
}

/** A folder that is really there: not a file, and not a link to somewhere else. */
function realFolder(path: string): boolean {
  const st = look(path);
  return !!st && st.isDirectory() && !st.isSymbolicLink();
}

/** `child` is `parent` or inside it. Both are full paths with their links resolved. */
export function inside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/** The root, <home>/ScrutifAI, made when it is not there, with its links resolved. Throws when something that is
 *  not a folder has that name. */
export function openRoot(home: string): string {
  const root = join(home, ROOT_NAME);
  mkdirSync(root, { recursive: true });
  return realpathSync(root);
}

/** The day of a time as this PC's calendar has it, "2026-12-31", or null when the value is not a time. The text is
 *  made here from a number: digits and dashes only, whatever the server sent. */
export function dayText(ms: unknown): string | null {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return null;
  const d = new Date(ms);
  const year = d.getFullYear();
  if (!Number.isInteger(year) || year < 2000 || year > 9999) return null;
  const two = (n: number) => String(n).padStart(2, '0');
  return `${year}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
}

/** The name of a new team folder. A team with a name of its own has that name, cleaned. A team that has only the
 *  name every team gets ("Team"), or none, says which team it is by the day it was started: "Team 2026-12-31". */
export function teamFolderName(teamName: unknown, started?: unknown): string {
  const own = cleanName(teamName, '');
  if (own && own !== NO_TEAM_NAME) return own;
  const day = dayText(started);
  return day ? `${NO_TEAM_NAME} ${day}` : NO_TEAM_NAME;
}

/** The team's own folder in the root: the one the record names when it is still there, otherwise a new one under
 *  the team's name (`teamFolderName`). A name that is taken (another team of that name, or a folder of the person's)
 *  is never shared: the new folder gets a number, "Grants (2)". `started`: when the team was made, in milliseconds.
 *  `fresh`: a new folder, so the old record's files do not count. */
export function teamFolder(root: string, record: FolderRecord | null, teamName: unknown, started?: unknown): { name: string; dir: string; fresh: boolean } {
  if (record && cleanName(record.folder, '') === record.folder && realFolder(join(root, record.folder))) {
    return { name: record.folder, dir: join(root, record.folder), fresh: false };
  }
  const base = teamFolderName(teamName, started);
  for (let n = 1; n <= MAX_COPIES; n++) {
    const name = numbered(base, n, true);
    try {
      mkdirSync(join(root, name)); // fails when anything has the name: a folder is never taken over
      return { name, dir: join(root, name), fresh: true };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
  }
  throw new Error('no free folder name');
}

/** One file to fetch. `dir`: the folders below the team's folder. `name`: the file's own cleaned name, and `n` the
 *  number it gets (1: none). `replace`: the copy ScrutifAI left there before is replaced. */
export interface Job { key: string; file: ServerFile; dir: string[]; name: string; n: number; replace: boolean }
export interface Planned {
  jobs: Job[];
  /** The bytes of the files to fetch. */
  bytes: number;
  /** Files nothing is fetched for: there already as they are on the server, or changed by the person while the
   *  team's file stayed as it was. */
  there: number;
  /** Files of the person's that are in the way of a copy: each is kept, and the copy gets a number. */
  yours: number;
  /** Files whose listing cannot be used (no name, a bad size). Never written. */
  refused: number;
}

function sameAsKept(st: Stats, k: Kept): boolean {
  return st.isFile() && st.size === k.size && Math.abs(st.mtimeMs - k.mtime) <= SAME_TIME_MS;
}

function checked(file: unknown): { parts: string[]; file: ServerFile } | null {
  if (!isObj(file) || !Array.isArray(file.path) || file.path.length < 1 || file.path.length > MAX_DEPTH) return null;
  if (!isCount(file.size) || !isTime(file.time) || typeof file.url !== 'string') return null;
  if (!file.path.every((p) => typeof p === 'string' && p !== '')) return null;
  return { parts: file.path.map((p) => cleanName(p)), file: file as unknown as ServerFile };
}

/** Decide, for every file of the scope, whether it is fetched and where it goes. Reads the team's folder, writes
 *  nothing there. A file that is there with the server's size and time and no record is taken as ScrutifAI's own
 *  (the record gets it). */
export function plan(teamDir: string, files: unknown[], record: FolderRecord): Planned {
  const out: Planned = { jobs: [], bytes: 0, there: 0, yours: 0, refused: 0 };
  const taken = new Set<string>(); // the places this press has given out, by `nameKey`
  for (const raw of files) {
    const ok = checked(raw);
    if (!ok) { out.refused++; continue; }
    const { parts, file } = ok;
    const key = file.path.join('/');
    const dir = parts.slice(0, -1);
    const name = parts[parts.length - 1];
    const kept = record.files.get(key);
    const keptParts = kept ? partsOf(kept.to) : null;
    let inTheWay = false;
    if (kept && keptParts && !taken.has(nameKey(kept.to))) {
      const st = look(join(teamDir, ...keptParts));
      if (st && sameAsKept(st, kept)) {
        taken.add(nameKey(kept.to));
        if (file.size === kept.size && file.time === kept.time) { out.there++; continue; }
        // ScrutifAI's own copy, and the file changed on the server: replaced where it is
        out.jobs.push({ key, file, dir: keptParts.slice(0, -1), name: keptParts[keptParts.length - 1], n: 1, replace: true });
        out.bytes += file.size;
        continue;
      }
      if (st && file.size === kept.size && file.time === kept.time) {
        // the person changed their copy, and the team's file is as it was when ScrutifAI left it: nothing is copied
        taken.add(nameKey(kept.to));
        out.there++;
        continue;
      }
      if (st) inTheWay = true; // the person's is different and the team's file changed too: the copy goes beside it
    }
    let placed = false;
    for (let n = 1; n <= MAX_COPIES && !placed; n++) {
      const to = [...dir, numbered(name, n)].join('/');
      if (taken.has(nameKey(to))) continue;
      const st = look(join(teamDir, ...dir, numbered(name, n)));
      if (!st) {
        out.jobs.push({ key, file, dir, name, n, replace: false });
        out.bytes += file.size;
      } else if (st.isFile() && st.size === file.size && Math.abs(st.mtimeMs - file.time) <= SAME_TIME_MS) {
        record.files.set(key, { to, size: file.size, time: file.time, mtime: st.mtimeMs });
        out.there++;
      } else {
        if (n === 1) inTheWay = true;
        continue;
      }
      taken.add(nameKey(to));
      placed = true;
    }
    if (!placed) out.refused++;
    else if (inTheWay) out.yours++;
  }
  return out;
}

/** The address of a file's link, or null: only a path on the install's own address (`origin`). */
export function linkOf(origin: string, url: unknown): string | null {
  if (typeof url !== 'string' || url.length > 8000 || !/^\/[^/\\]/.test(url) || /[\s\u0000-\u001f\u007f]/.test(url)) return null;
  try {
    const base = new URL(origin);
    const u = new URL(url, base);
    return u.origin === base.origin && !u.username && !u.password ? u.href : null;
  } catch { return null; }
}

/** The folders below the team's folder, made as they are needed. `folder(parts)` gives the full path, or null when
 *  a part that is there is not a real folder or the place is not inside the root once links are resolved. */
function folders(root: string, teamDir: string): (parts: string[]) => string | null {
  const known = new Map<string, string | null>();
  return (parts) => {
    const key = parts.join('/');
    const before = known.get(key);
    if (before !== undefined) return before;
    let dir: string | null = teamDir;
    for (const part of parts) {
      dir = join(dir, part);
      const st = look(dir);
      if (!st) {
        try { mkdirSync(dir); } catch { if (!realFolder(dir)) { dir = null; break; } }
      } else if (!st.isDirectory() || st.isSymbolicLink()) { dir = null; break; }
    }
    if (dir) {
      try {
        if (!inside(root, realpathSync(dir))) dir = null;
      } catch { dir = null; }
    }
    if (dir) {
      // part files an ended copy left here
      try {
        for (const name of readdirSync(dir)) {
          if (PART.test(name) && look(join(dir, name))?.isFile()) rmSync(join(dir, name), { force: true });
        }
      } catch { /* the folder is used all the same */ }
    }
    known.set(key, dir);
    return dir;
  };
}

export interface CopyOpts {
  /** The install's own address: the only place a file is fetched from. */
  origin: string;
  fetch: typeof fetch;
  /** Stops the copy: no new file is begun, and a file under way is dropped. */
  signal?: AbortSignal;
  /** After each file, with how many are done (copied or not) and how many there are. */
  onFile?: (done: number, total: number) => void;
  /** How many files are fetched side by side. */
  lanes?: number;
}

export interface CopyEnd {
  copied: number;
  /** Files that could not be fetched or written. */
  failed: number;
  /** Files whose link led elsewhere, or whose place was not a real folder inside the root. Never fetched. */
  refused: number;
  /** Files of the person's that came in the way while the copy ran. */
  yours: number;
  stopped: boolean;
  /** The disk became full. */
  full: boolean;
  /** A link was no longer taken by the server: the copy ran longer than the links last. */
  late: boolean;
}

class Mismatch extends Error {}

/** Remove a part file. Windows can hold a file for a moment after its writing was ended, so this tries a few times.
 *  One that stays is removed when its folder is used again. */
async function drop(tmp: string): Promise<void> {
  for (let n = 0; n < 5; n++) {
    try { rmSync(tmp, { force: true }); return; } catch { await new Promise((r) => setTimeout(r, 50)); }
  }
}

/** Fetch the planned files into the team's folder. The record gets every file that is written. Never throws for one
 *  file: it is counted and the copy goes on, except when the disk is full or the copy is stopped. */
export async function copyJobs(root: string, teamDir: string, jobs: Job[], record: FolderRecord, opts: CopyOpts): Promise<CopyEnd> {
  const end: CopyEnd = { copied: 0, failed: 0, refused: 0, yours: 0, stopped: false, full: false, late: false };
  const folder = folders(root, teamDir);
  const halt = new AbortController();
  const stop = () => halt.abort();
  if (opts.signal?.aborted) stop(); else opts.signal?.addEventListener('abort', stop, { once: true });
  let next = 0;
  let done = 0;

  /** Give the fetched file its name. Never over a file that is not ScrutifAI's own untouched copy. */
  function place(job: Job, dir: string, tmp: string): void {
    let from = job.n;
    if (job.replace) {
      const kept = record.files.get(job.key);
      const st = look(join(dir, job.name));
      if (kept && st && sameAsKept(st, kept)) {
        try {
          renameSync(tmp, join(dir, job.name));
          return finish(job, dir, job.name);
        } catch { /* open in a program: the copy goes beside it */ }
      }
      end.yours++;
      from = 2;
    }
    for (let n = from; n <= MAX_COPIES; n++) {
      const name = numbered(job.name, n);
      const to = join(dir, name);
      try {
        linkSync(tmp, to); // fails when anything has the name, so nothing is ever written over
        rmSync(tmp, { force: true });
        return finish(job, dir, name);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'EEXIST') continue;
        // a disk that cannot give a file a second name: look, then move
        if (look(to)) continue;
        renameSync(tmp, to);
        return finish(job, dir, name);
      }
    }
    throw new Error('no free name');
  }

  function finish(job: Job, dir: string, name: string): void {
    const st = statSync(join(dir, name));
    record.files.set(job.key, { to: [...job.dir, name].join('/'), size: st.size, time: job.file.time, mtime: st.mtimeMs });
    end.copied++;
  }

  async function one(job: Job): Promise<void> {
    const url = linkOf(opts.origin, job.file.url);
    const dir = url ? folder(job.dir) : null;
    if (!url || !dir) { end.refused++; return; }
    const tmp = join(dir, `.scrutifai-${randomBytes(6).toString('hex')}.part`);
    try {
      const res = await opts.fetch(url, { redirect: 'error', signal: halt.signal });
      if (!res.ok || !res.body) {
        if (res.status === 401) end.late = true;
        await res.body?.cancel().catch(() => undefined);
        end.failed++;
        return;
      }
      let got = 0;
      const want = job.file.size;
      await pipeline(
        Readable.fromWeb(res.body as Parameters<typeof Readable.fromWeb>[0]),
        async function* (source: AsyncIterable<Buffer>) {
          for await (const chunk of source) {
            got += chunk.length;
            if (got > want) throw new Mismatch(); // never more than the server named
            yield chunk;
          }
        },
        createWriteStream(tmp, { flags: 'wx' }),
        { signal: halt.signal },
      );
      if (got !== want) throw new Mismatch();
      if (job.file.time > 0) utimesSync(tmp, job.file.time / 1000, job.file.time / 1000);
      place(job, dir, tmp);
    } catch (e) {
      await drop(tmp);
      if (halt.signal.aborted) return;
      if ((e as NodeJS.ErrnoException).code === 'ENOSPC') { end.full = true; stop(); return; }
      end.failed++;
    }
  }

  async function lane(): Promise<void> {
    while (!halt.signal.aborted && next < jobs.length) {
      const job = jobs[next++];
      await one(job);
      if (halt.signal.aborted) return;
      done++;
      try { opts.onFile?.(done, jobs.length); } catch { /* the watcher's own trouble never stops the copy */ }
    }
  }

  try {
    await Promise.all(Array.from({ length: Math.max(1, Math.min(opts.lanes ?? LANES, jobs.length)) }, lane));
  } finally { opts.signal?.removeEventListener('abort', stop); }
  end.stopped = halt.signal.aborted && !end.full;
  return end;
}

/** The free room on the disk that holds `dir`, in bytes, or null when the PC does not say. */
export async function freeBytes(dir: string): Promise<number | null> {
  try {
    const s = await statfs(dir);
    const free = Number(s.bavail) * Number(s.bsize);
    return Number.isFinite(free) && free >= 0 ? free : null;
  } catch { return null; }
}

/** The folder to open for a scope: the place the server names below the team's folder, cleaned, as far down as real
 *  folders go. Never outside the team's folder. */
export function folderToOpen(root: string, teamDir: string, open: unknown): string {
  let dir = teamDir;
  const parts = Array.isArray(open) && open.length <= MAX_DEPTH && open.every((p) => typeof p === 'string' && p !== '') ? open as string[] : [];
  for (const part of parts) {
    const below = join(dir, cleanName(part));
    if (!realFolder(below)) break;
    try { if (!inside(root, realpathSync(below))) break; } catch { break; }
    dir = below;
  }
  return dir;
}
