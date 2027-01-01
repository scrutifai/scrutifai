// Where the team page gets its data and sends its actions: the API (realSource), or in dev a fixture (mock.tsx, ?mock=1).
// Files are never fetched into the page: `link` asks for a signed link and the browser downloads it (saveLink), once
// checkLink has seen the link answer with a file and not an error.
import type { ComponentType } from 'react'
import { api, saveLink } from '../../api'
import { batches } from '../../batches'
import { openFolder, type FolderEnd, type FolderOpts } from '../../openFolder'
import type { LinkRequest, MemberOutputs, TeamFeed, TeamFiles, TeamMember, TeamResults } from '../../team'
import { addBody } from '../../teamAdd'
import type { SetupBody } from '../../teamSetup'
import { ADD_BATCH, checkLink } from '../../teamFiles'

export interface ScreenProps {
  runId: string
  active: boolean
  interactive: boolean
  path?: 'live' | 'login/live' // login/live: the owner's private login window
}

export interface TeamSource {
  feed(): Promise<TeamFeed>
  files(): Promise<TeamFiles> // the live shared folder and the files sent between agents
  results(): Promise<TeamResults>
  outputs(label: string): Promise<MemberOutputs> // one computer's saved files, asked for when the owner opens it
  link(req: LinkRequest): Promise<string> // a signed link to a file or a zip
  // Open folder, on the person's own PC (openFolder.ts): the files of a zip's scope are put in a normal folder of
  // the PC and that folder is opened. A source without it (the dev fixture) only has the zip.
  folder?(scope: string, opts: FolderOpts): Promise<FolderEnd>
  // channel: a sub-Lead's '#L1'. voice: said in voice mode, so the reply is read aloud and should be short.
  send(target: TeamMember | null, text: string, channel?: string, voice?: boolean): Promise<void>
  accept(proposalId: string, gpu?: Record<string, boolean>): Promise<void> // gpu: the owner's GPU switches by label
  stop(): Promise<void>
  stillHere(): Promise<void> // the answer to "Are you still there?" (POST /teams/{id}/still-here)
  setAway(away: boolean): Promise<void> // Stepping away and I'm back (PUT /teams/{id}/away)
  setSubagents(on: boolean): Promise<void> // the Set-up panel's Subagents switch (PUT /teams/{id}/subagents)
  addComputers(count: number, note: string): Promise<void> // Add computers (POST /teams/{id}/computers)
  // The Set-up panel (PUT /teams/{id}/setup): the shape, GPU, models and auto start. started: labels it started now.
  saveSetup(body: SetupBody): Promise<{ started: string[] }>
  // Paths already in the owner's Files, put into a live member's computer (POST /runs/{id}/files, 20 at a time).
  addFiles(target: TeamMember, paths: string[]): Promise<void>
  saveNow(): Promise<SaveNowResult> // Save files now (POST /teams/{id}/save-now)
  // A member's job title, by its label; null takes it away (PATCH /teams/{id}/members/{label}).
  setJob(label: string, job: string | null): Promise<void>
  pausePassword(m: TeamMember): Promise<void> // stops the agent and the recording (POST /runs/{id}/password-pause)
  passwordEntered(m: TeamMember): Promise<void> // gives the computer back (POST /runs/{id}/hand-back)
  // The private login window (POST /runs/{id}/login, login/done, login/cancel). url: only with open.
  login(m: TeamMember, press: 'open' | 'done' | 'cancel', url?: string): Promise<void>
  Screen?: ComponentType<ScreenProps> // replaces the live view (the dev fixture has no computers)
}

export interface SaveNowResult {
  saving: string[] // the computers copying their files
  failed: Record<string, string> // label -> why its host did not take it
}

export function realSource(id: string): TeamSource {
  return {
    feed: () => api<TeamFeed>('GET', `/teams/${id}`),
    files: () => api<TeamFiles>('GET', `/teams/${id}/files`),
    results: () => api<TeamResults>('GET', `/teams/${id}/results`),
    outputs: (label) => api<MemberOutputs>('GET', `/teams/${id}/outputs?${new URLSearchParams({ label }).toString()}`),
    link: async (req) => (await api<{ url: string }>('POST', `/teams/${id}/links`, req)).url,
    folder: (scope, opts) => openFolder(api, id, scope, opts),
    async send(target, text, channel, voice) {
      const said = voice ? { text, voice: true } : { text }
      if (target) await api('POST', `/runs/${target.run_id}/messages`, said)
      else await api('POST', `/teams/${id}/messages`, channel ? { ...said, channel } : said)
    },
    async accept(pid, gpu) {
      await api('POST', `/teams/${id}/proposals/${pid}/accept`, gpu ? { gpu } : undefined)
    },
    async stop() {
      await api('POST', `/teams/${id}/stop`)
    },
    async stillHere() {
      await api('POST', `/teams/${id}/still-here`)
    },
    async setAway(away) {
      await api('PUT', `/teams/${id}/away`, { away })
    },
    async setSubagents(on) {
      await api('PUT', `/teams/${id}/subagents`, { on })
    },
    async addComputers(count, note) {
      await api('POST', `/teams/${id}/computers`, addBody(count, note))
    },
    saveSetup: (body) => api<{ started: string[] }>('PUT', `/teams/${id}/setup`, body),
    async addFiles(target, paths) {
      for (const group of batches(paths, ADD_BATCH)) await api('POST', `/runs/${target.run_id}/files`, { paths: group })
    },
    saveNow: () => api<SaveNowResult>('POST', `/teams/${id}/save-now`),
    async setJob(label, job) {
      await api('PATCH', `/teams/${id}/members/${encodeURIComponent(label)}`, { job })
    },
    async pausePassword(m) {
      await api('POST', `/runs/${m.run_id}/password-pause`)
    },
    async passwordEntered(m) {
      await api('POST', `/runs/${m.run_id}/hand-back`, {})
    },
    async login(m, press, url) {
      if (press === 'open') await api('POST', `/runs/${m.run_id}/login`, { url })
      else await api('POST', `/runs/${m.run_id}/login/${press}`)
    },
  }
}

// The browser downloads the file or zip itself, streaming it to disk. An error the link answers is thrown, with the
// server's message, instead of being saved as a file.
export async function download(source: TeamSource, req: LinkRequest): Promise<void> {
  await saveChecked(await source.link(req))
}

export async function saveChecked(url: string): Promise<void> {
  await checkLink(url)
  saveLink(url)
}
