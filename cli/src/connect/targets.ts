// The AI tools `scrutifai connect` knows, how to find each one, and what to change to add a ScrutifAI MCP server.
// A plan adds one entry. With two places connect asks for two: "scrutifai" (this PC) and "scrutifai-cloud" (ScrutifAI's
// servers). The address always comes from the place (config.ts), never from this file.
// Formats, and where they were confirmed (2026-12-19), are in docs/superpowers/plans/ws-c-report.md. A tool whose
// format could not be confirmed gets a printed step instead of a written file.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { canStart, type Ctx } from '../env.ts';
import { mergeJsonServer, upsertTomlTables } from './merge.ts';

export const SERVER = 'scrutifai';
/** The second entry when ScrutifAI also runs on this PC: the computers on ScrutifAI's servers. */
export const CLOUD_SERVER = 'scrutifai-cloud';

export interface Spec {
  url: string;
  token?: string;
  /** Put the token in the config of tools that could sign in with OAuth instead. */
  withToken: boolean;
  integrationsDir: string;
  /** The entry's name in the tool's config. Default: "scrutifai". */
  server?: string;
  /** The place the entry is for. It only changes the words of a printed step. */
  place?: 'local' | 'cloud';
  /** Files an earlier entry of the same connect has planned and not written yet (path -> content), read before the disk. */
  pending?: Map<string, string>;
}

const nameOf = (s: Spec) => s.server ?? SERVER;
/** The skills and the Gemini extension come with the main entry only. */
const isMain = (s: Spec) => nameOf(s) === SERVER;

export type Step =
  | { kind: 'file'; path: string; content: string; summary: string }
  /** `env`: names to set in the command's environment (undefined: take the name out). The rest is this window's. */
  | { kind: 'command'; file: string; args: string[]; summary: string; ignoreFailure?: boolean; env?: Record<string, string | undefined>;
      /** After the command ended well: `has` says whether the entry is really there. When it is not, `otherwise` is
       *  printed as a step for the user, and the tool is not called connected. */
      verify?: { has: () => boolean; otherwise: string } }
  | { kind: 'copy'; from: string; to: string; summary: string }
  | { kind: 'manual'; text: string }
  /** Something to know, with nothing left to do before the tool works. `short`: the few words the short form of
   *  connect puts after "added" (index.ts). A note without it is only in the full lines (--details). */
  | { kind: 'note'; text: string; short?: string };

export interface Target {
  id: string;
  name: string;
  detect(ctx: Ctx): boolean;
  plan(ctx: Ctx, s: Spec): Step[];
}

const bearer = (s: Spec) => (s.token ? { Authorization: `Bearer ${s.token}` } : undefined);

/** Whether the token may go to a tool through that tool's own command (Claude Code, VS Code), where it is an
 *  argument of another program for the moment that program runs. Only on Windows: there a command line can be read
 *  by programs of the same user only. On Linux and macOS every user of the PC can read it (/proc, ps), so the tool
 *  keeps its own sign-in there, also with --with-token. A tool whose settings file ScrutifAI writes itself is not
 *  asked this: its token goes into the file on every platform. */
const tokenByCommand = (ctx: Ctx, s: Spec) => Boolean(s.withToken && s.token) && ctx.platform === 'win32';
const readOrNull = (p: string, s: Spec) => s.pending?.get(p) ?? (existsSync(p) ? readFileSync(p, 'utf8') : null);

function needToken(s: Spec): Step | null {
  if (s.token) return null;
  if (s.place === 'local') {
    return { kind: 'manual', text: `This tool needs a token for ScrutifAI on this PC ("${nameOf(s)}"). Run npx scrutifai login --place local, then run connect again.` };
  }
  return { kind: 'manual', text: 'Sign in first (npx scrutifai login): this tool needs your ScrutifAI token.' };
}

function jsonStep(s: Spec, path: string, keyPath: string[], entry: unknown, manualText: string): Step {
  const name = nameOf(s);
  try {
    return { kind: 'file', path, content: mergeJsonServer(readOrNull(path, s), keyPath, name, entry), summary: `add "${name}" to ${path}` };
  } catch (e) {
    return { kind: 'manual', text: `${path} could not be read safely (${(e as Error).message}). ${manualText}` };
  }
}

