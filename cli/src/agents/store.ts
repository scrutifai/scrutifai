// The app's own folder for agent tools (spec A2, A4): ~/.scrutifai/agents.
//   node_modules/   the agent tools ScrutifAI installed (npm install --prefix), each started by the `bin` entry of its
//                   own package.json
//   keys.json       API keys and model addresses typed in the app: {"providers": {"<id>": {apiKey?, baseUrl?, models}}}
// keys.json is readable only by the user. A key goes from it to opencode through the environment when a member's
// agent starts (harnesses/opencode.ts). It is never sent anywhere else.
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { scrutifaiDir } from '../config.ts';
import { system32, type Ctx } from '../env.ts';
import { PINS, type PinnedTool } from './pins.ts';
import { isApiKey, isBaseUrl, isModelId, isProviderId, isRegion } from './validate.ts';

export function agentsDir(ctx: Ctx): string { return join(scrutifaiDir(ctx), 'agents'); }
export function keysPath(ctx: Ctx): string { return join(agentsDir(ctx), 'keys.json'); }

/** The folder of a package ScrutifAI installed itself (npm install --prefix ~/.scrutifai/agents). */
const ownDir = (ctx: Ctx, pkgName: string) => join(agentsDir(ctx), 'node_modules', ...pkgName.split('/'));

/** The version of a package ScrutifAI installed itself, or null. */
export function ownVersion(ctx: Ctx, pkgName: string): string | null {
  try {
    const v = JSON.parse(readFileSync(join(ownDir(ctx, pkgName), 'package.json'), 'utf8')).version;
    return typeof v === 'string' ? v : null;
  } catch { return null; }
}

/** The real program of a package ScrutifAI installed itself: the `bin` entry of the package's own package.json (a
 *  JavaScript file or an executable), never the .cmd file npm puts in node_modules/.bin. Read at run time, so it is
 *  right on Windows and on Linux. null when the package is not there. */
export function ownEntry(ctx: Ctx, pkgName: string, cmd: string): string | null {
  const dir = ownDir(ctx, pkgName);
  try {
    const bin = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).bin;
    const rel = typeof bin === 'string' ? bin
      : bin && typeof bin === 'object' ? (Object.hasOwn(bin, cmd) ? bin[cmd] : Object.values(bin)[0]) : null;
    if (typeof rel !== 'string' || !rel) return null;
    const file = resolve(dir, rel);
    const inside = relative(dir, file);
    if (!inside || inside.startsWith('..') || isAbsolute(inside) || !existsSync(file)) return null;
    return file;
  } catch { return null; }
}

/** The command a team member's agent runs for a tool, or null: only ScrutifAI's own copy, at the pinned version,
 *  started as its real program. Never a copy on PATH and never another version: what a member may do (no shell, no
 *  web, one folder) was measured on the pinned versions only, and another version may read its settings differently.
 *  The pinned copy uses the owner's own sign-in, which lives in the home folder. */
export function toolBin(ctx: Ctx, id: PinnedTool): string | null {
  const own = toolFiles(ctx, id);
  return own && finished(ctx, id) ? own : null;
}

/** The tool's program as npm left it: the package.json at the pinned version and its `bin` file. npm writes these two
 *  early (Codex's program comes in a second package, Gemini's bundle is 108 files), so on their own they do not say
 *  the install finished. */
export function toolFiles(ctx: Ctx, id: PinnedTool): string | null {
  const own = ownEntry(ctx, PINS[id].name, id);
  return own && ownVersion(ctx, PINS[id].name) === PINS[id].version ? own : null;
}

// ScrutifAI's own mark that a tool's install ran to the end: written only after npm exits 0, taken away before npm
// starts. An install that was stopped half way (the time limit, Ctrl+C, the PC going off) leaves no mark, so its
// files are never run and the next start installs again.
function installedMark(ctx: Ctx, id: PinnedTool): string { return join(agentsDir(ctx), 'installed', `${id}.json`); }

export function markInstalled(ctx: Ctx, id: PinnedTool, version: string = PINS[id].version): void {
  const p = installedMark(ctx, id);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, JSON.stringify({ name: PINS[id].name, version }) + '\n', 'utf8');
}

