import { coreAuthHeaders, coreAuthQuery } from './localSession.ts'

const KEY = 'dev_user'

export const DEV_AUTH = import.meta.env?.VITE_DEV_AUTH === '1'

let tokenGetter: (() => Promise<string | null>) | null = null
export function setTokenGetter(f: (() => Promise<string | null>) | null): void {
  tokenGetter = f
}
async function token(): Promise<string> {
  return (tokenGetter ? await tokenGetter() : null) ?? ''
}

// Who the requests are from: a signed-in account, or nobody yet.
export type Identity = 'account' | 'none'
let signedIn = false
// Set by the app while it renders, before any page sends a request.
export function setSignedIn(v: boolean): void {
  signedIn = v
}
export function identity(): Identity {
  return signedIn ? 'account' : 'none'
}

export function getUser(): string {
  try {
    return localStorage.getItem(KEY) ?? ''
  } catch {
    return ''
  }
}

export function setUser(email: string): void {
  try {
    if (email) localStorage.setItem(KEY, email)
    else localStorage.removeItem(KEY)
  } catch {
    /* storage unavailable */
  }
}

export type Weight = 'light' | 'medium' | 'heavy'

export interface CatalogModel {
  key: string
  label: string
  variants: string[]
  default_variant: string | null
  weight: Weight // light, medium or heavy: the group the run form shows it in
  fast: boolean // served on fast inference chips: tagged Faster and Expensive
  tokens_per_second: number | null // output tokens a second, from OpenRouter's provider list, null when not known
  free?: boolean // counts no usage while the user has a free job left (GET /me/free-jobs)
}
export interface CatalogHarness {
  key: string
  label: string
  description: string
  features: string[]
}
export interface CatalogSetup {
  key: string
  label: string
  description: string
  requires_orchestrator: boolean
}
export interface CatalogBriefing {
  key: string
  label: string
  description: string
}
export interface CatalogApp {
  key: string
  label: string
  category: string // a Software page category key (software.ts)
}
export interface Catalog {
  models: CatalogModel[]
  hardware: string[]
  hardware_unavailable?: string[] // no online host can run these now (GPU while the owner's PC is off)
  harnesses: CatalogHarness[]
  agent_setups: CatalogSetup[]
  briefings: CatalogBriefing[]
  apps: CatalogApp[]
  defaults: Record<string, unknown>
  templates_visible: boolean
  template_royalty_hold_days: number
  billing_enabled: boolean // paid plans are on sale: false shows them as coming soon
}

// Templates are hidden from users unless the catalog says otherwise. Until it loads they stay hidden.
export function templatesVisible(c: Catalog | null): boolean {
  return c?.templates_visible === true
}

// A picture on a job's My jobs row. url is a signed link (an hour), null when the file has no picture.
export interface JobThumb {
  path: string
  kind: 'image' | 'sheet' | 'video' | 'file'
  url: string | null
}

// Optional answers under a run's rating. Missing = skipped.
export interface RunSurvey {
  cost?: 'cheaper' | 'expected' | 'pricier'
  speed?: 'faster' | 'expected' | 'slower'
  finished?: 'yes' | 'partly' | 'no'
  result?: number // 1 to 5 stars
  again?: 'yes' | 'maybe' | 'no'
}

export interface Run {
  id: string
  status: string
  task_text: string
  title?: string | null // Simple mode: the job's name from the chat card
  estimated_minutes?: number | null // Simple mode: the chat's estimate of the working time
  ended_at?: string | null
  config: Record<string, unknown>
  agent_busy: boolean
  end_reason: string | null
  queue_position?: number // only while the run is waiting for a free computer
  preparing?: boolean // queued while its template kit is being adapted to the customer's files
  created_at: string
  rating?: string | null
  rating_comment?: string | null
  rating_survey?: RunSurvey | null
  template_id?: string | null
  source_template_id?: string | null // only in the runs list: this run is the original of that template
  name?: string | null // only in the runs list, for a template's original or branch: its plain name
  challenge_id?: string | null
  started_at?: string | null
  duration_s: number | null
  input_files?: string[] // the user's file paths, and sessions/<run id>/<path> for an earlier run's output
  credit_hold_until?: string | null // while the run is held because the week's usage ran out
  continues_run_id?: string | null // the earlier run this one continues
  continue_text?: string
  snapshot?: { status: 'pending' | 'ready' | 'failed' | 'deleted' } | null // the saved state a run can continue from
  can_continue?: boolean // only in the runs list
  outputs_count?: number // only in the runs list
  thumbs?: JobThumb[] // only in the runs list: up to four output pictures, the ones with a picture first
}
// Previews made at run end (host_agent/preview): files under "<output path>/", e.g. thumb.png, preview.pdf,
// preview.mp4, model.glb, sheets/NN <name>.csv. `urls` only on the template's own list.
export interface Preview {
  type: 'image' | 'pdf' | 'sheets' | 'model' | 'video'
  files: string[]
  urls?: Record<string, string>
}
export interface OutputFile {
  path: string
  size_bytes: number
  viewable: boolean // the page may preview it
  url?: string // only on the template's own list (/templates/{id}/outputs)
  preview?: Preview | null
}
export interface RunFile {
  kind: string
  path: string
  size_bytes: number
  viewable?: boolean // the browser can show it in place (?view=1): PDF, images, video, audio, text
  preview?: Preview | null // outputs only
}
export interface RunEvent {
  id: number
  run_id: string
  ts: string
  kind: string
  payload: Record<string, unknown>
}