function skillCopies(from: string, toRoot: string): Step[] {
  if (!existsSync(from)) return [];
  return readdirSync(from, { withFileTypes: true }).filter((d) => d.isDirectory())
    .map((d) => ({ kind: 'copy' as const, from: join(from, d.name), to: join(toRoot, d.name), summary: `skill ${d.name} -> ${join(toRoot, d.name)}` }));
}

const claudeCode: Target = {
  id: 'claude-code',
  name: 'Claude Code',
  detect: (ctx) => Boolean(ctx.which('claude')) || existsSync(join(ctx.home, '.claude')),
  plan(ctx, s) {
    const name = nameOf(s);
    const args = ['mcp', 'add', '--transport', 'http', '--scope', 'user', name, s.url];
    const useToken = tokenByCommand(ctx, s);
    if (useToken) args.push('--header', `Authorization: Bearer ${s.token}`);
    const exe = ctx.which('claude');
    const steps: Step[] = [];
    if (exe && canStart(exe, args, ctx.platform)) {
      steps.push({ kind: 'command', file: exe, args: ['mcp', 'remove', name, '--scope', 'user'], summary: `remove an old ${name} entry`, ignoreFailure: true });
      steps.push({ kind: 'command', file: exe, args, summary: `add the ${name} server (user scope)` });
    } else if (exe) {
      // A claude.cmd that is not npm's own: Windows has no safe way to hand it the header (it has a space). Nothing
      // is removed or added, and the user gets the command to run. connect prints the token shortened (index.ts
      // mask), so the line says so: pasted as it is, the entry would hold a wrong token.
      steps.push({ kind: 'manual', text: `ScrutifAI cannot start the claude command safely on this PC. Run it yourself: claude ${args.map(shellArg).join(' ')}`
        + (useToken ? '\nThe token shown here is shortened. Put the full one in its place: it is in ~/.scrutifai/config.json.' : '') });
    } else {
      steps.push({ kind: 'manual', text: `The claude command is not on PATH. Run: claude ${args.map(shellArg).join(' ')}` });
    }
    if (isMain(s)) steps.push(...skillCopies(join(s.integrationsDir, 'claude-code-plugin', 'skills'), join(ctx.home, '.claude', 'skills')));
    if (!useToken) {
      steps.push({ kind: 'note', text: `The first time, Claude Code asks you to sign in to ScrutifAI: type /mcp in Claude Code and pick ${name}.`,
        short: `It asks you to sign in the first time: type /mcp in it and pick ${name}.` });
    }
    return steps;
  },
};

