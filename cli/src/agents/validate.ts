// What a request from the app (or an answer from a model server) may hold. The helper checks every request with
// `checkPayload` before the handler of its kind runs (helper.ts), and each handler checks again what it uses.
//
// Why so strict: a model's name ends up in a tool's argument list and in opencode's config file. On Windows a tool can
// be a .cmd file, and cmd.exe has no safe way to quote a `"`. opencode fills `{env:NAME}` and `{file:path}` anywhere in
// its config. So these values are allow-lists of plain characters, never "anything but the bad ones".
// The task is free text: it only ever travels in a JSON body to the server and in a prompt file on stdin.

export const TOOL_IDS = ['claude', 'codex', 'gemini', 'opencode'] as const;
export const LABELS = ['Lead', 'W1', 'W2', 'W3'] as const;
export const PLACES = ['local', 'cloud'] as const;

const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,79}$/;
const PROVIDER = /^[a-z][a-z0-9]{0,19}$/;
const TEAM_NAME = /^[\p{L}\p{N}][\p{L}\p{N} ._,:()-]{0,59}$/u;
const BASE_URL = /^https?:\/\/[A-Za-z0-9._~:/[\]-]+$/;
// opencode fills {env:NAME} and then {file:path} in its config, also in what an {env:...} gave it. So a key with
// braces would be replaced by a file's content and sent to the provider. A key is an allow-list too.
const API_KEY = /^[A-Za-z0-9._~+/=:@-]{1,500}$/;
// An AWS region, as AWS writes it (us-east-1, eu-central-2, us-gov-west-1). It becomes part of the address the model
// calls go to (bedrock-runtime.<region>.amazonaws.com), so it has no dot, no slash and nothing else.
const REGION = /^[a-z]{2,5}(-[a-z]{2,12}){1,2}-[0-9]{1,2}$/;
const PLAIN_VALUE = /^[A-Za-z0-9._~+/=:@?#&[\]-]{1,2000}$/;
const BRACES = /[{}]/;

export const SAY = {
  tool: 'ScrutifAI does not know that agent.',
  provider: 'Choose a provider first.',
  model: 'That model name cannot be used. A model\'s name has only letters, numbers and these signs: . _ : / @ -',
  label: 'The members must be the Lead first, then W1, W2 and W3.',
  name: 'The team\'s name can only have letters, numbers, spaces and these signs: . , : ( ) -',
  baseUrl: 'Type the address of the model server. It starts with http:// or https:// and has no spaces or other signs.',
  place: 'Choose where the team runs: This PC or ScrutifAI\'s servers.',
  apiKey: 'That API key cannot be used. A key has only letters, numbers and these signs: . _ ~ + / = : @ -',
  region: 'Type the AWS region the way AWS writes it, such as us-east-1.',
  task: 'Write what the team should do first.',
  members: 'Choose an agent for the Lead first.',
  layout: 'That team shape cannot be used. Choose the numbers in the form again.',
  subagents: 'subagents is true or false',
  files: 'Those files cannot be used. Remove them in the form, then add them again.',
  filesMany: 'A team starts with at most 50 files. Add the rest in the chat after it starts.',
  filesPlace: 'Files can be added before the start only for a team on this PC.',
};

/** As many files as a computer starts with (api/routes/runs.py MAX_RUN_FILES). */
export const START_FILES_MAX = 50;
// What no part of a path in the owner's Files may hold (core/storage/base.py). The server checks each path again.
const FILE_PART_BAD = /[<>:"|?*\\\u0000-\u001f]/;

/** A path in the owner's Files: parts joined by `/`, none empty, `.` or `..`. It only travels to the server in a
 *  JSON body. */
export function isFilePath(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0 && v.length <= 1000
    && v.split('/').every((part) => part !== '' && part !== '.' && part !== '..' && !FILE_PART_BAD.test(part));
}

/** The files a team starts with (the form's Files for the team): paths in the owner's Files, already sent there by
 *  the page. None when the request has none. Throws what the page should say. */
export function filesOf(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || !raw.every(isFilePath)) throw new Error(SAY.files);
  if (raw.length > START_FILES_MAX) throw new Error(SAY.filesMany);
  return raw;
}

/** The keys of a team's shape (api/teams.py LAYOUT_KEYS and DEEP_KEYS), each a whole number from 0 to 3. */
export const LAYOUT_KEYS = ['sub_leads', 'workers_each', 'lead_workers', 'group_leads', 'group_workers'] as const;
export type LayoutChoice = Partial<Record<typeof LAYOUT_KEYS[number], number>>;

/** The team shape of a request, or undefined when it has none. Throws what the page should say. */
export function layoutOf(raw: unknown): LayoutChoice | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error(SAY.layout);
  const out: LayoutChoice = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!(LAYOUT_KEYS as readonly string[]).includes(k)) throw new Error(SAY.layout);
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > 3) throw new Error(SAY.layout);
    out[k as typeof LAYOUT_KEYS[number]] = v;
  }
  return out;
}

