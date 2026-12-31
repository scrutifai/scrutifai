// The open edition's "More computers" page (pages/MoreComputers.tsx): what its button does and what the page says.
// The button asks ScrutifAI on this PC to sign in to ScrutifAI's servers. That is the host helper request
// `cloud_login` (POST /local/requests, then GET /local/requests/{id} until it is done or has failed): the window
// that started ScrutifAI opens the sign-in page in the browser and saves the sign-in on this PC.
// Nothing here talks to the servers itself, and nothing is sent before the button is pressed. The one thing the page
// does on its own is to go on reading a request this tab sent earlier (the user left the page and came back).

/** The request kind the host helper knows (cli/src/helper_cloud.ts). */
export const CLOUD_KIND = 'cloud_login'
/** The name an agent uses for the computers on the servers (cli/src/connect/targets.ts CLOUD_SERVER). */
export const CLOUD_ENTRY = 'scrutifai-cloud'
/** The web address of ScrutifAI's servers (cli/src/config.ts DEFAULT_WEB): where their sign-in page is. */
export const SERVERS_WEB = 'https://app.scrutifai.com'
/** Where the plans for the computers on the servers are shown and bought. Nothing is paid for in this app. */
export const PLANS_URL = `${SERVERS_WEB}/plan`
/** Enterprise is asked for by email: the page's Talk to us link opens a new message to us. */
export const ENTERPRISE_MAIL = 'mailto:support@scrutifai.com?subject=ScrutifAI%20Enterprise'
/** Startup is not on sale yet (Coming soon): it is asked for by email too. */
export const STARTUP_MAIL = 'mailto:support@scrutifai.com?subject=ScrutifAI%20Startup'
/** The words the command line puts before the sign-in link in its line (cli/src/helper_cloud.ts LINK_LEAD). */
export const LINK_LEAD = 'If no page opened, open this link:'

/** The line of a running sign-in, split into its words and its link. The link is what the servers answered, so it is
 *  kept only when it is one https address on the servers' own web address (same host and port, no user name).
 *  Anything else is dropped, not shown as text: the user then goes by the code and the page that opened. */
export function signInParts(message: string, serversWeb: string = SERVERS_WEB): { text: string; link: string | null } {
  const at = message.lastIndexOf(LINK_LEAD)
  if (at < 0) return { text: message, link: null }
  const given = message.slice(at + LINK_LEAD.length).trim()
  let link: string | null = null
  if (given && !/\s/.test(given)) {
    try {
      const url = new URL(given)
      const own = new URL(serversWeb)
      if (url.protocol === 'https:' && own.protocol === 'https:' && url.host === own.host && !url.username && !url.password) link = url.href
    } catch {
      /* not an address */
    }
  }
  return { text: message.slice(0, at).trim(), link }
}

/** The sign-in link to show for a state: only while the sign-in runs on this PC. */
export function cloudLink(s: CloudState): string | null {
  return s.step === 'waiting' && s.picked ? signInParts(s.message).link : null
}

export type CloudState =
  | { step: 'idle' }
  | { step: 'sending' }
  // picked: the window on this PC has started on it. slow: nobody has picked it up for a while.
  | { step: 'waiting'; picked: boolean; slow: boolean; message: string }
  | { step: 'connected'; message: string }
  | { step: 'failed'; reason: 'helper' | 'signed-out' | 'unavailable' | 'unreachable' | 'not-picked-up' | 'too-long' | 'lost'; message: string }

interface HelperRequest {
  id: string
  status: 'queued' | 'running' | 'done' | 'failed'
  message?: string | null
}

export interface CloudDeps {
  api: <T>(method: string, path: string, body?: unknown) => Promise<T>
  sleep: (ms: number) => Promise<void>
  onState: (s: CloudState) => void
  now?: () => number
  /** True once the page is gone: the reads stop. */
  stopped?: () => boolean
  /** A request this tab sent earlier and has not seen the end of: go on reading it, send nothing new. */
  resumeId?: string
  /** Told the request's id once it exists, and null when the request has ended. */
  onId?: (id: string | null) => void
}

const POLL_MS = 2000
const SLOW_AFTER_MS = 20_000 // not picked up yet: say to keep the window open
// The server fails a request nobody picked up after this long (api/routes/local.py QUEUE_TTL: the one number, and
// cloudConnect.test.ts reads it from that file). The page stops a little earlier, so the user reads the page's own
// sentence in their language and not the server's.
export const SERVER_WAIT_MS = 120_000
export const NOT_PICKED_UP_MS = SERVER_WAIT_MS - 15_000 // not picked up at all: stop
const LONGEST_MS = 20 * 60_000 // the sign-in code lasts 15 minutes
const MISSED_READS = 5

function failure(e: unknown): CloudState {
  const status = (e as { status?: number } | null)?.status
  if (status === 401 || status === 403) return { step: 'failed', reason: 'signed-out', message: '' }
  if (status === 404 || status === 405) return { step: 'failed', reason: 'unavailable', message: '' }
  return { step: 'failed', reason: 'unreachable', message: '' }
}