export class ApiError extends Error {
  status: number
  body: any
  constructor(status: number, body: any) {
    super(
      (body && (body.message || (typeof body.detail === 'string' ? body.detail : ''))) || `HTTP ${status}`,
    )
    this.status = status
    this.body = body
  }
}

export async function authHeaders(): Promise<Record<string, string>> {
  // An add-on's sign-in gives a token getter. The core's sends nothing (the session cookie of an install goes by
  // itself), or with VITE_DEV_AUTH=1 the prototype's email as X-Dev-User (localSession.ts).
  if (!signedIn) return {}
  return tokenGetter ? { Authorization: `Bearer ${await token()}` } : coreAuthHeaders(DEV_AUTH, getUser())
}

export async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = await authHeaders()
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  const res = await fetch(path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  let data: any = null
  try {
    data = await res.json()
  } catch {
    /* empty body */
  }
  if (!res.ok) {
    // FastAPI wraps dict details as {detail: {...}}
    throw new ApiError(res.status, data && typeof data.detail === 'object' && data.detail ? data.detail : data)
  }
  return data as T
}

// Query string that authenticates websockets (no header possible).
export async function authQuery(): Promise<string> {
  if (!signedIn) return ''
  return tokenGetter ? `?token=${encodeURIComponent(await token())}` : coreAuthQuery(DEV_AUTH, getUser())
}

export async function wsUrl(path: string): Promise<string> {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:'
  return `${proto}//${location.host}${path}${await authQuery()}`
}

function encPath(path: string): string {
  return path.split('/').map(encodeURIComponent).join('/')
}

// Signed, relative link valid for one hour; works in <a>, <video> and downloads without a header.
export async function fileUrl(runId: string, f: RunFile): Promise<string> {
  return (await api<{ url: string }>('POST', `/runs/${runId}/files/links`, { kind: f.kind, path: f.path })).url
}

// The link to the 15 second clip of a run's video. The first request makes the clip, which takes a few seconds.
export async function clipUrl(runId: string): Promise<string> {
  return (await api<{ url: string }>('POST', `/runs/${runId}/clip/link`)).url
}

export async function userFileUrl(path: string): Promise<string> {
  return (await api<{ url: string }>('POST', '/files/links', { path })).url
}

export function saveLink(url: string): void {
  const a = document.createElement('a')
  a.href = url
  a.download = ''
  document.body.appendChild(a)
  a.click()
  a.remove()
}

export async function upload(path: string, file: File, base = '/files'): Promise<void> {
  const headers: Record<string, string> = await authHeaders()
  const res = await fetch(`${base}/${encPath(path)}`, { method: 'PUT', headers, body: file })
  if (!res.ok) {
    let data: any = null
    try {
      data = await res.json()
    } catch {
      /* empty */
    }
    throw new ApiError(res.status, data && typeof data.detail === 'object' && data.detail ? data.detail : data)
  }
}

// Takes a file out of the user's Files again (one added before a start, then removed: startFiles.ts).
export async function removeFile(path: string): Promise<void> {
  await api('DELETE', `/files/${encPath(path)}`)
}

export interface UserFileInfo {
  path: string
  size_bytes: number
  updated_at: string | null
}
export interface FilesInfo {
  files: UserFileInfo[]
  used: number
  quota: number
}
export interface Me {
  username: string
  is_admin: boolean
  is_guest?: boolean // using the app without an account
  joined: string | null
  terms_version: string
  terms_accepted: boolean
  terms_accepted_at: string | null
  welcome_seen: boolean
  new_account?: boolean // just made: the app sends where the person came from (firstTouch.ts)
  gbp_to_usd?: string // USD per £1: earnings, prizes and payouts are USD and shown in pounds (money.ts)
  job_emails?: boolean // true when the app emails users about their jobs
}
