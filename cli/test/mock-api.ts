// A small in-memory ScrutifAI API for tests: device flow, teams, agents. Tests change `state` to move the team along.
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface MockMember {
  label: string; role: 'lead' | 'worker'; run_id: string; status: string; activity?: string;
  outputs?: unknown[]; model?: string | null; task?: string | null;
  /** Since when it has a message its agent has not had (a server from before it: absent). */
  unread_since?: string | null;
  agent?: { state: 'none' | 'started' | 'failed' | 'reconnecting'; detail: string | null };
  /** The owner's files on its computer, as the server words it for the agent (api/teams.py files_note). */
  files_note?: string | null;
}
export interface MockTeam {
  id: string; name: string; created_at: string; stopped_at: string | null; watch_url: string; url: string;
  task: string | null; models: unknown[]; members: MockMember[]; messages: unknown[]; pins: unknown[];
  proposal: unknown; seats: { used: number; max: number };
  layout_text?: string | null; setup?: { auto_start: boolean; models: string[] | null };
  layout?: Record<string, unknown> | null;
  subagents?: boolean;
}
export interface MockReq { method: string; path: string; auth: string | undefined; body: any; contentType: string | undefined }

export interface MockApi {
  url: string;
  state: {
    teams: Map<string, MockTeam>;
    /** Device flow: how many token polls answer authorization_pending, then one slow_down if set, then the token. */
    pendingPolls: number; slowDownOnce: boolean; deviceResult: 'ok' | 'denied' | 'expired';
    /** GETs of a new team before its Lead says running. */
    leadStartsAfter: number;
    /** An internet drop: every request's connection is cut. */
    down: boolean;
    /** A Wi-Fi sign-in page answers every request with 200 and HTML. */
    portal: boolean;
    /** The host helper's side (contract C3): what waits, and what the helper reported. */
    local: {
      queue: { id: string; kind: string; payload: Record<string, unknown> }[];
      reports: Map<string, { progress: string[]; beats: number; done?: { ok: boolean; message: string; result?: unknown } }>;
      /** How many agent tokens the helper asked for. */
      minted: number;
      /** How many times the helper asked for this PC's own token (POST /local/helper/token). */
      placeTokens: number;
      /** POST /local/helper/token answers with this status (404: a server from before the route). */
      refusePlaceToken?: number;
      /** The server refuses a `done` report with this status (422: it cannot take the answer). */
      refuseDone?: (report: { ok: boolean; message: string; result?: unknown }) => number | undefined;
      /** The requests the server stopped waiting for (failed for silence): their reports answer 409. */
      gaveUp: Set<string>;
      /** POST /local/helper/{id}/token answers with this refusal (too many tokens, a server from before the kind). */
      refuseAgentToken?: { status: number; detail: string };
      /** The tokens POST /local/helper/{id}/token gives, one for each call (then the usual one), and a look at each. */
      agentTokens?: string[];
      onAgentToken?: (token: string) => void;
    };
    /** POST /teams answers with this refusal (a limit, a host that is full). */
    refuseTeams?: { status: number; detail: string };
    /** POST /teams/{id}/start-again answers with this refusal (team saving: {"code", "message", ...}). */
    refuseAgain?: { status: number; detail: unknown };
  };
  requests: MockReq[];
  close: () => Promise<void>;
}

const TOKEN = 'scr_test_token';
const LOCAL_TOKEN = 'local-test-secret';

async function readBody(req: IncomingMessage): Promise<{ raw: string; parsed: any }> {
  let raw = '';
  for await (const c of req) raw += c;
  const ct = req.headers['content-type'] ?? '';
  if (!raw) return { raw, parsed: {} };
  if (ct.includes('application/json')) return { raw, parsed: JSON.parse(raw) };
  if (ct.includes('application/x-www-form-urlencoded')) return { raw, parsed: Object.fromEntries(new URLSearchParams(raw)) };
  return { raw, parsed: raw };
}

