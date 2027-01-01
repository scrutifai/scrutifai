// The helper kind `open_folder` {team, scope, big?}: the team page's Open folder, on the person's own PC.
// The saved files of the scope (the whole team "all", its "results", one computer "<label>", or one folder
// "<label>/<folder>") are put in a normal folder of the PC, <home>/ScrutifAI/<team name>/<computer>/..., and that
// folder is opened in the file manager. The rules of the copy are in folder/copy.ts, the names in folder/names.ts,
// the file manager in folder/window.ts. Kept apart from helper.ts, as helper_apps.ts is. index.ts imports this file,
// which registers the kind.
//
// Safety. The request comes from a web page, and a page can show what an agent wrote. So the only things taken from
// it are the team's id (a UUID) and the scope, and neither is ever used as a name or a path here: both go back to
// the server, which knows the request, checks that the team is the asker's and answers with the team's name and the
// files of the scope (GET /local/helper/<id>/files, api/team_folder.py). `big` only says that the person has seen
// the size.
// The files are fetched from the install's own address only (this helper talks to nothing else), each by the signed
// link the server gave. No link and no signature is ever written to the window, the log or the page.
//
// The page can stop the copy (POST /local/requests/<id>/stop). The helper hears of it when it tells the server how
// far it is, about once a second: the server then answers that the request has ended.
import { relative, sep } from 'node:path';
import { ApiError, apiClient } from './api.ts';
import { isTeamId } from './agents/validate.ts';
import { BIG_BYTES, copyJobs, folderToOpen, freeBytes, openRoot, plan, readRecord, ROOT_NAME, teamFolder, writeRecord,
  type CopyEnd, type FolderRecord, type ServerFile } from './folder/copy.ts';
import { showFolder, type Starter } from './folder/window.ts';
import { isLoopback, registerKind, type KindHandler, type KindResult } from './helper.ts';

export const OPEN_FOLDER = 'open_folder';

/** More files than this are not copied in one press: the list alone would take too much of the PC's memory. */
export const MAX_FILES = 300_000;
/** The room left free on the disk after a copy. */
const SPARE_BYTES = 200 * 1024 * 1024;
const TELL_MS = 1000;
const SAVE_MS = 30_000;

const count = (n: number) => n.toLocaleString('en-US');
const files = (n: number) => `${count(n)} file${n === 1 ? '' : 's'}`;

/** A size as people read it: 512 KB, 3.4 GB. */
export function sizeText(bytes: number): string {
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = bytes / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v >= 100 || i === 0 ? Math.round(v) : Math.round(v * 10) / 10} ${units[i]}`;
}

// The page shows these lines. It knows them, so it can show them in the person's language (web/src/openFolder.ts).
export const SAY = {
  unknown: 'ScrutifAI does not know these files.',
  notThisPc: 'The files can only be copied from ScrutifAI on this PC.',
  busy: 'The files of this team are being copied already. Wait until that is done.',
  looking: 'Looking at the files',
  none: 'There are no saved files here yet.',
  tooMany: 'There are too many files to copy in one go. Open the folder of one computer at a time.',
  noRoot: `ScrutifAI could not make the folder ${ROOT_NAME} in your user folder.`,
  copying: (done: number, total: number) => `Copying ${count(done)} of ${files(total)}`,
  big: (n: number, bytes: number) => `These are ${files(n)}, ${sizeText(bytes)} in all.`,
  noRoom: (bytes: number, free: number) =>
    `There is not enough room on this PC's disk. The files need ${sizeText(bytes)}. ${sizeText(free)} is free, and ${sizeText(SPARE_BYTES)} of that must stay free.`,
  full: 'This PC\'s disk is full, so the copy stopped.',
  stopped: 'Stopped.',
  late: 'The copy took too long to finish in one go. Press Open folder again to go on.',
  listFailed: 'ScrutifAI could not read the list of files. Try again.',
} as const;

interface Page { team?: { name?: unknown; started?: unknown }; open?: unknown; files?: unknown; next?: unknown }

/** One copy at a time for a team: two would write the same folder and the same record. */
const BUSY = new Set<string>();

