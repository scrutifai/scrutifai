// Stands in for claude/codex/gemini when SCRUTIFAI_FAKE_HARNESS is set (tests, dry runs): writes what it was started
// with as one JSON line (the log), then exits, or stays up for SCRUTIFAI_FAKE_AGENT_MS.
// SCRUTIFAI_FAKE_AGENT_DROP simulates an internet drop on a fresh start (not a resumed one, unless
// SCRUTIFAI_FAKE_AGENT_DROP_ALWAYS=1): `api_error` writes Claude Code's init line and its api_error result and exits 1,
// `nolog` exits 1 with no result line, `auth` writes an authentication error result and exits 1, `ended` finishes its turn
// with no error and exits 0, as an agent does that stops waiting for messages.
import { readFileSync } from 'node:fs';

let prompt = '';
try { prompt = readFileSync(0, 'utf8'); } catch { /* no stdin */ }
const [, , realFile, ...realArgs] = process.argv;
const out = (v: unknown) => process.stdout.write(JSON.stringify(v) + '\n');
out({
  fake: true, file: realFile, args: realArgs, cwd: process.cwd(), prompt,
  env: { SCRUTIFAI_AUTH: Boolean(process.env.SCRUTIFAI_AUTH), GEMINI_CLI_TRUST_WORKSPACE: process.env.GEMINI_CLI_TRUST_WORKSPACE ?? null,
    OPENCODE_CONFIG: process.env.OPENCODE_CONFIG ?? null, SCRUTIFAI_LLM_KEY: Boolean(process.env.SCRUTIFAI_LLM_KEY),
    OPENCODE_DISABLE_PROJECT_CONFIG: process.env.OPENCODE_DISABLE_PROJECT_CONFIG ?? null,
    SCRUTIFAI_LOCAL_TOKEN: Boolean(process.env.SCRUTIFAI_LOCAL_TOKEN) },
});
const resumed = realArgs.includes('--resume') || realArgs.includes('resume');
const drop = process.env.SCRUTIFAI_FAKE_AGENT_DROP;
if (drop && (!resumed || process.env.SCRUTIFAI_FAKE_AGENT_DROP_ALWAYS === '1')) {
  if (drop === 'ended') {
    out({ type: 'system', subtype: 'init', session_id: 'fake-session-1' });
    out({ type: 'result', subtype: 'success', is_error: false, result: 'Waiting for messages.', session_id: 'fake-session-1' });
    process.exit(0);
  }
  if (drop === 'api_error' || drop === 'auth') {
    out({ type: 'system', subtype: 'init', session_id: 'fake-session-1' });
    out(drop === 'api_error'
      ? { type: 'result', subtype: 'success', is_error: true, terminal_reason: 'api_error', api_error: 'tls_untrusted_ca',
          // Claude Code's whole message (2.1, 2026-12-25): "trusted authority" must not read as a sign-in failure
          result: 'API Error: Unable to connect to API: SSL certificate verification failed (UNABLE_TO_VERIFY_LEAF_SIGNATURE). ' +
            'The certificates the server sent don\'t lead to a trusted authority. If the server leaves out an intermediate ' +
            'certificate, which browsers fetch by themselves, whoever runs it must have it send its full chain. If it is a ' +
            'TLS-inspecting corporate proxy or a gateway signed by a private CA, set NODE_EXTRA_CA_CERTS to that CA bundle, or ' +
            'add it to the system certificate store · see https://code.claude.com/docs/en/network-config',
          session_id: 'fake-session-1' }
      : { type: 'result', subtype: 'success', is_error: true, terminal_reason: 'api_error', api_error: 'authentication_failed',
          result: 'Invalid API key. Please run /login', session_id: 'fake-session-1' });
  }
  process.exit(1);
}
const ms = Number(process.env.SCRUTIFAI_FAKE_AGENT_MS ?? 0);
const code = Number(process.env.SCRUTIFAI_FAKE_AGENT_EXIT ?? 0);
if (ms > 0) setTimeout(() => process.exit(code), ms);
else process.exit(code);
