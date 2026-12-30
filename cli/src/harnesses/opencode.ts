// opencode, for an API key or a local model (spec A2, A4-A6). NO MODEL CALL WAS MADE with it on the build PC. The
// config is the shape opencode-ai 1.19.5 takes, the version this repo measured (the retired built-in agent:
// `permission` object, `provider.<id>.options`, `mcp.<name>`, `{env:NAME}`). Only ScrutifAI's own copy at that exact
// version is ever run (agents/store.ts toolBin), never one on PATH: another version may read this config differently.
// Confirmed from the opencode source (Context7 /anomalyco/opencode, 2026-12-22): `opencode run --format json` reads
// the prompt from piped stdin when no message is given, and OPENCODE_CONFIG names a per-run config file.
//
// Where opencode looks for config, checked on 1.19.5 with `opencode debug config` and `opencode debug agent build`
// (2026-12-22, a throwaway home, no sign-in, no model call): the user's global config, then OPENCODE_CONFIG, then
// `opencode.json` in the working folder AND in the folders above it, then `.opencode/`, then OPENCODE_CONFIG_CONTENT.
// A planted `opencode.json` in the working folder turned `bash` on and added an MCP server. So a member never runs
// in a folder it (or another member) can write to between starts:
//   - its working folder is its own empty folder in the team's private folder, emptied before every start
//     (LaunchPlan.freshDirs), and the shared out folder is only allowed as an outside folder;
//   - XDG_CONFIG_HOME is another empty folder of its own, so the owner's own global opencode config is not read;
//   - OPENCODE_DISABLE_PROJECT_CONFIG=1 (checked: the planted file is then not read);
//   - OPENCODE_CONFIG_CONTENT repeats the member's limits (checked: it wins over the same keys of a project config);
//   - `--pure` and OPENCODE_DISABLE_CLAUDE_CODE=1: no plugins, no Claude Code files.
// NOT checked: that OPENCODE_DISABLE_PROJECT_CONFIG also skips a `.opencode` folder (the emptied folder covers it),
// and what a real model request lists as tools (docs/manual check before release).
//
// Measured on 1.19.5 (2026-11-04): a `tools` denial does nothing while "permission" is "allow", and a `tools` key next
// to a permission object breaks it. So a member gets a permission object with "*": "deny" first and the few things it
// may do after it: the last matching key wins. After an opencode upgrade, check again by reading the `tools` list of a
// real model request.
//
// opencode's own calls, read from the program text of 1.19.5 and run once with its real program in a throwaway home,
// every web request sent to a local logger that refused it (2026-12-22, `opencode models` and `opencode debug config`,
// no sign-in, no model call):
//   - A session's title and summaries use the title agent's model, else `small_model`, else a small model of the SAME
//     provider (a "haiku", "flash" or "nano" one), else the session's model. 1.19.5 has no fall-back to opencode's own
//     hosted provider. `small_model` is set to the member's model, so no other model of the provider is called either.
//   - `enabled_providers` holds the member's provider only: no other provider is loaded (the schema's words: "ONLY
//     these providers will be enabled").
//   - At every start opencode downloads its list of models from models.opencode.ai. Seen: two tries without
//     OPENCODE_DISABLE_MODELS_FETCH, none with it. A local model or another address is written out in the config and
//     needs no list, so the download is off for those ("Nothing leaves your PC"). A provider opencode knows itself
//     (Anthropic, OpenAI, OpenRouter) takes its models from that list: the download stays, or a model newer than the
//     list inside the package would not be found. It sends nothing of the user's.
//   - The update check reads opencode's GLOBAL config, which is an empty folder for a member, so `autoupdate: false`
//     in this file is not what stops it: OPENCODE_DISABLE_AUTOUPDATE=1 is. OPENCODE_DISABLE_LSP_DOWNLOAD=1 stops the
//     download of a language server when a member opens a code file.
//   - In the background of every start it installs @opencode-ai/plugin from registry.npmjs.org with an npm built into it.
//     On 2026-12-29 working out that package's versions never ended: the process stayed at 100% CPU and did nothing more
//     about 15 seconds after its start (seen on 1.18.35, 1.19.4, 1.19.5 and 1.19.6, Linux and Windows, with no ScrutifAI
//     setting at all). With npm_config_offline=true the install fails at once and the run goes on. A member uses no plugin.
// NOT proven here: what a real session sends. The request list of a first real run is the check (owner, MP1 to MP4).
//
// One config file per member in the team's private folder. It holds no secret: the API key and the member's ScrutifAI
// token come from the environment ({env:SCRUTIFAI_LLM_KEY}, {env:SCRUTIFAI_AUTH}).
import { join } from 'node:path';
import { readKeys, toolBin, type ProviderEntry } from '../agents/store.ts';
import { isModelId, isPlainValue } from '../agents/validate.ts';
import { memberKey, MEMBER_HEADER, TEAM_SERVER, type Harness } from './types.ts';

