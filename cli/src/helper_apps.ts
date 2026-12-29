// The helper kinds `apps_status` and `apps_set`: the app's own page, and the desktop app's first screen, list the
// programs a computer can have and set the choice. The work is the same as `scrutifai apps` (apps.ts, image.ts).
// `community_add` downloads one program of the community list (community.ts), so that `apps_set` can then choose it.
// The page shows the warning and sends `accept: true` only after the person pressed "Install anyway". The one other
// thing taken from the page is the pack's id: the list's address is this PC's own setting, never the page's.
// Kept apart from helper.ts, as helper_connect.ts is. index.ts imports this file, which registers the kinds.
//
// Safety. A request comes from a web page, so the one thing taken from it is `apps`, and only when it is one of the
// two words or a list of ids of real pack folders (the allow-list): never a name, a path, an image name or any other
// text. What goes back is the packs' checked texts, the choice and plain sentences: no hash, no certificate, and no
// folder of this PC in a sentence of ours (image.ts has shorter ones for the page). One thing is not ours: when Docker
// fails, its last lines go back as the reason, as plain letters and cut short (docker.ts, `lastLines`), and those
// lines can name a folder.
//
// One at a time: a second `apps_set` waits for the first, so two builds never run side by side and the later choice
// is the one that stands. At most one request waits: a newer one takes its place, and the one that waited ends with a
// plain sentence, so a choice the page gave up on is never built.
import { join } from 'node:path';
import { appsStatus, ownImageOf, SAY as APPS_SAY } from './apps.ts';
import { certState } from './cert.ts';
import { CommunityError, downloadPack, fetchList, listUrl, SAY as COMMUNITY_SAY, wantedFrom, type Net } from './community.ts';
import { dk } from './docker.ts';
import { registerKind, type KindHandler, type KindResult } from './helper.ts';
import { buildUnderWay, ensureImage, SAY as IMAGE_SAY } from './image.ts';
import { NOT_SET_UP, readInstall } from './local.ts';
import { allPacks, imagesDir, PACK_ID, type Choice } from './packs.ts';

export const APPS_STATUS = 'apps_status';
export const APPS_SET = 'apps_set';
export const COMMUNITY_ADD = 'community_add';

const KEEP = 'Computers that are running now keep the programs they started with.';
const and = (names: string[]) => (names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : names[0] ?? '');
export const SAY = {
  unknown: 'ScrutifAI does not know that program.',
  bad: 'Choose Recommended, Basic or programs from the list.',
  same: 'Your computers already have these programs.',
  done: `Your computers have the programs you chose. ${KEEP}`,
  partly: (names: string[]) => `${and(names)} could not be installed. The other programs are ready. ${KEEP}`,
  stopped: 'Setting up the programs was stopped. Start ScrutifAI again to go on.',
  noDocker: 'Docker is not running on this PC, so the programs cannot be set up.',
  waiting: 'Waiting for the programs that are being set up now.',
  newer: 'A newer choice of programs was made, so this one was not set up.',
  notAccepted: 'Read the warning and press Install anyway first.',
  busy: 'The programs are being set up now. Try again when that is done.',
  ready: (names: string[]) => `${and(names)} ${names.length === 1 ? 'is' : 'are'} ready to be set up.`,
  still: (line: string, minutes: number) => `${line}${/[.!?]$/.test(line) ? '' : '.'} Still working: ${minutes} minute${minutes === 1 ? '' : 's'} on this step.`,
} as const;
const LIST_MAX = 200;
/** How often the page is told that a long step still runs. The page stops waiting for a request whose line does not
 *  change for 20 minutes (web/src/localAgents.ts), and one large program can take longer than that. */
export const TIMING = { stillMs: 5 * 60_000 };

/** `apps_status` {}: every pack with its size, the choice, what is installed, a build under way. Changes nothing. */
export const appsStatusKind: KindHandler = async (_payload, call) => ({ result: await appsStatus(call.ctx) });

/** A request is being set up now, and the one that waits for it. The turn is handed over, never let go in between:
 *  `busy` stays true from the first request until one ends with nobody waiting. */
let busy = false;
let waiting: { drop: () => void; go: () => void } | null = null;

/** Wait for the request under way: the page hears that it waits, again and again as a long step does. The answer
 *  comes at once when the turn comes, also while a line is still on its way to the page: were it to wait for that
 *  line, a newer request could arrive in between, find nothing under way and be built first. `sent` ends when the
 *  lines of the wait have reached the page, so the lines that follow stay in order. */
function turn(call: Parameters<KindHandler>[1]): Promise<{ why: 'turn' | 'newer' | 'stopped'; sent: Promise<unknown> }> {
  return new Promise((resolve) => {
    const since = Date.now();
    let sent: Promise<unknown> = Promise.resolve();
    const tell = (line: string) => { sent = sent.then(() => call.progress(line)).catch(() => undefined); };
    tell(SAY.waiting);
    const still = setInterval(() => tell(SAY.still(SAY.waiting, Math.floor((Date.now() - since) / 60_000))), TIMING.stillMs);
    const end = (why: 'turn' | 'newer' | 'stopped') => {
      clearInterval(still);
      if (waiting === me) waiting = null;
      call.signal?.removeEventListener('abort', stop);
      resolve({ why, sent });
    };
    const stop = () => end('stopped');
    const me = { drop: () => end('newer'), go: () => end('turn') };
    waiting = me;
    if (call.signal?.aborted) stop(); else call.signal?.addEventListener('abort', stop, { once: true });
  });
}