/** What the handler needs besides the helper's own: tests pass stand-ins. */
export interface FolderDeps {
  /** Start the file manager (folder/window.ts `startApart`). */
  start?: Starter;
  /** The free room on a disk, in bytes (folder/copy.ts `freeBytes`). */
  free?: (dir: string) => Promise<number | null>;
  /** How often the server is told how far the copy is. */
  tellMs?: number;
  /** The size from which the person is asked first (folder/copy.ts `BIG_BYTES`). */
  bigBytes?: number;
}
let DEPS: FolderDeps = {};
/** Tests: stand-ins for the file manager and the disk. Returns the ones before. */
export function setFolderDeps(deps: FolderDeps): FolderDeps {
  const before = DEPS;
  DEPS = deps;
  return before;
}

/** The request has ended on the server (its asker stopped it): the server's answer to a call for it. */
function ended(e: unknown): boolean {
  return e instanceof ApiError && (e.status === 409 || e.status === 404);
}

const detailOf = (e: unknown): string => {
  const body = e instanceof ApiError ? e.body : null;
  const d = body && typeof body === 'object' ? (body as Record<string, unknown>).detail : null;
  return typeof d === 'string' ? d : '';
};

/** What the person reads at the end. The page makes its own sentence from `result`. */
function endLine(shown: string, opened: boolean, end: Pick<CopyEnd, 'copied' | 'failed' | 'refused' | 'yours'>, there: number, yours: number): string {
  const parts = [opened ? `Opened the folder ${shown} of your user folder.` : `The files are in the folder ${shown} of your user folder. ScrutifAI could not open it for you.`];
  if (end.copied) parts.push(`${files(end.copied)} copied.`);
  else if (there) parts.push('Everything was there already.');
  const kept = yours + end.yours;
  if (kept) parts.push(`${files(kept)} you changed ${kept === 1 ? 'was' : 'were'} kept. The new ${kept === 1 ? 'copy has' : 'copies have'} a number in ${kept === 1 ? 'its name' : 'their names'}.`);
  const bad = end.failed + end.refused;
  if (bad) parts.push(`${files(bad)} could not be copied. Press Open folder again.`);
  return parts.join(' ');
}

export const openFolderKind: KindHandler = async (payload, call) => {
  const no = (message: string, result?: unknown): KindResult => ({ ok: false, message, ...(result !== undefined ? { result } : {}) });
  const { team, scope } = payload;
  if (!isTeamId(team) || typeof scope !== 'string' || !scope || scope.length > 1000) return no(SAY.unknown);
  if (!isLoopback(call.api)) return no(SAY.notThisPc);
  const id = team.toLowerCase();
  if (BUSY.has(id)) return no(SAY.busy);
  BUSY.add(id);
  try {
    return await work(id, payload.big === true, call);
  } finally { BUSY.delete(id); }
};