export interface Provider {
  name: string;
  /** opencode knows this provider itself: it only needs the key. */
  builtin?: boolean;
  /** The address when the user typed none (the local model servers), or the provider's one address (`keyOnly`). */
  baseUrl?: string;
  /** Its address is its own and is never typed, and it cannot be used without an API key (Scaleway). */
  keyOnly?: boolean;
  /** The AWS region when the user typed none (Amazon Bedrock). */
  region?: string;
  /** The name opencode knows this provider by, when it is not the id here (an id here has no "-"). */
  opencodeId?: string;
  /** Where its model calls go, for the launcher's "is the internet back" check. */
  probe?: string;
}

// Scaleway and Amazon Bedrock (2026-12-27). NO MODEL CALL WAS MADE and opencode was not on the build PC, so neither
// config was run: both are written from opencode's source at the tag v1.19.5 (packages/opencode/src/provider/provider.ts,
// packages/core/src/v1/config/provider.ts) and from the two companies' pages. The first real run is the owner's check.
//   - Scaleway Generative APIs speak the OpenAI API at https://api.scaleway.ai/v1, with the secret key of a Scaleway
//     IAM API key as the Bearer key (scaleway.com/en/docs/generative-apis/quickstart). opencode 1.19.5 lists a
//     "scaleway" provider of its own with the same address. ScrutifAI still writes the address and the model out, as
//     for any other address: the key then only goes to the address in this file, and a model newer than opencode's
//     list works.
//   - Amazon Bedrock is opencode's own "amazon-bedrock" provider (the Converse API through @ai-sdk/amazon-bedrock
//     4.0.166), not Bedrock's OpenAI-compatible address: AWS serves only some models there, on two addresses whose
//     path differs by model, while Converse "works with all Amazon Bedrock models that support messages" (AWS's
//     words). With `options.apiKey` opencode 1.19.5 skips the AWS credential chain and the SDK sends the key as
//     "Authorization: Bearer" (a Bedrock API key, AWS's AWS_BEARER_TOKEN_BEDROCK). `options.region` wins over
//     AWS_REGION of the owner's environment and gives the address bedrock-runtime.<region>.amazonaws.com. opencode
//     adds the "us." or "eu." an Anthropic or Nova model id needs in that region, and sends a model its list marks
//     for Bedrock's other address (bedrock-mantle) there with the same key and region. The model is written out too,
//     so a model or an inference profile that is not in opencode's list is found. The entry holds only
//     `status: "active"`, which keeps all else opencode's list knows about the model: opencode drops a model its list
//     calls "deprecated" (54 of its 228 Bedrock models on 2026-12-27, Claude Sonnet 4.5 among them), and whether a
//     model the user named still answers is for AWS to say.
//   - Only a long-term Bedrock key can be saved: a short-term one (12 hours at most) has an "&" in it, which a key
//     here may not have (agents/validate.ts).

/** The providers the Connect page offers (spec A1). `custom` is any other OpenAI-compatible address. */
export const PROVIDERS: Record<string, Provider> = {
  anthropic: { name: 'Anthropic', builtin: true, probe: 'https://api.anthropic.com' },
  openai: { name: 'OpenAI', builtin: true, probe: 'https://api.openai.com' },
  openrouter: { name: 'OpenRouter', builtin: true, probe: 'https://openrouter.ai' },
  scaleway: { name: 'Scaleway', keyOnly: true, baseUrl: 'https://api.scaleway.ai/v1' },
  bedrock: { name: 'Amazon Bedrock', builtin: true, region: 'us-east-1', opencodeId: 'amazon-bedrock' },
  ollama: { name: 'Ollama', baseUrl: 'http://127.0.0.1:11434/v1' },
  lmstudio: { name: 'LM Studio', baseUrl: 'http://127.0.0.1:1234/v1' },
  custom: { name: 'Other provider' },
};

/** A provider that cannot be used without an API key. */
export const needsKey = (def: Provider): boolean => Boolean(def.builtin || def.keyOnly);

/** What a team member may do: use its team tools, read and write in its own folder. No shell, no web, no subagents,
 *  nothing outside the folder. "*" must stay first. */
