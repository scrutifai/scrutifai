#!/usr/bin/env node
// The `scrutifai` command (the package's bin). `main` takes the arguments and a Ctx so tests can run it without touching this PC.
import { parseArgs } from 'node:util';
import { readFileSync, realpathSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { apiClient } from './api.ts';
import { appsCommand } from './apps.ts';
import { activePlace, isPlaceName, loadConfig, loadPlaces, NO_LOCAL, noSignIn, PLACE_NAMES, placeLabel, setActivePlace, signInAdvice,
  teamPlace, withPlace,
  type Config, type PlaceName } from './config.ts';
import { placeServers, runConnect } from './connect/index.ts';
import { TARGETS } from './connect/targets.ts';
import { installDockerCommand } from './docker_desktop.ts';
import { defaultCtx, type Ctx } from './env.ts';
import './helper_apps.ts';
import './helper_cloud.ts';
import './helper_connect.ts';
import './helper_folder.ts';
import './helper_graphics.ts';
import { GRAPHICS_MODES, isGraphicsMode } from './graphics.ts';
import { detectHarnesses } from './harnesses/index.ts';
import { isLoopback, runHelper } from './helper.ts';
import { parseLayout, runTeam, runWorker, stopTeam } from './launcher.ts';
import { continueTeam } from './agents/continue-team.ts';
import { down, interruptAction, localPhase, localStatus, openApp, openInstall, up, update } from './local.ts';
import { deviceLogin, logout } from './login.ts';
import { choiceFromText } from './packs.ts';
import { INTEGRATIONS_DIR, PKG_ROOT } from './paths.ts';

export function version(): string {
  try { return JSON.parse(readFileSync(join(PKG_ROOT, 'package.json'), 'utf8')).version; } catch { return '0.0.0'; }
}

const HELP = `ScrutifAI: give your AI agent its own computers. Watch them work.

Usage: npx scrutifai [command]

  (no command)          The first time, asks where ScrutifAI should run: on this PC (start) or on ScrutifAI's
                        servers (connect). After that: sign in if needed, then connect the AI tools on this computer.
  start                 Start ScrutifAI on this PC (needs Docker) and open it in a window of its own, signed in.
                        The first time, it also puts a ScrutifAI icon on your desktop and in the app menu.
                        "up" is the older name of "start" and still works.
      --port <n>        The app's port on this PC (default 8642).
      --slots <n>       How many computers may run at once (default: from this PC's memory).
      --apps <choice>   The programs your computers have: recommended, basic, or names with commas
                        between them (see: npx scrutifai apps). Without it, the first start asks.
      --graphics-card <auto|on|off>
                        Computers that use this PC's graphics card: auto (on when this PC can do it, the
                        default), on, or off. The Programs page of the app has the same switch.
      --certs <folder>  For developers: a folder with proxy certificate files to use, not ones made here.
      --browser         Open it in a tab of your browser, not in a window of its own.
      --no-shortcut     Do not make the icon.
      --wait-on-error   When the start fails, wait for Enter before the window closes (the icon uses this).
      --host-app        For the ScrutifAI desktop app, which starts this itself: open nothing and make no icon,
                        write the sign-in link as one line of JSON, stop when the input closes or says "stop".
                        The first start asks nothing and takes the basic programs. No line names a command.
  install-docker        On Windows: install Docker Desktop, which "start" needs. It comes from Docker with its own
                        terms. This asks first, and you accept Docker's terms yourself. "start" offers the same.
  open                  Open ScrutifAI on this PC in a window of its own, signed in. Takes --browser too.
  down                  Stop ScrutifAI on this PC. Running computers save their files first.
      --force           Do not ask before ending computers whose files could not be saved.
  update                Restart ScrutifAI on this PC with the versions this copy names. A released copy
                        downloads a part that is missing first. Takes --force too.
  apps                  List the programs your computers can have, with their sizes and what is installed.
      apps add <name>     Add a program to your computers. Several names may follow.
      apps remove <name>  Take a program off your computers.
      apps community      List the programs other people made (the community list). ScrutifAI has
                        not checked them for safety. Add one with: apps add community/<name>
                        It shows a warning and asks first. --yes answers the question.
                        Computers that are running keep the programs they started with.
  login                 Sign in to ScrutifAI's servers in your browser.
  logout                Forget that sign-in on this computer.
  use local|cloud       Where commands work from now on: this PC (local) or ScrutifAI's servers (cloud).
  connect               Add ScrutifAI to the AI tools on this computer, then open ScrutifAI.
                        With ScrutifAI on this PC, its computers are "scrutifai" and, once you sign in,
                        the ones on ScrutifAI's servers are "scrutifai-cloud".
      --tool <name>     Only this tool: ${TARGETS.map((t) => t.id).join(', ')}
      --details         Show every changed file, backup and step.
      --dry-run         Show the changes, change nothing.
      --with-token      Put your token in every tool's config (no second sign-in in tools that support it).
                        ScrutifAI on this PC puts its saved token there without this. A token lasts 90 days:
                        start ScrutifAI again after that, then run connect. On Linux and Mac, Claude Code
                        and VS Code get no token and sign in themselves.
      --no-open         Do not open ScrutifAI when the tools are added.
  team "<task>"         Start a team: a Lead on its own computer, then workers when you press Start workers.
      --name <text>     Team name (default: the task's first line).
      --workers <n>     Start n workers at once (default 0: the Lead proposes them).
      --model <id>      The Lead's model (default: the first one connected).
      --gpu             With --workers: W1 gets a GPU computer when one is free. With --layout: one worker needs a GPU.
      --layout <shape>  The team's shape: <sub-Leads>x<workers each>[+<Lead's own workers>], like 3x3 (13 computers).
                        The Lead proposes it, and each proposal that fits starts by itself (auto start).
                        Experimental, with ScrutifAI on your own PC: a third level of Leads,
                        <sub-Leads>x<workers each>x<group Leads each>x<workers per group Lead>[+<Lead's own workers>],
                        like 2x1x2x3 (21 computers). Not tested at this size yet. Every member is an AI agent that
                        uses your own AI subscription, and a team never has more computers than your PC runs at once.
      --no-auto-start   With --layout: you press Start workers for each proposal instead.
      --subagents       Each Claude Code agent of the team may start up to 2 subagents. They work on their agent's
                        computer, get none of their own, and use your AI subscription too.
      --attach <id>     Start agents for the workers of a team that already exists.
                        With --model, also for its Lead when no agent runs for it.
      --continue <id>   Start a stopped team again: its computers with their files, its chat, and its agents.
                        Programs installed outside the home folder are not kept.
      --no-agents       Make the team and write the agents' files, start no agent.
  worker --team <id> --label <W1>
                        Start one member's agent on this computer and wait for it.
  status                ScrutifAI on this PC (when it is set up here), both places, agent tools found here, and your live teams.
  helper --api <address>
                        For a ScrutifAI that already runs on this PC: do what its app asks of this PC (install an
                        agent, start a team's agents). The address must be on this PC, like http://127.0.0.1:8000.
                        Needs SCRUTIFAI_LOCAL_TOKEN.
  stop <team id>        Stop a team's agents on this computer and its computers.

  --place local|cloud   With team, worker or stop: work with that place for this one command.
                        With connect: add only that place's entry.
                        With login or logout: that place's sign-in.

Settings: ~/.scrutifai/config.json. SCRUTIFAI_API and SCRUTIFAI_WEB override the addresses of the place in use.`;

async function ensureToken(ctx: Ctx): Promise<string> {
  const cfg = loadConfig(ctx);
  if (cfg.token) return cfg.token;
  // The place in use answers the browser sign-in: the servers, or ScrutifAI on this PC (`start` saves no token for it).
  return deviceLogin(ctx, { place: activePlace(ctx) });
}

/** What a new user types in their AI tool first (the same words on the app's Connect page). */
export const FIRST_ASK = 'Use ScrutifAI to make a spreadsheet of the 10 largest countries.';

/** The question of `npx scrutifai` with no command, on a PC where nothing says yet where ScrutifAI should run. One
 *  text, handed to the terminal whole: where there is no terminal to ask on, none of it is printed. */
export const WHERE_QUESTION = [
  'Where should ScrutifAI run?',
  '  1. On this PC. Your computers run here, in Docker.',
  "  2. On ScrutifAI's servers. You sign in, and your AI tools use the computers there.",
  'Type 1 or 2, then press Enter: ',
].join('\n');

/** Why `npx scrutifai` with no command does not ask where ScrutifAI should run, or null when it asks:
 *   option     an option came with it (--tool, --dry-run, --place, ...): those are options of `connect`
 *   named      SCRUTIFAI_PLACE, SCRUTIFAI_API or SCRUTIFAI_WEB names the place or its address for this run
 *   this-pc    ScrutifAI has run on this PC: `start` saved this PC's address when it got as far as running. A
 *              settings file alone is a first start that did not finish, so the person is asked again
 *   signed-in  a sign-in to ScrutifAI's servers is saved
 *  In each of these the command does what it always did: sign in if needed, then connect the AI tools. */
export function whyNoQuestion(ctx: Ctx, optionGiven: boolean): 'option' | 'named' | 'this-pc' | 'signed-in' | null {
  if (optionGiven) return 'option';
  if (ctx.env.SCRUTIFAI_PLACE || ctx.env.SCRUTIFAI_API || ctx.env.SCRUTIFAI_WEB) return 'named';
  const places = loadPlaces(ctx);
  if (places.local) return 'this-pc';
  if (places.cloud.token) return 'signed-in';
  return null;
}

/** Ask where ScrutifAI should run. `start` or `connect`: the command to go on with. `connect` also when there is
 *  nobody to ask (no terminal). `none`: three answers that were no choice. `stopped`: Ctrl+C at the question. */
async function askWhere(ctx: Ctx, signal?: AbortSignal): Promise<'start' | 'connect' | 'none' | 'stopped'> {
  if (!ctx.ask) return 'connect';
  for (let n = 0; n < 3; n++) {
    const a = await ctx.ask(WHERE_QUESTION);
    if (a === null) return signal?.aborted ? 'stopped' : 'connect';
    const t = a.trim().toLowerCase().replace(/\s+/g, ' ');
    if (t === '1' || t === 'pc' || t === 'this pc' || t === 'on this pc') {
      ctx.out('To start ScrutifAI on this PC another time, run: npx scrutifai start');
      return 'start';
    }
    if (t === '2' || t === 'servers' || t === "scrutifai's servers" || t === "on scrutifai's servers") {
      ctx.out("To use ScrutifAI's servers another time, run: npx scrutifai connect");
      return 'connect';
    }
    if (n < 2) ctx.out("Type 1 for this PC, or 2 for ScrutifAI's servers.");
  }
  ctx.out("Nothing was chosen. For this PC, run: npx scrutifai start   For ScrutifAI's servers, run: npx scrutifai connect");
  return 'none';
}

/** The wait of `up --wait-on-error`: until Enter, until Ctrl+C (the signal), or until there is nothing to read from.
 *  Only at a terminal: an input that is not one (a pipe a starting program keeps open and never writes to) has
 *  nobody to press Enter, so nothing is waited for. */
export function enterPressed(signal?: AbortSignal, input: NodeJS.ReadableStream & { isTTY?: boolean } = process.stdin): Promise<void> {
  if (signal?.aborted || !input.isTTY) return Promise.resolve();
  return new Promise((resolve) => {
    const rl = createInterface({ input });
    const stop = () => rl.close();
    signal?.addEventListener('abort', stop, { once: true });
    rl.once('line', stop);
    rl.once('close', () => { signal?.removeEventListener('abort', stop); resolve(); });
  });
}

/** For `up --host-app` and `install-docker --host-app`: call `stop` once, when the line `stop` arrives on the input or the input ends. The ScrutifAI
 *  desktop app starts `up` without a console, and Windows has no Ctrl+C for such a program: the app stops it by
 *  closing this pipe. An app that crashed closes it too, so nothing it started is left half alive. */
export function stopOnInput(input: NodeJS.ReadableStream, stop: () => void): void {
  let done = false;
  const once = () => { if (!done) { done = true; stop(); } };
  const rl = createInterface({ input });
  rl.on('line', (line) => { if (line.trim() === 'stop') once(); });
  rl.on('close', once);
  // a broken pipe: the app is gone. Newer Node versions pass the input's error on to the line reader.
  input.on('error', once);
  rl.on('error', once);
}

export async function main(argv: string[], ctx: Ctx, o: { signal?: AbortSignal;
  /** What stops this command as the first Ctrl+C does. `up --host-app` calls it when its input closes or says stop. */
  stop?: () => void;
  /** Tests: the input `up --host-app` reads, in place of standard input. */
  input?: NodeJS.ReadableStream;
  /** Tests: the two outputs of `up --host-app`, in place of standard output and the error output. */
  output?: Array<{ on(event: 'error', listener: (e: Error) => void): unknown }>;
  /** Tests: the wait for Enter of `up --wait-on-error`, and this command's own entry file. */
  waitForEnter?: () => Promise<void>; entry?: string } = {}): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv, allowPositionals: true, strict: true,
      options: {
        help: { type: 'boolean', short: 'h' }, version: { type: 'boolean', short: 'v' },
        tool: { type: 'string' }, 'dry-run': { type: 'boolean' }, 'with-token': { type: 'boolean' },
        name: { type: 'string' }, workers: { type: 'string' }, model: { type: 'string' }, attach: { type: 'string' },
        continue: { type: 'string' },
        'no-agents': { type: 'boolean' }, gpu: { type: 'boolean' }, layout: { type: 'string' }, 'no-auto-start': { type: 'boolean' }, subagents: { type: 'boolean' }, team: { type: 'string' }, label: { type: 'string' },
        api: { type: 'string' },
        place: { type: 'string' },
        port: { type: 'string' }, slots: { type: 'string' }, certs: { type: 'string' }, force: { type: 'boolean' },
        details: { type: 'boolean' }, 'no-open': { type: 'boolean' }, browser: { type: 'boolean' },
        'no-shortcut': { type: 'boolean' }, 'wait-on-error': { type: 'boolean' }, apps: { type: 'string' },
        'host-app': { type: 'boolean' }, 'graphics-card': { type: 'string' }, yes: { type: 'boolean' },
      },
    });
  } catch (e) {
    ctx.out((e as Error).message);
    ctx.out('Run npx scrutifai --help for the commands.');
    return 2;
  }
  const { values: v, positionals: pos } = parsed;
  let cmd = pos[0];
  if (v.help || cmd === 'help') { ctx.out(HELP); return 0; }
  if (v.version) { ctx.out(version()); return 0; }
  try {
    // No command: `connect`, as it always was. Only on a PC where nothing says yet where ScrutifAI should run, and
    // with someone to ask, the person chooses between this PC (`start`) and ScrutifAI's servers (`connect`) first.
    if (cmd === undefined) {
      const where = whyNoQuestion(ctx, Object.keys(v).length > 0) === null ? await askWhere(ctx, o.signal) : 'connect';
      if (where === 'stopped') { ctx.out('Stopped. Nothing was changed.'); return 0; }
      if (where === 'none') return 1;
      cmd = where;
    }
    if (v.place !== undefined) {
      ctx = withPlace(ctx, v.place);
    } else if (!ctx.env.SCRUTIFAI_PLACE) {
      // A team remembers the place it was started on (config.ts teamPlace): stop, worker and --attach go there.
      const team = cmd === 'stop' ? pos[1] : cmd === 'worker' ? v.team : cmd === 'team' ? v.attach ?? v.continue : undefined;
      const remembered = team ? teamPlace(ctx, team) : undefined;
      if (remembered) ctx = withPlace(ctx, remembered);
    }
    switch (cmd) {
      case 'connect': {
        const dryRun = Boolean(v['dry-run']);
        const onThisPc = Boolean(loadPlaces(ctx).local);
        // --place: only that place's entry is written, and the other one is left as it is.
        const only = v.place !== undefined ? activePlace(ctx) : undefined;
        // A sign-in is needed only when the servers are asked for, or are the one place there is: ScrutifAI on this PC asks for none.
        if (!dryRun && (only === 'cloud' || (!only && !onThisPc))) await ensureToken(ctx);
        let servers = placeServers(ctx);
        if (only) {
          servers = servers.filter((s) => s.place === only);
          if (!servers.length) throw new Error(only === 'local' ? NO_LOCAL : noSignIn('cloud'));
        }
        // The short form by default: one line a tool, then what to do next. --details and --dry-run say every step.
        const short = !dryRun && !v.details;
        const done = await runConnect(ctx, { servers, withToken: Boolean(v['with-token']), integrationsDir: INTEGRATIONS_DIR, tool: v.tool, dryRun, short });
        if (dryRun) return 0;
        // The place whose app the user watches: this PC when its entry was written, else the servers.
        const place = servers.some((s) => s.place === 'local') ? 'local' : 'cloud';
        const web = loadConfig(ctx, place).web;
        ctx.out('');
        if (short) {
          const added = done.filter((t) => t.ok && t.changed && !t.manual);
          if (done.length) {
            ctx.out('What now:');
            if (added.length) ctx.out(`  1. Open ${done.length === 1 ? added[0]!.name : 'one of these tools'}. If it was open already, close it and open it again.`);
            else ctx.out(`  1. Do what is left for you above. Then open ${done.length === 1 ? done[0]!.name : 'the tool'}.`);
            ctx.out(`  2. Type: ${FIRST_ASK}`);
            ctx.out(`  3. Watch the computers work: ${web}`);
            ctx.out('');
          }
          if (!done.length) ctx.out(`You can use ScrutifAI without them, in its app: ${web}`);
          else if (servers.length > 1) ctx.out('Your agent has two sets of computers: "scrutifai" is this PC and "scrutifai-cloud" is ScrutifAI\'s servers.');
          if (done.length) ctx.out('Every changed file and backup: run this again with --details');
        } else {
          ctx.out(`Done. Ask your agent to use ScrutifAI, or start a team: npx scrutifai team "what to do"`);
          if (servers.length > 1) ctx.out('Your agent has two sets of computers: "scrutifai" is this PC and "scrutifai-cloud" is ScrutifAI\'s servers.');
          else if (onThisPc && !only) ctx.out('Need more computers than this PC can run? Sign in to ScrutifAI\'s servers (npx scrutifai login), then run: npx scrutifai connect --place cloud');
        }
        // Then the app itself: ScrutifAI on this PC signed in, as `open` does, when it is the install of this PC and
        // it answers. Otherwise the place's own web address, in the browser.
        if (!v['no-open'] && !(place === 'local' && await openInstall(ctx, web))) ctx.openUrl(web);
        return 0;
      }
      case 'start':
      case 'up': { // the older name of `start`: the desktop icon and the desktop app start it by that name
        let code: number;
        try {
          const port = v.port === undefined ? undefined : Number(v.port);
          if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) throw new Error('--port is a number from 1 to 65535');
          const slots = v.slots === undefined ? undefined : Number(v.slots);
          if (slots !== undefined && (!Number.isInteger(slots) || slots < 1)) throw new Error('--slots is a whole number, 1 or more');
          const apps = v.apps === undefined ? undefined : choiceFromText(v.apps);
          if (Array.isArray(apps) && !apps.length) throw new Error('--apps is recommended, basic, or names of programs with commas between them');
          const graphics = v['graphics-card'] === undefined ? undefined : v['graphics-card'].trim().toLowerCase();
          if (graphics !== undefined && !isGraphicsMode(graphics)) throw new Error(`--graphics-card is one of: ${GRAPHICS_MODES.join(', ')}`);
          const hostApp = Boolean(v['host-app']);
          if (hostApp && o.stop) stopOnInput(o.input ?? process.stdin, o.stop);
          // Started by the desktop app, the output goes into the app's pipes. When the app is gone (it crashed), a
          // write to them fails: that must not end this command before it has stopped what it started. Only here:
          // every other command ends on such a failure as it always did.
          if (hostApp) {
            const output: Array<{ on(event: 'error', listener: (e: Error) => void): unknown }> = o.output ?? [process.stdout, process.stderr];
            for (const s of output) s.on('error', () => {});
          }
          code = await up(ctx, { port, slots, certs: v.certs, apps, graphics, signal: o.signal, browser: Boolean(v.browser), hostApp,
            // the icon starts this same command again: its own entry file. The desktop app has its own icon.
            shortcut: v['no-shortcut'] || hostApp ? undefined : { entry: o.entry ?? fileURLToPath(import.meta.url) } });
        } catch (e) {
          ctx.out(`Error: ${(e as Error).message}`);
          code = 1;
        }
        // Started from the icon, the window would close with the reason in it. It stays until Enter.
        if (code !== 0 && v['wait-on-error']) {
          ctx.out('');
          ctx.out('Press Enter to close this window.');
          await (o.waitForEnter ?? (() => enterPressed(o.signal)))();
        }
        return code;
      }
      case 'install-docker': {
        const hostApp = Boolean(v['host-app']);
        // the desktop app ends an install that still downloads by closing this command's input, as it ends `up`
        if (hostApp && o.stop) stopOnInput(o.input ?? process.stdin, o.stop);
        return await installDockerCommand(ctx, { hostApp, signal: o.signal });
      }
      case 'open':
        return await openApp(ctx, { browser: Boolean(v.browser), hostApp: Boolean(v['host-app']) });
      case 'apps':
        return await appsCommand(ctx, pos.slice(1), { signal: o.signal, yes: Boolean(v.yes) });
      case 'down':
        return await down(ctx, { force: Boolean(v.force) });
      case 'update':
        return await update(ctx, { force: Boolean(v.force), signal: o.signal });
      case 'login': {
        // Plain login is the servers' sign-in, whatever place is in use. --place local asks ScrutifAI on this PC.
        const place = v.place !== undefined ? activePlace(ctx) : 'cloud';
        await deviceLogin(ctx, { place });
        if (place === 'local') {
          ctx.out('The team, worker and stop commands now work with ScrutifAI on this PC.');
        } else if (loadPlaces(ctx).local) {
          ctx.out('Your agent reaches the computers on ScrutifAI\'s servers as "scrutifai-cloud". Add it to your AI tools: npx scrutifai connect --place cloud');
        }
        return 0;
      }
      case 'logout': {
        const place = v.place !== undefined ? activePlace(ctx) : 'cloud';
        if (place === 'local') {
          ctx.out(logout(ctx, 'local')
            ? 'Forgot this command\'s sign-in for ScrutifAI on this PC. The app in your browser stays signed in. To end the token itself, press Revoke on the app\'s Connect page.'
            : 'This command had no sign-in for ScrutifAI on this PC.');
          return 0;
        }
        ctx.out(logout(ctx) ? 'Signed out of ScrutifAI\'s servers on this computer. Your AI tools keep their own copy of the sign-in. Revoke the token on the Connect page of ScrutifAI\'s servers to end it everywhere.' : 'You were not signed in.');
        return 0;
      }
      case 'use': {
        const name = pos[1];
        if (!isPlaceName(name)) throw new Error('the place is local or cloud. For example: npx scrutifai use cloud');
        setActivePlace(ctx, name);
        ctx.out(name === 'local' ? 'Commands now work with ScrutifAI on this PC.' : 'Commands now work with ScrutifAI\'s servers.');
        if (name === 'cloud' && !loadConfig(ctx, 'cloud').token) ctx.out('You are not signed in there yet. Run: npx scrutifai login');
        return 0;
      }
      case 'team': {
        if (v.continue) { // team saving: a stopped team, started again with its files, chat and agents
          await ensureToken(ctx);
          return await continueTeam(ctx, v.continue, { signal: o.signal });
        }
        if (!v.attach && !pos.slice(1).join(' ').trim()) throw new Error('give the task: npx scrutifai team "what the team should do"');
        await ensureToken(ctx);
        const workers = v.workers === undefined ? undefined : Number(v.workers);
        if (workers !== undefined && (!Number.isInteger(workers) || workers < 0 || workers > 3)) throw new Error('--workers is 0 to 3');
        if (v['no-auto-start'] && !v.layout) throw new Error('--no-auto-start needs --layout: without a layout, auto start is off anyway');
        return await runTeam(ctx, { task: pos.slice(1).join(' '), name: v.name, workers, model: v.model, attach: v.attach,
          noAgents: Boolean(v['no-agents']), gpu: Boolean(v.gpu), layout: v.layout ? parseLayout(v.layout) : undefined,
          autoStart: !v['no-auto-start'], subagents: Boolean(v.subagents),
          signal: o.signal });
      }
      case 'worker': {
        if (!v.team || !v.label) throw new Error('give --team <id> and --label <W1>');
        await ensureToken(ctx);
        return await runWorker(ctx, { team: v.team, label: v.label, model: v.model });
      }
      case 'status':
        return await status(ctx);
      case 'helper': {
        // `scrutifai start` runs the helper itself. This is the helper alone, for an install started another way.
        // The address comes only from --api, never from the saved settings or SCRUTIFAI_API: those can name
        // ScrutifAI's servers, and the local token must never be sent there.
        if (!v.api || !isLoopback(v.api)) throw new Error('give this PC\'s ScrutifAI address: npx scrutifai helper --api http://127.0.0.1:8000');
        const token = ctx.env.SCRUTIFAI_LOCAL_TOKEN;
        if (!token) throw new Error('set SCRUTIFAI_LOCAL_TOKEN to this install\'s local token');
        ctx.out('Keep this window open while you use ScrutifAI. Press Ctrl+C to stop.');
        await runHelper(ctx, { api: v.api.replace(/\/+$/, ''), token, signal: o.signal });
        return 0;
      }
      case 'stop': {
        const id = pos[1];
        if (!id) throw new Error('give the team id: npx scrutifai stop <team id>');
        await stopTeam(ctx, id);
        return 0;
      }
      default:
        ctx.out(`unknown command "${cmd}"`);
        ctx.out(HELP);
        return 2;
    }
  } catch (e) {
    ctx.out(`Error: ${(e as Error).message}`);
    return 1;
  }
}