async function work(teamId: string, bigOk: boolean, call: Parameters<KindHandler>[1]): Promise<KindResult> {
  const { ctx } = call;
  const no = (message: string, result?: unknown): KindResult => ({ ok: false, message, ...(result !== undefined ? { result } : {}) });
  /** The page stopped this request: nothing more to tell the server. */
  const gone: KindResult = { ok: false, message: SAY.stopped, gone: true };
  const api = apiClient(call.api, call.token);
  const halt = new AbortController();
  const stop = () => halt.abort();
  if (call.signal?.aborted) stop(); else call.signal?.addEventListener('abort', stop, { once: true });
  let stoppedByPage = false;
  /** Tell the page a line. The answer says whether the request still runs. */
  const tell = async (line: string): Promise<void> => {
    try { await api.post(`/local/helper/${call.id}/progress`, { message: line }); } catch (e) {
      if (ended(e)) { stoppedByPage = true; stop(); }
    }
  };
  try {
    // 1. Which files: asked of the server, page by page. Nothing of the page's is used for a name.
    await tell(SAY.looking);
    if (stoppedByPage) return gone;
    const list: ServerFile[] = [];
    let teamName: unknown = '';
    let started: unknown;
    let open: unknown = [];
    let after: string | null = null;
    for (let first = true; first || after; first = false) {
      if (halt.signal.aborted) return stoppedByPage ? gone : no(SAY.stopped);
      let page: Page;
      try {
        page = await api.get<Page>(`/local/helper/${call.id}/files${after ? `?after=${encodeURIComponent(after)}` : ''}`);
      } catch (e) {
        const status = e instanceof ApiError ? e.status : 0;
        const detail = detailOf(e);
        if (status === 409 && detail.startsWith('the request is')) return gone;
        // the server's own plain sentence (the files are not saved yet), or that it does not know the team or scope
        if (status === 409 && detail) return no(detail);
        if (status === 400 || status === 404 || status === 422) return no(SAY.unknown);
        return no(SAY.listFailed);
      }
      if (!page || typeof page !== 'object' || !Array.isArray(page.files)) return no(SAY.listFailed);
      if (first) { teamName = page.team?.name; started = page.team?.started; open = page.open; }
      for (const f of page.files as ServerFile[]) list.push(f);
      if (list.length > MAX_FILES) return no(SAY.tooMany);
      after = typeof page.next === 'string' && page.next ? page.next : null;
    }
    if (!list.length) return no(SAY.none);

    // 2. Where: the team's own folder under the one root, and what is there already.
    let root: string;
    let folder: ReturnType<typeof teamFolder>;
    let record: FolderRecord;
    try {
      root = openRoot(ctx.home);
      const before = readRecord(ctx.home, teamId);
      folder = teamFolder(root, before, teamName, started);
      record = { folder: folder.name, files: folder.fresh || !before ? new Map() : before.files };
      writeRecord(ctx.home, teamId, record); // now: a copy that is cut off still finds its folder again
    } catch { return no(SAY.noRoot); }
    /** A folder as the person reads it: from the root on, with `/` on every system. */
    const shownOf = (dir: string) => [ROOT_NAME, ...relative(root, dir).split(sep).filter(Boolean)].join('/');
    const shown = shownOf(folder.dir);
    const planned = plan(folder.dir, list, record);
    const total = planned.jobs.length;

    // 3. A big copy is asked about once, and a copy the disk has no room for is not begun.
    if (planned.bytes > (DEPS.bigBytes ?? BIG_BYTES) && !bigOk) {
      return { ok: true, message: SAY.big(total, planned.bytes), result: { ask: 'big', files: total, bytes: planned.bytes } };
    }
    if (total) {
      const free = await (DEPS.free ?? freeBytes)(root);
      if (free !== null && planned.bytes + SPARE_BYTES > free) return no(SAY.noRoom(planned.bytes, free), { room: { bytes: planned.bytes, free } });
    }

    // 4. Copy, telling the page how far it is. The page's Stop is heard in the answer to that.
    let end: CopyEnd = { copied: 0, failed: 0, refused: 0, yours: 0, stopped: false, full: false, late: false };
    if (total) {
      let done = 0;
      let telling = false;
      const say = () => {
        if (telling) return;
        telling = true;
        void tell(SAY.copying(done, total)).finally(() => { telling = false; });
      };
      say();
      const timer = setInterval(say, DEPS.tellMs ?? TELL_MS);
      const saver = setInterval(() => { try { writeRecord(ctx.home, teamId, record); } catch { /* at the end */ } }, SAVE_MS);
      try {
        end = await copyJobs(root, folder.dir, planned.jobs, record, {
          origin: call.api, fetch: call.deps.fetch, signal: halt.signal, onFile: (n) => { done = n; },
        });
      } finally {
        clearInterval(timer);
        clearInterval(saver);
        try { writeRecord(ctx.home, teamId, record); } catch { /* the next press takes the files that are there as the person's */ }
      }
    } else {
      try { writeRecord(ctx.home, teamId, record); } catch { /* as above */ }
    }
    const numbers = {
      folder: shown, files: total, copied: end.copied, there: planned.there, kept: planned.yours + end.yours,
      failed: end.failed + end.refused + planned.refused,
    };
    if (end.full) return no(SAY.full, { ...numbers, opened: false });
    if (end.stopped) {
      ctx.out(`Open folder: stopped after ${files(end.copied)}. They are in the folder ${shown} of your user folder.`);
      return stoppedByPage ? gone : no(SAY.stopped, { ...numbers, opened: false });
    }
    if (end.late && !end.copied) return no(SAY.late, { ...numbers, opened: false });

    // 5. Show the folder. Only ever a folder, and only one inside the team's own.
    const target = folderToOpen(root, folder.dir, open);
    const opened = await showFolder(ctx, target, DEPS.start).catch(() => false);
    const failed = { ...end, refused: end.refused + planned.refused };
    return {
      ok: true, message: endLine(shownOf(target), opened, failed, planned.there, planned.yours),
      result: { ...numbers, folder: shownOf(target), opened },
    };
  } finally { call.signal?.removeEventListener('abort', stop); }
}

export function registerFolderKinds(register: typeof registerKind = registerKind): void {
  register(OPEN_FOLDER, openFolderKind);
}

registerFolderKinds();