function desktopConfigPath(ctx: Ctx): string {
  if (ctx.platform === 'win32') return join(ctx.appData, 'Claude', 'claude_desktop_config.json');
  if (ctx.platform === 'darwin') return join(ctx.home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json');
  return join(ctx.home, '.config', 'Claude', 'claude_desktop_config.json');
}

const claudeDesktop: Target = {
  id: 'claude-desktop',
  name: 'Claude Desktop',
  detect: (ctx) => existsSync(join(desktopConfigPath(ctx), '..')),
  plan(ctx, s) {
    const missing = needToken(s);
    if (missing) return [missing];
    // mcp-remote bridges the remote server to stdio. No space after "Authorization:": Claude Desktop on Windows does not
    // escape spaces in args, so the space lives in the env value (mcp-remote README).
    const entry = {
      command: 'npx',
      args: ['-y', 'mcp-remote', s.url, '--header', 'Authorization:${AUTH_HEADER}'],
      env: { AUTH_HEADER: `Bearer ${s.token}` },
    };
    return [
      jsonStep(s, desktopConfigPath(ctx), ['mcpServers'], entry, 'Add it in Claude Desktop: Settings, Developer, Edit Config.'),
      { kind: 'note', text: 'Restart Claude Desktop to load it. (On claude.ai you can also add the URL as a custom connector.)',
        short: 'Restart Claude Desktop to load it.' },
    ];
  },
};

function codexHome(ctx: Ctx): string { return ctx.env.CODEX_HOME || join(ctx.home, '.codex'); }
const toml = (v: string) => JSON.stringify(v);

const codex: Target = {
  id: 'codex',
  name: 'Codex',
  detect: (ctx) => Boolean(ctx.which('codex')) || existsSync(codexHome(ctx)),
  plan(ctx, s) {
    const path = join(codexHome(ctx), 'config.toml');
    const useToken = s.withToken && s.token;
    const name = nameOf(s);
    let block = `[mcp_servers.${name}]\nurl = ${toml(s.url)}\n`;
    if (useToken) block += `\n[mcp_servers.${name}.http_headers]\nAuthorization = ${toml(`Bearer ${s.token}`)}\n`;
    const next = upsertTomlTables(readOrNull(path, s), `mcp_servers.${name}`, block);
    const steps: Step[] = next === null
      ? [{ kind: 'manual', text: `${path} sets mcp_servers.${name} in a form we do not edit. Replace it with:\n${block}` }]
      : [{ kind: 'file', path, content: next, summary: `add [mcp_servers.${name}] to ${path}` }];
    if (isMain(s)) steps.push(...skillCopies(join(s.integrationsDir, 'codex'), join(ctx.home, '.agents', 'skills')));
    if (!useToken) steps.push({ kind: 'note', text: `Then sign in once: codex mcp login ${name}`, short: `Then sign in once: codex mcp login ${name}` });
    return steps;
  },
};

// The packaged Gemini extension names the production server. A copy in ~/.scrutifai/gemini-extension gets this
// install's MCP address (the one setting: the web address), and the user installs that copy.
function geminiExtension(ctx: Ctx, s: Spec): Step[] {
  const src = join(s.integrationsDir, 'gemini');
  const manifest = join(src, 'gemini-extension.json');
  if (!existsSync(manifest)) return [];
  const to = join(ctx.home, '.scrutifai', 'gemini-extension');
  let ext: Record<string, any>;
  try { ext = JSON.parse(readFileSync(manifest, 'utf8')); } catch { return []; }
  const server = ext.mcpServers?.[SERVER];
  if (server && typeof server === 'object') server.url = s.url;
  return [
    { kind: 'copy', from: src, to, summary: `Gemini extension -> ${to}` },
    { kind: 'file', path: join(to, 'gemini-extension.json'), content: JSON.stringify(ext, null, 2) + '\n', summary: `set the server address in ${to}` },
    // A note, not a step left for the user: Gemini CLI works with ScrutifAI without the extension.
    { kind: 'note', text: `Optional, the ScrutifAI extension (how to use computers and teams): gemini extensions install "${to}"` },
  ];
}

const gemini: Target = {
  id: 'gemini',
  name: 'Gemini CLI',
  detect: (ctx) => Boolean(ctx.which('gemini')) || existsSync(join(ctx.home, '.gemini')),
  plan(ctx, s) {
    const missing = needToken(s);
    if (missing) return [missing];
    const steps: Step[] = [jsonStep(s, join(ctx.home, '.gemini', 'settings.json'), ['mcpServers'],
      { httpUrl: s.url, headers: bearer(s) }, `Run: gemini mcp add --transport http --scope user --header "Authorization: Bearer <token>" ${nameOf(s)} ${s.url}`)];
    if (isMain(s)) steps.push(...geminiExtension(ctx, s));
    return steps;
  },
};

const cursor: Target = {
  id: 'cursor',
  name: 'Cursor',
  detect: (ctx) => existsSync(join(ctx.home, '.cursor')) || Boolean(ctx.which('cursor')),
  plan(ctx, s) {
    const missing = needToken(s);
    if (missing) return [missing];
    return [jsonStep(s, join(ctx.home, '.cursor', 'mcp.json'), ['mcpServers'], { url: s.url, headers: bearer(s) },
      'Add it in Cursor: Settings, MCP, Add new MCP server.')];
  },
};

function vscodeUserDir(ctx: Ctx): string {
  if (ctx.platform === 'win32') return join(ctx.appData, 'Code', 'User');
  if (ctx.platform === 'darwin') return join(ctx.home, 'Library', 'Application Support', 'Code', 'User');
  return join(ctx.home, '.config', 'Code', 'User');
}

const isFile = (p: string) => { try { return statSync(p).isFile(); } catch { return false; } };

/** VS Code has the entry `name` for this address in one of the user's own files: mcp.json of the default profile or
 *  of a named one (`servers`, VS Code 1.102 and later, where `code --add-mcp` writes), or the user settings of an
 *  older VS Code (`mcp.servers`). A file with comments is searched as text.
 *  With `token`: the entry must also hold that token. An entry VS Code kept from an earlier add holds an older one,
 *  which may be ended, so it does not count. */
export function vscodeHas(ctx: Ctx, name: string, url: string, token?: string): boolean {
  const auth = token ? `Bearer ${token}` : null;
  const user = vscodeUserDir(ctx);
  let profiles: string[] = [];
  try { profiles = readdirSync(join(user, 'profiles'), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => join(user, 'profiles', d.name)); } catch { /* none */ }
  for (const dir of [user, ...profiles]) {
    for (const file of ['mcp.json', 'settings.json']) {
      let text: string;
      try { text = readFileSync(join(dir, file), 'utf8'); } catch { continue; }
      try {
        const v = JSON.parse(text);
        const servers = file === 'mcp.json' ? v?.servers : v?.mcp?.servers;
        if (servers && typeof servers === 'object' && Object.hasOwn(servers, name) && servers[name]?.url === url
          && (!auth || servers[name]?.headers?.Authorization === auth)) return true;
      } catch {
        const at = text.indexOf(JSON.stringify(name));
        if (at >= 0 && text.indexOf(JSON.stringify(url), at) >= 0 && (!auth || text.indexOf(JSON.stringify(auth), at) >= 0)) return true;
      }
    }
  }
  return false;
}

/** VS Code's own program on Windows, found from its code.cmd: Code.exe and the cli.js it runs as Node
 *  (ELECTRON_RUN_AS_NODE=1). code.cmd itself cannot be started safely with the server JSON, which has quotes, so
 *  connect starts this pair with an argument list and no shell.
 *  The pair is read from the first match, in the first 16 KB of code.cmd, of the shape
 *  `"%~dp0..\<program>" "%~dp0..\<file>" %*` (not from the last line: nothing looks at where the match is). When that
 *  gives no usable pair: Code.exe next to `bin`, and resources\app\out\cli.js in the install or one folder down, taken
 *  only when there is exactly one. Both files must exist and be inside the install that holds code.cmd, the program
 *  must be an .exe and the file must end in resources\app\out\cli.js. null when they are not found. */
export function vscodeProgram(cmd: string): { exe: string; cli: string } | null {
  const root = resolve(dirname(cmd), '..');
  const inside = (p: string) => { const r = relative(root, p); return r !== '' && !r.startsWith('..') && !isAbsolute(r); };
  const parts = (p: string) => p.split(/[\\/]+/).filter(Boolean);
  const pair = (exe: string, cli: string) => (inside(exe) && inside(cli) && /\.exe$/i.test(exe)
    && /[\\/]resources[\\/]app[\\/]out[\\/]cli\.js$/i.test(cli) && isFile(exe) && isFile(cli) ? { exe, cli } : null);
  // The first match of that shape (VS Code's own file has one, the line that passes the arguments on).
  let text = '';
  try { text = readFileSync(cmd, 'utf8').slice(0, 16_384); } catch { /* unreadable: look in the folder */ }
  const line = /"%~dp0\.\.[\\/]([^"%]+)"\s+"%~dp0\.\.[\\/]([^"%]+)"\s+%\*/i.exec(text);
  const named = line ? pair(resolve(root, ...parts(line[1])), resolve(root, ...parts(line[2]))) : null;
  if (named) return named;
  // Otherwise Code.exe next to bin, and the one cli.js of the install (in it, or in its version folder).
  let folders: string[] = [];
  try { folders = readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => join(root, d.name)); } catch { /* no such folder */ }
  const found = [root, ...folders].map((d) => pair(join(root, 'Code.exe'), join(d, 'resources', 'app', 'out', 'cli.js'))).filter((x) => x !== null);
  return found.length === 1 ? found[0] : null;
}