async function status(ctx: Ctx): Promise<number> {
  const places = loadPlaces(ctx);
  ctx.out(`ScrutifAI CLI ${version()}`);
  const signedIn: { name: PlaceName; cfg: Config }[] = [];
  for (const name of PLACE_NAMES) {
    // Each place is named once, with "(in use)" on the one the commands work with. No part of a token is shown:
    // only whether one is saved.
    const label = `${name === 'local' ? 'This PC' : "ScrutifAI's servers"}${places.active === name ? ' (in use)' : ''}:`;
    let installed = false;
    if (name === 'local') {
      // Set up here with `up`: its parts and computers (local.ts). Otherwise only the address that was saved.
      installed = await localStatus(ctx, label);
      if (!places.local) {
        if (!installed) ctx.out(`${label} not set up. To run ScrutifAI on this PC: npx scrutifai start`);
        continue;
      }
    }
    const cfg = loadConfig(ctx, name);
    const where = cfg.web === cfg.api ? cfg.api : `${cfg.api}   Web: ${cfg.web}`;
    if (cfg.token) signedIn.push({ name, cfg });
    if (name === 'local') {
      if (!installed) ctx.out(`${label} ${where}`);
      ctx.out(cfg.token ? '  A token for the team commands is saved.' : '  No token for the team commands is saved yet. To get one: npx scrutifai login --place local');
      continue;
    }
    // Someone who runs ScrutifAI on this PC needs no sign-in to the servers: say it is an extra, not something missing.
    if (!cfg.token && places.local && places.active !== 'cloud') {
      ctx.out(`${label} not connected. Optional, for more computers: run npx scrutifai login`);
      continue;
    }
    ctx.out(`${label} ${where}   ${cfg.token ? 'Signed in' : 'Not signed in: run npx scrutifai login'}`);
  }
  const found = detectHarnesses(ctx);
  ctx.out(found.length
    ? `Agent tools here: ${found.map((f) => `${f.harness.name} (${f.harness.models(ctx).map((m) => m.id).join(', ')})`).join('; ')}`
    : 'Agent tools here: none yet (connect an agent on the app\'s Connect page, or start a team: ScrutifAI installs its own copy of a tool you have)');
  for (const { name, cfg } of signedIn) {
    const on = placeLabel(name);
    try {
      const teams: { id: string; name: string; watch_url: string; members: number; live: boolean }[] = await apiClient(cfg.api, cfg.token, signInAdvice(name)).get('/teams');
      const live = teams.filter((t) => t.live);
      if (!live.length) { ctx.out(`No live teams on ${on}.`); continue; }
      ctx.out(`Live teams on ${on}:`);
      for (const t of live) ctx.out(`  ${t.name}  ${t.watch_url}  (${t.members} computer${t.members === 1 ? '' : 's'}, id ${t.id})`);
    } catch (e) {
      ctx.out(`Could not list your teams on ${on}: ${(e as Error).message}`);
    }
  }
  return 0;
}

function isEntry(): boolean {
  try { return realpathSync(process.argv[1] ?? '') === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; }
}

if (isEntry()) {
  const ac = new AbortController();
  let presses = 0;
  process.on('SIGINT', () => {
    // First Ctrl+C: the command stops what it started and exits. A second one exits at once, except while ScrutifAI
    // on this PC is starting or stopping: cutting that short would leave services running (local.ts).
    const act = interruptAction(localPhase(), presses);
    presses += 1;
    if (act.say) process.stdout.write(act.say + '\n');
    if (act.exit) process.exit(130);
    ac.abort();
  });
  // `stop` is the first Ctrl+C without the key: a start or a stop under way is never cut short by it (local.ts).
  main(process.argv.slice(2), defaultCtx(), { signal: ac.signal, stop: () => ac.abort() }).then((code) => process.exit(code));
}