export async function startMockApi(webUrl = 'http://web.test'): Promise<MockApi> {
  const state: MockApi['state'] = {
    teams: new Map(), pendingPolls: 1, slowDownOnce: false, deviceResult: 'ok', leadStartsAfter: 1, down: false, portal: false,
    local: { queue: [], reports: new Map(), minted: 0, placeTokens: 0, gaveUp: new Set() },
  };
  const requests: MockReq[] = [];
  const gets = new Map<string, number>();
  let n = 0;
  const server: Server = createServer(async (req, res) => {
    if (state.down) { req.socket.destroy(); return; }
    if (state.portal) { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<html>Sign in to the Wi-Fi</html>'); return; }
    const url = new URL(req.url ?? '/', 'http://x');
    const { parsed } = await readBody(req);
    const auth = req.headers.authorization;
    requests.push({ method: req.method ?? '', path: url.pathname, auth, body: parsed, contentType: req.headers['content-type'] });
    const send = (code: number, body: unknown) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    const p = url.pathname;
    if (req.method === 'POST' && p === '/oauth/device') {
      return send(200, { device_code: 'dev-123', user_code: 'ABCD-EFGH', verification_uri: `${webUrl}/device`,
        verification_uri_complete: `${webUrl}/device?code=ABCD-EFGH`, interval: 0, expires_in: 900 });
    }
    if (req.method === 'POST' && p === '/oauth/token') {
      if (parsed.grant_type !== 'urn:ietf:params:oauth:grant-type:device_code' || parsed.device_code !== 'dev-123') {
        return send(400, { error: 'invalid_grant' });
      }
      if (state.pendingPolls > 0) { state.pendingPolls--; return send(400, { error: 'authorization_pending' }); }
      if (state.slowDownOnce) { state.slowDownOnce = false; return send(400, { error: 'slow_down' }); }
      if (state.deviceResult === 'denied') return send(400, { error: 'access_denied' });
      if (state.deviceResult === 'expired') return send(400, { error: 'expired_token' });
      return send(200, { access_token: TOKEN, token_type: 'Bearer' });
    }
    const helper = /^\/local\/helper\/(claim|token|([^/]+)\/(progress|done|token|beat))$/.exec(p);
    if (helper && req.method === 'POST') {
      if (auth !== `Bearer ${LOCAL_TOKEN}`) return send(401, { detail: "the local helper's token is required" });
      if (helper[1] === 'token') {
        if (state.local.refusePlaceToken) return send(state.local.refusePlaceToken, { detail: 'Not Found' });
        state.local.placeTokens++;
        return send(200, { token: TOKEN });
      }
      if (helper[1] === 'claim') {
        const next = state.local.queue.shift();
        if (!next) { res.writeHead(204); res.end(); return; }
        state.local.reports.set(next.id, { progress: [], beats: 0 });
        return send(200, next);
      }
      const report = state.local.reports.get(helper[2]);
      if (!report) return send(404, { detail: 'no such request' });
      if (report.done) return send(409, { detail: 'the request is done, not running' });
      if (state.local.gaveUp.has(helper[2])) return send(409, { detail: 'the request is failed, not running' });
      if (helper[3] === 'progress') { report.progress.push(parsed.message); return send(200, { ok: true }); }
      if (helper[3] === 'beat') { report.beats++; return send(200, { ok: true }); }
      if (helper[3] === 'done') {
        const refuse = state.local.refuseDone?.(parsed);
        if (refuse) return send(refuse, { detail: [{ msg: 'Value error, the result is too big' }] });
        report.done = parsed;
        return send(200, { ok: true });
      }
      if (state.local.refuseAgentToken) return send(state.local.refuseAgentToken.status, { detail: state.local.refuseAgentToken.detail });
      state.local.minted++;
      const given = state.local.agentTokens?.shift() ?? TOKEN;
      state.local.onAgentToken?.(given);
      return send(200, { token: given });
    }
    if (auth !== `Bearer ${TOKEN}`) return send(401, { detail: 'not signed in' });
    if (req.method === 'POST' && p === '/teams' && state.refuseTeams) return send(state.refuseTeams.status, { detail: state.refuseTeams.detail });
    if (req.method === 'POST' && p === '/teams') {
      const id = `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`;
      const members: MockMember[] = [{ label: 'Lead', role: 'lead', run_id: `run-lead-${n}`, status: 'starting',
        model: null, task: null, agent: { state: 'none', detail: null },
        // As the server words it (api/teams.py files_note): only the Lead starts with the team's files.
        files_note: Array.isArray(parsed.files) && parsed.files.length
          ? `The owner added these files: ${parsed.files.join(', ')}. They are in /home/agent/files.` : null }];
      for (let i = 1; i <= (parsed.workers ?? 0); i++) {
        members.push({ label: `W${i}`, role: 'worker', run_id: `run-w${i}-${n}`, status: 'starting', model: null, task: null,
          agent: { state: 'none', detail: null } });
      }
      const team: MockTeam = { id, name: parsed.name ?? 'Team', created_at: new Date().toISOString(), stopped_at: null,
        watch_url: `${webUrl}/teams/${id}`, url: `${webUrl}/teams/${id}`, task: parsed.task ?? null,
        models: parsed.models ?? [], members, messages: [], pins: [], proposal: null,
        seats: { used: members.length, max: 4 },
        ...(parsed.subagents === true ? { subagents: true } : {}),
        ...(parsed.layout ? { layout: parsed.layout, layout_text: `${parsed.layout.sub_leads} sub-Leads (layout)`,
          setup: { auto_start: parsed.auto_start ?? true, models: null } } : {}) };
      state.teams.set(id, team);
      return send(201, { id, name: team.name, url: team.url, watch_url: team.watch_url,
        members: members.map((m) => ({ label: m.label, role: m.role, run_id: m.run_id, status: m.status })) });
    }
    if (req.method === 'GET' && p === '/teams') {
      return send(200, [...state.teams.values()].reverse().map((t) => ({ id: t.id, name: t.name, created_at: t.created_at,
        stopped_at: t.stopped_at, watch_url: t.watch_url, members: t.members.length, live: !t.stopped_at })));
    }
    const m = /^\/teams\/([^/]+)(\/agents|\/stop|\/start-again)?$/.exec(p);
    const team = m ? state.teams.get(m[1]) : undefined;
    if (m && !team) return send(404, { detail: 'no such team' });
    if (team && req.method === 'GET' && !m![2]) {
      const g = (gets.get(team.id) ?? 0) + 1;
      gets.set(team.id, g);
      if (g >= state.leadStartsAfter) {
        for (const mem of team.members) if (mem.status === 'starting') mem.status = 'running';
      }
      return send(200, team);
    }
    if (team && req.method === 'POST' && m![2] === '/agents') {
      const mem = team.members.find((x) => x.label === parsed.label);
      if (!mem) return send(404, { detail: 'no such member' });
      // As the server keeps it: a worker's model on its first start only, never the Lead's.
      if (parsed.state === 'started' && parsed.model?.id && mem.role !== 'lead' && (!mem.agent || mem.agent.state === 'none')) mem.model = parsed.model.id;
      mem.agent = { state: parsed.state, detail: parsed.detail ?? null };
      if (parsed.state === 'failed') {
        team.messages.push({ from: 'system', to: '#team', text: `${parsed.label}'s agent could not start: ${parsed.detail}` });
      }
      return send(200, { ok: true });
    }
    if (team && req.method === 'POST' && m![2] === '/start-again') {
      if (state.refuseAgain) return send(state.refuseAgain.status, { detail: state.refuseAgain.detail });
      team.stopped_at = null;
      gets.set(team.id, 0);
      for (const mem of team.members) { mem.status = 'starting'; mem.agent = { state: 'none', detail: null }; }
      return send(200, { id: team.id, name: team.name, watch_url: team.watch_url, members: team.members });
    }
    if (team && req.method === 'POST' && m![2] === '/stop') {
      team.stopped_at = new Date().toISOString();
      for (const mem of team.members) mem.status = 'done';
      return send(200, { id: team.id, stopped_at: team.stopped_at });
    }
    send(404, { detail: 'Not Found' });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`, state, requests,
    close: () => new Promise((r) => { server.closeAllConnections(); server.close(() => r()); }),
  };
}

export const MOCK_TOKEN = TOKEN;
export const MOCK_LOCAL_TOKEN = LOCAL_TOKEN;

let asked = 0;
/** The web app's side of contract C3: put a request in the helper's queue. Returns its id. */
export function askHelper(api: MockApi, kind: string, payload: Record<string, unknown> = {}): string {
  const id = `req-${++asked}`;
  api.state.local.queue.push({ id, kind, payload });
  return id;
}