const vscode: Target = {
  id: 'vscode',
  name: 'VS Code',
  detect: (ctx) => Boolean(ctx.which('code')) || existsSync(vscodeUserDir(ctx)),
  plan(ctx, s) {
    const useToken = tokenByCommand(ctx, s);
    const server: Record<string, unknown> = { name: nameOf(s), type: 'http', url: s.url };
    if (useToken) server.headers = bearer(s);
    const exe = ctx.which('code');
    // The user mcp.json path is not stated in VS Code's docs, so we use its own `code --add-mcp` (documented) or print it.
    const args = ['--add-mcp', JSON.stringify(server)];
    const summary = `add the ${nameOf(s)} server to your VS Code profile`;
    const how = `In VS Code run "MCP: Add Server", pick HTTP, and enter ${s.url}`;
    const byHand = (why: string): Step => ({ kind: 'manual', text: `${why} ${how}` });
    // VS Code's command can end well and save nothing: the entry is read back before VS Code is called connected.
    const verify = { has: () => vscodeHas(ctx, nameOf(s), s.url, useToken ? s.token : undefined), otherwise: `VS Code did not save the ${nameOf(s)} server. ${how}` };
    let step: Step;
    if (!exe) {
      step = byHand('The code command is not on PATH.');
    } else if (ctx.platform === 'win32' && /\.(cmd|bat)$/i.test(exe)) {
      // code.cmd: start what it starts, the way it does (it sets ELECTRON_RUN_AS_NODE and clears VSCODE_DEV).
      const real = vscodeProgram(exe);
      step = real
        ? { kind: 'command', file: real.exe, args: [real.cli, ...args], env: { ELECTRON_RUN_AS_NODE: '1', VSCODE_DEV: undefined }, summary, verify }
        : byHand('ScrutifAI could not add itself to VS Code on this PC.');
    } else {
      step = { kind: 'command', file: exe, args, summary, verify };
    }
    const steps: Step[] = [step];
    if (!useToken) {
      steps.push({ kind: 'note', text: 'VS Code asks you to sign in to ScrutifAI the first time it starts the server.',
        short: 'It asks you to sign in the first time.' });
    }
    return steps;
  },
};

