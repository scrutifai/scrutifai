// A stand-in for the local server, for Open folder (helper_folder.ts): the helper's own routes for one press, the
// list of files in pages, and each file's bytes behind a signed link. It keeps what was asked of it, so a test can
// say "nothing was fetched". No ScrutifAI, no Docker.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export const STAND_IN_TOKEN = 'stand-in-local-token-0123456789abcdef';
/** The signature every link of the stand-in carries. A test looks for it in what the helper said. */
export const SIGNATURE = '5f3a9c1e7b2d4f60a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718';

export interface StandInFile {
  path: string[];
  data: Buffer;
  /** Milliseconds. */
  time: number;
  /** The size the list names, when it is not the data's (a file that changed after it was listed). */
  listed?: number;
  /** The link the list gives, in place of the stand-in's own (a link that leads elsewhere). */
  url?: string;
  /** Answer the link with this status and no bytes. */
  status?: number;
  /** Answer the link by sending on to this address. */
  sendOn?: string;
}

export interface StandIn {
  url: string;
  port: number;
  files: StandInFile[];
  team: { id: string; name: string; started?: unknown };
  open: string[];
  pageSize: number;
  /** The paths of the files whose bytes were asked for, in order. */
  fetched: string[];
  /** Every call: method and path with its query. */
  calls: string[];
  /** The lines the helper told the page. */
  progress: string[];
  /** What the helper reported at the end, by request id. */
  done: Map<string, { ok: boolean; message: string; result?: unknown }>;
  /** Requests waiting for the helper's claim. */
  queue: { id: string; kind: string; payload: Record<string, unknown> }[];
  /** The page pressed Stop: every call of the helper for the request is a 409 from now on. */
  stopped: boolean;
  /** Stop by itself once this many progress lines were told. */
  stopAfterLines?: number;
  /** Answer the list with this status and detail. */
  listError?: { status: number; detail: string };
  /** Wait this long before each file's bytes. */
  delayMs: number;
  close: () => Promise<void>;
}

function send(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) });
  res.end(text);
}

async function bodyOf(req: IncomingMessage): Promise<Record<string, unknown>> {
  const parts: Buffer[] = [];
  for await (const c of req) parts.push(c as Buffer);
  try { return JSON.parse(Buffer.concat(parts).toString('utf8') || '{}'); } catch { return {}; }
}

export async function startStandIn(files: StandInFile[] = [], team: StandIn['team'] = { id: '123e4567-e89b-12d3-a456-426614174000', name: 'Team' }): Promise<StandIn> {
  const s: StandIn = {
    url: '', port: 0, files, team, open: [], pageSize: 500, fetched: [], calls: [], progress: [], done: new Map(), queue: [],
    stopped: false, delayMs: 0, close: async () => undefined,
  };
  const server: Server = createServer((req, res) => {
    void (async () => {
      const u = new URL(req.url ?? '/', 'http://x');
      s.calls.push(`${req.method} ${u.pathname}${u.search}`);
      const blob = /^\/blob\/(\d+)$/.exec(u.pathname);
      if (blob) {
        // a signed link: judged by the link alone, as the real routes do
        const f = s.files[Number(blob[1])];
        if (!f || u.searchParams.get('sig') !== SIGNATURE) return send(res, 401, { detail: 'invalid file link' });
        if (s.delayMs) await new Promise((r) => setTimeout(r, s.delayMs));
        s.fetched.push(f.path.join('/'));
        if (f.sendOn) { res.writeHead(302, { location: f.sendOn }); res.end(); return; }
        if (f.status) return send(res, f.status, { detail: 'file link expired' });
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        res.end(f.data);
        return;
      }
      if (req.headers.authorization !== `Bearer ${STAND_IN_TOKEN}`) return send(res, 401, { detail: 'not the local helper' });
      if (u.pathname === '/local/helper/claim') {
        const next = s.queue.shift();
        if (!next) { res.writeHead(204); res.end(); return; }
        return send(res, 200, next);
      }
      const m = /^\/local\/helper\/([^/]+)\/(progress|beat|done|files)$/.exec(u.pathname);
      if (!m) return send(res, 404, { detail: 'Not Found' });
      const [, id, what] = m;
      if (s.stopped) return send(res, 409, { detail: 'the request is failed, not running' });
      if (what === 'progress') {
        s.progress.push(String((await bodyOf(req)).message ?? ''));
        if (s.stopAfterLines !== undefined && s.progress.length >= s.stopAfterLines) s.stopped = true;
        return send(res, 200, { ok: true });
      }
      if (what === 'beat') return send(res, 200, { ok: true });
      if (what === 'done') {
        s.done.set(id, (await bodyOf(req)) as { ok: boolean; message: string; result?: unknown });
        return send(res, 200, { ok: true });
      }
      if (s.listError) return send(res, s.listError.status, { detail: s.listError.detail });
      const from = Number(u.searchParams.get('after') ?? 0) || 0;
      const page = s.files.slice(from, from + s.pageSize).map((f, i) => ({
        path: f.path, size: f.listed ?? f.data.length, time: f.time,
        url: f.url ?? `/blob/${from + i}?uid=u&exp=9999999999&sig=${SIGNATURE}`,
      }));
      return send(res, 200, { team: s.team, open: s.open, files: page, next: from + s.pageSize < s.files.length ? String(from + s.pageSize) : null });
    })().catch(() => { try { res.destroy(); } catch { /* gone */ } });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  s.port = (server.address() as AddressInfo).port;
  s.url = `http://127.0.0.1:${s.port}`;
  s.close = () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); });
  return s;
}