export const OPENCODE_PERMISSION: Record<string, 'allow' | 'deny'> = {
  '*': 'deny',
  read: 'allow',
  glob: 'allow',
  grep: 'allow',
  list: 'allow',
  edit: 'allow',
  todowrite: 'allow',
  todoread: 'allow',
  [`${TEAM_SERVER}_*`]: 'allow',
  bash: 'deny',
  webfetch: 'deny',
  websearch: 'deny',
  task: 'deny',
  external_directory: 'deny',
  // The owner's own ScrutifAI servers (from `connect`) have no member header: never for a team member, whatever the
  // owner's own opencode config allows. These stay last.
  'scrutifai_*': 'deny',
  'scrutifai-cloud_*': 'deny',
  'scrutifai-proto_*': 'deny',
};

/** The member's limits with the one outside folder it may use: the team's out folder. Rules are read in key order
 *  and the last match wins, so "*" is first in each list. Accepted by 1.19.5 (`opencode debug agent build`). */
export function memberPermission(outDir: string, platform: NodeJS.Platform = process.platform): Record<string, unknown> {
  const dir = outDir.replace(/[\\/]+$/, '');
  // A folder name with { or } could be read by opencode as something to fill in: such an out folder is not allowed.
  const forms = /[{}]/.test(dir) || !dir ? [] : platform === 'win32' ? [dir.replace(/\//g, '\\'), dir.replace(/\\/g, '/')] : [dir];
  const outside: Record<string, 'allow' | 'deny'> = { '*': 'deny' };
  for (const f of new Set(forms)) {
    const sep = f.includes('\\') ? '\\' : '/';
    outside[f] = 'allow';
    outside[`${f}${sep}*`] = 'allow';
    outside[`${f}${sep}**`] = 'allow';
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(OPENCODE_PERMISSION)) out[k] = k === 'external_directory' ? outside : v;
  return out;
}

/** The provider with this id, or undefined (never something inherited, like "constructor"). */
export const providerOf = (id: string): Provider | undefined => (Object.hasOwn(PROVIDERS, id) ? PROVIDERS[id] : undefined);

/** What a member reads in place of opencode's own system text, which is about writing code in a terminal (style, tests,
 *  git, answers under four lines): a member may be asked for anything, and its team prompt says how to work. Checked on
 *  1.19.5 with a local stand-in for the model (2026-12-29): with `agent.build.prompt` set, opencode's own text is gone
 *  and the MCP server's instructions are still sent. */
export const OPENCODE_SYSTEM = `You are an AI agent that works for a person on a computer of your own. The work can be anything: research, writing, spreadsheets, design, engineering or code. Do not assume that a request is about software. Do what was asked, no more: when the person asks a question, answer it before you do anything else. Check your work before you call it done, and say plainly what you did not check.`;

const KEY_ENV = 'SCRUTIFAI_LLM_KEY';
const AUTH_ENV = 'SCRUTIFAI_AUTH';

const trimUrl = (u: string) => u.replace(/\/+$/, '');
function originOf(url: string): string | undefined {
  try { return new URL(url).origin; } catch { return undefined; }
}

/** `openrouter/qwen/qwen3-coder` -> provider openrouter, model qwen/qwen3-coder. */
export function splitModel(id: string): { provider: string; model: string } | null {
  const i = id.indexOf('/');
  return i > 0 && i < id.length - 1 ? { provider: id.slice(0, i), model: id.slice(i + 1) } : null;
}

/** Where a provider's calls go: its one address (a saved one is not used for it), else the typed one, else its own. */
const addressOf = (def: Provider, entry: ProviderEntry): string => (def.keyOnly ? def.baseUrl : entry.baseUrl ?? def.baseUrl) ?? '';

function providerConfig(id: string, def: Provider, entry: ProviderEntry, model: string): Record<string, unknown> {
  const key = entry.apiKey ? { apiKey: `{env:${KEY_ENV}}` } : {};
  if (def.region) return { options: { region: entry.region ?? def.region, ...key }, models: { [model]: { status: 'active' } } };
  if (def.builtin) return { options: { ...key } };
  return {
    npm: '@ai-sdk/openai-compatible', name: def.name,
    options: { baseURL: trimUrl(addressOf(def, entry)), ...key },
    models: { [model]: { name: model } },
  };
}

export const opencode: Harness = {
  id: 'opencode',
  name: 'opencode',
  detect: (ctx) => toolBin(ctx, 'opencode'),
  models(ctx) {
    // Only what `plan` can run: a provider ScrutifAI knows, with its key (or, for a model server, its address).
    return Object.entries(readKeys(ctx)).flatMap(([id, entry]) => {
      const def = providerOf(id);
      if (!def || needsKey(def) && !entry.apiKey || !def.builtin && !(entry.baseUrl ?? def.baseUrl)) return [];
      return entry.models.filter((m) => isModelId(`${id}/${m}`)).map((m) => ({
        id: `${id}/${m}`, name: `${m} (${def.name})`.slice(0, 80), harness: 'opencode',
      }));
    });
  },
  plan(ctx, exe, m) {
    const parts = splitModel(m.model);
    const def = parts ? providerOf(parts.provider) : undefined;
    if (!parts || !def) throw new Error(`${m.model} is not a model ScrutifAI connected. Connect it on the Connect page.`);
    const keys = readKeys(ctx);
    const entry = Object.hasOwn(keys, parts.provider) ? keys[parts.provider] : undefined;
    if (!entry || needsKey(def) && !entry.apiKey || !def.builtin && !(entry.baseUrl ?? def.baseUrl)) {
      throw new Error(`${def.name} is not connected on this computer. Connect it on the Connect page.`);
    }
    // Only a model that was saved on the Connect page (plain names only, store.ts readKeys) goes into the arguments
    // and the config: nothing else can bring a `"` or a `{env:...}` here.
    if (!isModelId(m.model) || !entry.models.includes(parts.model)) {
      throw new Error(`${m.model} is not a model ScrutifAI connected. Connect it on the Connect page.`);
    }
    // The member's token, run id and MCP address come from the server. They go into this config, or into the
    // environment opencode fills it from, and opencode fills {file:...} there too: plain values only.
    if (![m.token, m.runId, m.mcpUrl].every(isPlainValue)) {
      throw new Error('This member\'s sign-in or address cannot be used with opencode. Start the team again.');
    }
    // The out folder's path goes into the config too (a folder may have spaces and other signs, but not these).
    if (/[{}]/.test(m.outDir)) throw new Error('opencode cannot work in a folder with { or } in its name. Start ScrutifAI from another folder.');
    const key = memberKey(m.label);
    const file = join(m.privDir, `opencode-${key}.json`);
    // The owner's own opencode config is not for a team member (its MCP servers, its allow rules): opencode looks for
    // it in this folder, which is the member's own and empty at every start. Measured on 1.19.5 (re-review RR-3).
    const xdg = join(m.privDir, `opencode-${key}-config`);
    const permission = memberPermission(m.outDir, ctx.platform);
    // The provider and the model as opencode names them: ScrutifAI's own, but "amazon-bedrock" for Amazon Bedrock.
    const provider = def.opencodeId ?? parts.provider;
    const model = `${provider}/${parts.model}`;
    const config = {
      $schema: 'https://opencode.ai/config.json',
      autoupdate: false,
      share: 'disabled',
      model,
      small_model: model,
      enabled_providers: [provider],
      permission,
      agent: { build: { prompt: OPENCODE_SYSTEM } },
      provider: { [provider]: providerConfig(parts.provider, def, entry, parts.model) },
      mcp: { [TEAM_SERVER]: { type: 'remote', url: m.mcpUrl, enabled: true,
        headers: { Authorization: `{env:${AUTH_ENV}}`, [MEMBER_HEADER]: m.runId } } },
    };
    return {
      file: exe,
      // No message argument: `opencode run` reads the prompt from stdin.
      args: ['run', '--pure', '--format', 'json', '--model', model],
      env: {
        OPENCODE_CONFIG: file,
        XDG_CONFIG_HOME: xdg,
        OPENCODE_DISABLE_PROJECT_CONFIG: '1',
        OPENCODE_DISABLE_CLAUDE_CODE: '1',
        OPENCODE_DISABLE_AUTOUPDATE: '1',
        OPENCODE_DISABLE_LSP_DOWNLOAD: '1',
        npm_config_offline: 'true', // no plugin install from npm (see the top of this file)
        ...(def.builtin ? {} : { OPENCODE_DISABLE_MODELS_FETCH: '1' }),
        OPENCODE_CONFIG_CONTENT: JSON.stringify({ permission }),
        [AUTH_ENV]: `Bearer ${m.token}`, ...(entry.apiKey ? { [KEY_ENV]: entry.apiKey } : {}),
      },
      // Never the out folder: opencode reads `opencode.json` from its working folder and the folders above it.
      cwd: join(m.privDir, `opencode-${key}-cwd`),
      freshDirs: [join(m.privDir, `opencode-${key}-cwd`), xdg],
      files: [{ path: file, content: JSON.stringify(config, null, 2) + '\n' }],
      probeUrl: def.probe ?? (def.region ? `https://bedrock-runtime.${entry.region ?? def.region}.amazonaws.com` : originOf(addressOf(def, entry))),
    };
  },
};