const windsurf: Target = {
  id: 'windsurf',
  name: 'Windsurf',
  detect: (ctx) => existsSync(join(ctx.home, '.codeium', 'windsurf')),
  plan(ctx, s) {
    const missing = needToken(s);
    if (missing) return [missing];
    return [
      jsonStep(s, join(ctx.home, '.codeium', 'windsurf', 'mcp_config.json'), ['mcpServers'], { serverUrl: s.url, headers: bearer(s) },
        'Add it in Windsurf: Cascade, MCP servers, View raw config.'),
      { kind: 'note', text: 'In Windsurf, press Refresh in the MCP servers panel.', short: 'Press Refresh in its MCP servers panel.' },
    ];
  },
};

const opencode: Target = {
  id: 'opencode',
  name: 'opencode',
  detect: (ctx) => Boolean(ctx.which('opencode')) || existsSync(join(ctx.home, '.config', 'opencode')),
  plan(ctx, s) {
    const useToken = s.withToken && s.token;
    const name = nameOf(s);
    const tokenVar = isMain(s) ? 'SCRUTIFAI_TOKEN' : 'SCRUTIFAI_CLOUD_TOKEN';
    const entry: Record<string, unknown> = { type: 'remote', url: s.url };
    if (useToken) { entry.headers = { Authorization: `Bearer {env:${tokenVar}}` }; entry.oauth = false; }
    const snippet = JSON.stringify({ mcp: { servers: { [name]: entry } } }, null, 2);
    // opencode's config is changing shape, so we do not write it. Checked again on 2026-12-22 (Context7
    // /anomalyco/opencode): the docs of the current version put a server under mcp.servers.<name> ("V2 does not place
    // server names directly under mcp") with `disabled`, while opencode 1.19.5, the one version run on the build PC
    // (harnesses/opencode.ts), takes mcp.<name> with `enabled`. The two do not agree, so this stays a printed step.
    return [{
      kind: 'manual',
      text: `Add this to ${join(ctx.home, '.config', 'opencode', 'opencode.json')} (older opencode versions put the server directly under "mcp"):\n${snippet}\n`
        + (useToken ? `and set ${tokenVar} to your token.` : `Then sign in once: opencode mcp auth ${name}`),
    }];
  },
};