export function unmarkInstalled(ctx: Ctx, id: PinnedTool): void {
  rmSync(installedMark(ctx, id), { force: true });
}

function finished(ctx: Ctx, id: PinnedTool): boolean {
  try {
    const v = JSON.parse(readFileSync(installedMark(ctx, id), 'utf8'));
    return Boolean(v) && v.name === PINS[id].name && v.version === PINS[id].version;
  } catch { return false; }
}

/** `region`: the AWS region typed for Amazon Bedrock, when it is not the provider's own. */
export interface ProviderEntry { apiKey?: string; baseUrl?: string; region?: string; models: string[] }

/** The saved providers. A missing or broken file reads as none. */
export function readKeys(ctx: Ctx): Record<string, ProviderEntry> {
  try {
    const v = JSON.parse(readFileSync(keysPath(ctx), 'utf8'));
    const p = v && typeof v === 'object' ? v.providers : null;
    if (!p || typeof p !== 'object') return {};
    const out: Record<string, ProviderEntry> = {};
    for (const [id, e] of Object.entries(p as Record<string, any>)) {
      // Only plain values are read back: what is here goes into a tool's arguments and into opencode's config.
      if (!isProviderId(id) || !e || typeof e !== 'object') continue;
      out[id] = {
        ...(isApiKey(e.apiKey) ? { apiKey: e.apiKey } : {}),
        ...(isBaseUrl(e.baseUrl) ? { baseUrl: e.baseUrl } : {}),
        ...(isRegion(e.region) ? { region: e.region } : {}),
        models: Array.isArray(e.models) ? e.models.filter(isModelId) : [],
      };
    }
    return out;
  } catch { return {}; }
}

/** Write a file only its owner can read: mode 600, and on Windows an access list with only the user on it. */
export async function writePrivate(ctx: Ctx, path: string, content: string): Promise<void> {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600 });
  renameSync(tmp, path);
  try { chmodSync(path, 0o600); } catch { /* Windows: the access list below */ }
  const user = ctx.env.USERNAME;
  if (ctx.platform === 'win32' && user) {
    // Best effort: the home folder is already closed to other accounts. By its full path: Windows looks for a bare
    // `icacls` in the folder ScrutifAI was started in first (fix round 6, V-1).
    await ctx.run(system32('icacls.exe', ctx.env), [path, '/inheritance:r', '/grant:r', `${user}:F`]).catch(() => undefined);
  }
}

/** Add a model to a provider, with its key or address when given. An earlier key stays when none is given, but only
 *  for the same address: a key belongs to the address it was saved for. When the address changes, the old key and the
 *  old address's models are dropped. Returns whether an old key was dropped. `defaultBaseUrl` is the provider's own
 *  address when none was ever typed (Ollama, LM Studio). `region` (Amazon Bedrock) replaces the saved one when given:
 *  the key and the models stay (AWS ties only a short-term Bedrock key to one region). `known`: every model the
 *  provider has, when it was asked. A saved name that is not one of them is removed. */
export async function saveProvider(ctx: Ctx, provider: string,
  v: { apiKey?: string; baseUrl?: string; region?: string; model: string; defaultBaseUrl?: string; known?: string[] }): Promise<{ keyDropped: boolean }> {
  const all = readKeys(ctx);
  const old = Object.hasOwn(all, provider) ? all[provider] : { models: [] };
  const before = old.baseUrl ?? v.defaultBaseUrl;
  const baseUrl = v.baseUrl || old.baseUrl;
  // No address known for the old key (none saved, or the saved one was not plain and is not read back): the key is
  // not carried over to the address typed now.
  const moved = Boolean(v.baseUrl) && v.baseUrl !== before;
  const apiKey = v.apiKey || (moved ? undefined : old.apiKey);
  const models = moved ? [] : old.models.filter((m) => !v.known || v.known.includes(m));
  const region = v.region || old.region;
  all[provider] = {
    ...(apiKey ? { apiKey } : {}), ...(baseUrl ? { baseUrl } : {}), ...(region ? { region } : {}),
    models: models.includes(v.model) ? models : [...models, v.model],
  };
  await writePrivate(ctx, keysPath(ctx), JSON.stringify({ providers: all }, null, 2) + '\n');
  return { keyDropped: moved && Boolean(old.apiKey) && !v.apiKey };
}