/** `apps_set` {apps: "recommended" | "basic" | [pack id, ...]}: set the choice and build this PC's image from it. */
export const appsSet: KindHandler = async (payload, call) => {
  let after: Promise<unknown> = Promise.resolve();
  if (busy) {
    waiting?.drop(); // at most one waits: the newer choice takes its place
    const { why, sent } = await turn(call);
    if (why !== 'turn') return { ok: false, message: why === 'newer' ? SAY.newer : SAY.stopped };
    after = sent; // the turn was handed to this request: `busy` is still true
  } else busy = true;
  try {
    return await set(payload, call, after);
  } finally {
    if (waiting) waiting.go(); else busy = false;
  }
};

async function set(payload: Record<string, unknown>, call: Parameters<KindHandler>[1], after: Promise<unknown>): Promise<KindResult> {
  const { ctx } = call;
  const no = (message: string): KindResult => ({ ok: false, message });
  const images = imagesDir(ctx);
  if (!images) return no(IMAGE_SAY.noList);
  // ScrutifAI's own packs and the community packs this PC downloaded (`community_add`)
  const packs = allPacks(images, readInstall(ctx)?.dir);
  const asked = payload.apps;
  let choice: Choice;
  if (asked === 'recommended' || asked === 'basic') choice = asked;
  else if (Array.isArray(asked) && asked.length <= LIST_MAX) {
    // ids of real pack folders only: the page shows names, and sends the ids it was given
    if (asked.some((id) => typeof id !== 'string' || !PACK_ID.test(id) || !packs.has(id))) return no(SAY.unknown);
    choice = asked.length ? [...new Set(asked as string[])] : 'basic';
  } else return no(SAY.bad);
  const inst = readInstall(ctx);
  if (!inst) return no(NOT_SET_UP);
  const own = ownImageOf(inst);
  if (own) return no(APPS_SAY.ownImage(own));
  if (certState(join(inst.dir, 'certs')) !== 'ready') return no(NOT_SET_UP);
  const docker = ctx.which('docker');
  if (!docker) return no(SAY.noDocker);
  // installed but not running: say that, and leave the choice as it was (not "the starting set is not on this PC")
  if ((await dk(ctx, docker, ['info', '--format', '{{.ServerVersion}}'])).code !== 0) return no(SAY.noDocker);
  // Each line goes to the window and to the page, in the order it was said.
  let sent: Promise<void> = after.then(() => undefined, () => undefined); // after the lines of the wait
  let last = '';
  let since = Date.now();
  const say = (line: string) => { last = line; since = Date.now(); ctx.out(line); sent = sent.then(() => call.progress(line)); };
  // To the page only: the window already shows the step's own line.
  const still = setInterval(() => {
    if (!last) return;
    const line = SAY.still(last, Math.floor((Date.now() - since) / 60_000));
    sent = sent.then(() => call.progress(line));
  }, TIMING.stillMs);
  let r: Awaited<ReturnType<typeof ensureImage>>;
  try {
    // inApp: the sentences are read on the Programs page, so none of them names a command
    r = await ensureImage(ctx, docker, inst, { apps: choice, retry: true, signal: call.signal, say, quietFailure: true, inApp: true });
  } finally { clearInterval(still); }
  await sent;
  if (!r.ok) return no(r.stopped ? SAY.stopped : r.message);
  const kind = Array.isArray(r.choice) ? 'custom' : r.choice;
  const result = { choice: kind, installed: r.installed, failed: r.failed, built: r.built };
  if (!r.built && !r.failed.length) return { ok: true, message: SAY.same, result };
  if (r.failed.length) return { ok: true, message: SAY.partly(r.failed.map((id) => packs.get(id)?.name ?? id)), result };
  return { ok: true, message: SAY.done, result };
}

/** `community_add` {id, accept: true}: download one program of the community list, and the community programs it
 *  needs, into this install. Every file is checked against the list. Nothing is installed: `apps_set` does that. */
export const communityAdd: KindHandler = async (payload, call) => {
  const { ctx } = call;
  const no = (message: string): KindResult => ({ ok: false, message });
  const id = payload.id;
  if (typeof id !== 'string' || !PACK_ID.test(id)) return no(SAY.unknown);
  if (payload.accept !== true) return no(SAY.notAccepted);
  // A build reads the packs' folders: none is replaced while one runs.
  if (busy) return no(SAY.busy);
  const images = imagesDir(ctx);
  if (!images) return no(IMAGE_SAY.noList);
  const inst = readInstall(ctx);
  if (!inst) return no(NOT_SET_UP);
  const own = ownImageOf(inst);
  if (own) return no(APPS_SAY.ownImage(own));
  if (buildUnderWay(inst.dir)) return no(SAY.busy); // a build another window started
  const net: Net = { fetch: call.deps.fetch, signal: call.signal };
  try {
    const url = listUrl(ctx.env, inst.env);
    if (!url) return no(COMMUNITY_SAY.off);
    const found = await fetchList(url, net);
    const entries = wantedFrom(found, [id], allPacks(images, inst.dir));
    for (const e of entries) {
      const line = COMMUNITY_SAY.getting(e.name);
      ctx.out(line);
      await call.progress(line);
      await downloadPack(found, e, inst.dir, net);
    }
    return { ok: true, message: SAY.ready(entries.map((e) => e.name)), result: { id, ids: entries.map((e) => e.id) } };
  } catch (e) {
    if (!(e instanceof CommunityError)) throw e;
    return no(e.message);
  }
};

export function registerAppsKinds(register: typeof registerKind = registerKind): void {
  register(APPS_STATUS, appsStatusKind);
  register(APPS_SET, appsSet);
  register(COMMUNITY_ADD, communityAdd);
}

registerAppsKinds();