// Grok Build (xAI) and Muse Code (Meta). Each entry is the one the tool's own `mcp add` wrote on the build PC on
// 2026-12-28 (grok 2.0.25, Muse Code 1.5.5), so the file is written here and the tool's command need not be on PATH.
function grokHome(ctx: Ctx): string { return ctx.env.GROK_HOME || join(ctx.home, '.grok'); }

const grok: Target = {
  id: 'grok',
  name: 'Grok Build',
  detect: (ctx) => Boolean(ctx.which('grok')) || existsSync(grokHome(ctx)),
  plan(ctx, s) {
    const path = join(grokHome(ctx), 'config.toml');
    const useToken = s.withToken && s.token;
    const name = nameOf(s);
    let block = `[mcp_servers.${name}]\nurl = ${toml(s.url)}\nenabled = true\n`;
    if (useToken) block += `\n[mcp_servers.${name}.headers]\nAuthorization = ${toml(`Bearer ${s.token}`)}\n`;
    const next = upsertTomlTables(readOrNull(path, s), `mcp_servers.${name}`, block);
    const steps: Step[] = next === null
      ? [{ kind: 'manual', text: `${path} sets mcp_servers.${name} in a form we do not edit. Replace it with:\n${block}` }]
      : [{ kind: 'file', path, content: next, summary: `add [mcp_servers.${name}] to ${path}` }];
    if (!useToken) {
      steps.push({ kind: 'note', text: `The first time, Grok asks you to sign in to ScrutifAI in your browser. If it does not: type /mcps in Grok, pick ${name} and press i.`,
        short: `It asks you to sign in the first time. If it does not: type /mcps in it, pick ${name} and press i.` });
    }
    return steps;
  },
};

function museSettings(ctx: Ctx): string { return join(ctx.env.XDG_CONFIG_HOME || join(ctx.home, '.config'), 'muse', 'settings.json'); }

const muse: Target = {
  id: 'muse',
  name: 'Muse Code',
  detect: (ctx) => Boolean(ctx.which('muse')) || existsSync(dirname(museSettings(ctx))),
  plan(ctx, s) {
    const path = museSettings(ctx);
    const useToken = s.withToken && s.token;
    const name = nameOf(s);
    const entry: Record<string, unknown> = { type: 'streamable-http', url: s.url };
    if (useToken) entry.headers = bearer(s);
    const byHand = `Run: muse mcp add ${name} --url ${s.url}` + (useToken ? ' -H "Authorization: Bearer <token>"' : `\nThen sign in once: muse mcp login ${name}`);
    let step: Step;
    try {
      // Muse Code refuses a settings file without schema_version, so a new file starts with it.
      step = { kind: 'file', path, content: mergeJsonServer(readOrNull(path, s) ?? '{"schema_version": 1}', ['mcpServers'], name, entry), summary: `add "${name}" to ${path}` };
    } catch (e) {
      return [{ kind: 'manual', text: `${path} could not be read safely (${(e as Error).message}). ${byHand}` }];
    }
    const steps: Step[] = [step];
    if (!useToken) steps.push({ kind: 'note', text: `Then sign in once: muse mcp login ${name}`, short: `Then sign in once: muse mcp login ${name}` });
    return steps;
  },
};

export const TARGETS: Target[] = [claudeCode, claudeDesktop, codex, gemini, cursor, vscode, windsurf, opencode, grok, muse];

export function shellArg(a: string): string {
  return /^[\w@%+=:,./-]+$/.test(a) ? a : `"${a.replace(/(["\\$`])/g, '\\$1')}"`;
}