/** Press of the button: send the request and follow it to its end. Every change goes to onState. Returns the last state. */
export async function connectToCloud(d: CloudDeps): Promise<CloudState> {
  const now = d.now ?? Date.now
  let last: CloudState = { step: 'sending' }
  const set = (s: CloudState): CloudState => {
    last = s
    d.onState(s)
    return s
  }
  let id: string
  if (d.resumeId) {
    id = d.resumeId
    set({ step: 'waiting', picked: false, slow: false, message: '' })
  } else {
    set(last)
    try {
      id = (await d.api<{ id: string }>('POST', '/local/requests', { kind: CLOUD_KIND, payload: {} })).id
    } catch (e) {
      return set(failure(e))
    }
    d.onId?.(id)
  }
  // The request has ended, one way or the other: nothing is left to come back to.
  const end = (s: CloudState): CloudState => {
    d.onId?.(null)
    return set(s)
  }
  const started = now()
  let missed = 0
  for (;;) {
    if (d.stopped?.()) return last
    let r: HelperRequest | null = null
    try {
      r = await d.api<HelperRequest>('GET', `/local/requests/${encodeURIComponent(id)}`)
      missed = 0
    } catch (e) {
      const f = failure(e)
      // A request that is not there any more (ScrutifAI on this PC was started again) is not a missing feature.
      if (f.step === 'failed' && f.reason === 'unavailable') return end({ step: 'failed', reason: 'lost', message: '' })
      if (f.step === 'failed' && f.reason !== 'unreachable') return end(f)
      if (++missed >= MISSED_READS) return end(f)
    }
    if (r) {
      const message = r.message ?? ''
      if (r.status === 'done') return end({ step: 'connected', message })
      if (r.status === 'failed') return end({ step: 'failed', reason: 'helper', message })
      const waited = now() - started
      const picked = r.status === 'running'
      if (!picked && waited >= NOT_PICKED_UP_MS) return end({ step: 'failed', reason: 'not-picked-up', message: '' })
      if (waited >= LONGEST_MS) return end({ step: 'failed', reason: 'too-long', message: '' })
      set({ step: 'waiting', picked, slow: !picked && waited >= SLOW_AFTER_MS, message })
    }
    await d.sleep(POLL_MS)
  }
}

// The line under "How to use them". {entry} is CLOUD_ENTRY.
export const HOW_TO_AGENT = 'Ask your agent to use {entry}. It has the same tools as scrutifai, on our servers.'

const TEXT = {
  connecting: 'Connecting',
  sending: 'Asking ScrutifAI on this PC to start the sign-in.',
  queued: 'Waiting for ScrutifAI on this PC to start the sign-in.',
  slow: 'This is taking longer than usual. Keep the window that started ScrutifAI open: it does the sign-in.',
  running: 'Finish the sign-in on the page that opened in your browser.',
  connected: 'Connected',
  connectedDetail: "This PC is connected to ScrutifAI's servers.",
  failed: 'Not connected',
  helper: 'The sign-in did not work. Try again.',
  'signed-out': 'You are not signed in to ScrutifAI on this PC. Open it from the window that started it, then try again.',
  unavailable: 'This ScrutifAI cannot connect to our servers yet. Update ScrutifAI on this PC, then try again.',
  unreachable: 'ScrutifAI on this PC did not answer. Check that it is still running, then try again.',
  'not-picked-up': 'Nothing started the sign-in. Keep the window that started ScrutifAI open, then try again.',
  'too-long': 'The sign-in took too long. Try again.',
  lost: 'ScrutifAI on this PC lost track of the sign-in. Try again.',
} as const

/** Every text of this file that the page shows: the list to translate. */
export const CLOUD_STRINGS: readonly string[] = [...Object.values(TEXT), HOW_TO_AGENT, LINK_LEAD]

/** What the page says for a state, in English (the page passes both through t()). A message from this PC's window
 *  (the code to check, what was added, why it failed) is shown as it came. */
export function cloudText(s: CloudState): { title: string; detail: string } {
  switch (s.step) {
    case 'idle':
      return { title: '', detail: '' }
    case 'sending':
      return { title: TEXT.connecting, detail: TEXT.sending }
    case 'waiting':
      return { title: TEXT.connecting, detail: s.picked ? signInParts(s.message).text || TEXT.running : s.slow ? TEXT.slow : TEXT.queued }
    case 'connected':
      return { title: TEXT.connected, detail: s.message || TEXT.connectedDetail }
    case 'failed':
      return { title: TEXT.failed, detail: s.reason === 'helper' ? s.message || TEXT.helper : TEXT[s.reason] }
  }
}

// "Connected" is remembered in this browser only, so the page still says it after a reload.
const KEY = 'scrutifai_cloud_connected'
type Store = { getItem: (k: string) => string | null; setItem: (k: string, v: string) => void }

export function wasConnected(storage?: Store): boolean {
  try {
    return (storage ?? localStorage).getItem(KEY) === '1'
  } catch {
    return false
  }
}

export function rememberConnected(storage?: Store): void {
  try {
    ;(storage ?? localStorage).setItem(KEY, '1')
  } catch {
    /* storage unavailable */
  }
}

// The request this tab is waiting for, kept for this tab only (sessionStorage): leaving the page and coming back goes
// on with the same sign-in, and does not open a second one.
const REQUEST_KEY = 'scrutifai_cloud_request'
type TabStore = Store & { removeItem: (k: string) => void }

export function pendingRequest(storage?: TabStore): string | null {
  try {
    return (storage ?? sessionStorage).getItem(REQUEST_KEY) || null
  } catch {
    return null
  }
}

export function rememberRequest(id: string | null, storage?: TabStore): void {
  try {
    if (id) (storage ?? sessionStorage).setItem(REQUEST_KEY, id)
    else (storage ?? sessionStorage).removeItem(REQUEST_KEY)
  } catch {
    /* storage unavailable */
  }
}