/** A model's id: letters, digits and . _ : / @ - only, at most 80, never starting with a sign, never with "..". */
export function isModelId(v: unknown): v is string {
  return typeof v === 'string' && MODEL.test(v) && !v.includes('..');
}

export function isProviderId(v: unknown): v is string {
  return typeof v === 'string' && PROVIDER.test(v);
}

/** A model server's address: http or https, plain characters, no user name or password, nothing to fill in. */
export function isBaseUrl(v: unknown): v is string {
  if (typeof v !== 'string' || v.length > 200 || !BASE_URL.test(v) || v.includes('..')) return false;
  try {
    const u = new URL(v);
    return (u.protocol === 'http:' || u.protocol === 'https:') && !!u.hostname && !u.username && !u.password && !BRACES.test(u.href);
  } catch { return false; }
}

/** A team's id as ScrutifAI gives it (a UUID). It becomes a folder name on this PC, so nothing else is taken. */
const TEAM_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function isTeamId(v: unknown): v is string {
  return typeof v === 'string' && TEAM_ID.test(v);
}

export function isTeamName(v: unknown): v is string {
  return typeof v === 'string' && TEAM_NAME.test(v);
}

export function isApiKey(v: unknown): v is string {
  return typeof v === 'string' && API_KEY.test(v);
}

export function isRegion(v: unknown): v is string {
  return typeof v === 'string' && REGION.test(v);
}

/** A value that may go into opencode's config or into the environment its config is filled from (a token, a run id,
 *  an address): no braces, no spaces, no control characters. */
export function isPlainValue(v: unknown): v is string {
  return typeof v === 'string' && PLAIN_VALUE.test(v);
}

const has = (o: Record<string, unknown>, k: string) => o[k] !== undefined && o[k] !== null;

function checkAgent(o: Record<string, unknown>): void {
  if (has(o, 'tool') && !(TOOL_IDS as readonly unknown[]).includes(o.tool)) throw new Error(SAY.tool);
  if (has(o, 'label') && !(LABELS as readonly unknown[]).includes(o.label)) throw new Error(SAY.label);
  // An empty model means "the tool's first model".
  if (has(o, 'model') && o.model !== '' && !isModelId(o.model)) throw new Error(SAY.model);
}

/** Refuse a request whose known fields are not plain. Throws what the page should say. Fields it does not know are
 *  left to the kind's own handler. */
export function checkPayload(payload: Record<string, unknown>): void {
  checkAgent(payload);
  if (has(payload, 'provider') && !isProviderId(payload.provider)) throw new Error(SAY.provider);
  if (has(payload, 'baseUrl') && payload.baseUrl !== '' && !isBaseUrl(typeof payload.baseUrl === 'string' ? payload.baseUrl.trim().replace(/\/+$/, '') : payload.baseUrl)) {
    throw new Error(SAY.baseUrl);
  }
  if (has(payload, 'name') && (typeof payload.name !== 'string' || payload.name.trim() !== '' && !isTeamName(payload.name.trim()))) {
    throw new Error(SAY.name);
  }
  if (has(payload, 'place') && !(PLACES as readonly unknown[]).includes(payload.place)) throw new Error(SAY.place);
  if (has(payload, 'apiKey') && (typeof payload.apiKey !== 'string' || payload.apiKey.trim() !== '' && !isApiKey(payload.apiKey.trim()))) {
    throw new Error(SAY.apiKey);
  }
  if (has(payload, 'region') && (typeof payload.region !== 'string' || payload.region.trim() !== '' && !isRegion(payload.region.trim().toLowerCase()))) {
    throw new Error(SAY.region);
  }
  if (has(payload, 'task') && typeof payload.task !== 'string') throw new Error(SAY.task);
  layoutOf(payload.layout);
  if (has(payload, 'subagents') && typeof payload.subagents !== 'boolean') throw new Error(SAY.subagents);
  filesOf(payload.files);
  if (has(payload, 'members')) {
    if (!Array.isArray(payload.members)) throw new Error(SAY.members);
    for (const m of payload.members) {
      if (!m || typeof m !== 'object' || Array.isArray(m)) throw new Error(SAY.members);
      checkAgent(m as Record<string, unknown>);
    }
  }
}
