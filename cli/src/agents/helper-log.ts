// Which subagents a Claude Code team member runs right now, read from its stream-json log (the launcher feeds it the
// log's new text). Claude Code writes a `system` line when a subagent starts (`task_started`, with its `task_id`
// and the short `description` its agent gave it) and when it ends (`task_notification`, or `task_updated` with an end
// status). The Agent tool's own result is not the end: a subagent may run in the background, and then the result
// comes at once. Shapes proven 2026-12-30 with Claude Code 2.1.319 (docs/superpowers/specs/2026-12-30-subagents-design.md).

import { StringDecoder } from 'node:string_decoder';

export interface Helper { n: number; text: string }

/** What ScrutifAI takes in one report (api/routes/teams.py HelperIn): numbers 1 to 8. It refuses the whole report
 *  otherwise, and with it the squares of all the others. It shows 120 characters of a text. */
const REPORT_MOST = 8;
const REPORT_TEXT = 200;

/** A list as it goes into a report: the numbers ScrutifAI takes, each text cut short. An agent with the owner's own
 *  switch (SCRUTIFAI_CLAUDE_MULTIAGENT) has no limit and can run more than 8: the rest are not shown. */
export function forReport(list: Helper[]): Helper[] {
  return list.filter((h) => h.n <= REPORT_MOST).map((h) => ({ n: h.n, text: h.text.slice(0, REPORT_TEXT) }));
}

/** A task id that is safe as a file name: the limit hook (../helper-hook.ts) names a subagent's place file by it. */
const ID = /^[A-Za-z0-9_-]{1,80}$/;

export class HelperLog {
  private half = '';
  private decoder = new StringDecoder('utf8'); // a letter of several bytes can be split over two reads
  /** task id -> its number and text. A number is the lowest one free when the subagent starts, and it keeps it. */
  private running = new Map<string, Helper>();
  /** The task ids of the subagents that ended and were not asked for yet (ended()). */
  private gone: string[] = [];

  /** More of the log. True when the list changed. A line without its end waits for the next call. */
  push(chunk: string): boolean {
    const lines = (this.half + chunk).split('\n');
    this.half = lines.pop() ?? '';
    let changed = false;
    for (const line of lines) if (this.line(line)) changed = true;
    return changed;
  }

  /** More of the log as the bytes read from its file. True when the list changed. */
  pushBytes(bytes: Buffer): boolean {
    return this.push(this.decoder.write(bytes));
  }

  /** The running subagents, by number. */
  list(): Helper[] {
    return [...this.running.values()].sort((a, b) => a.n - b.n).map((h) => ({ n: h.n, text: h.text }));
  }

  /** The task ids of the subagents that ended since this was last asked: completed, failed or stopped. Claude Code
   *  runs no stop hook for a subagent that was stopped (live 2026-12-31, Claude Code 2.1.355), so the launcher frees
   *  its place with this. */
  ended(): string[] {
    const ids = this.gone;
    this.gone = [];
    return ids;
  }

  /** Forget everything (the agent ended, or its log was replaced). True when a subagent was listed. */
  clear(): boolean {
    this.half = '';
    this.gone = [];
    this.decoder = new StringDecoder('utf8');
    const had = this.running.size > 0;
    this.running.clear();
    return had;
  }

  private line(text: string): boolean {
    if (!text.includes('"task_')) return false; // most lines are the agent's own messages: not parsed
    let m: unknown;
    try { m = JSON.parse(text); } catch { return false; }
    if (!m || typeof m !== 'object' || Array.isArray(m)) return false;
    const o = m as Record<string, unknown>;
    const id = o.task_id;
    if (o.type !== 'system' || typeof id !== 'string' || !id) return false;
    if (o.subtype === 'task_started') {
      if (o.task_type !== 'local_agent' || this.running.has(id)) return false;
      const taken = new Set([...this.running.values()].map((h) => h.n));
      let n = 1;
      while (taken.has(n)) n++;
      this.running.set(id, { n, text: typeof o.description === 'string' ? o.description : '' });
      return true;
    }
    if (o.subtype === 'task_notification') return this.end(id);
    if (o.subtype === 'task_updated') {
      const patch = o.patch && typeof o.patch === 'object' ? o.patch as Record<string, unknown> : {};
      return typeof patch.status === 'string' && patch.status !== 'running' && this.end(id);
    }
    return false;
  }

  /** A listed subagent ended: off the list, and its id is kept for ended(). False when it was not listed. */
  private end(id: string): boolean {
    if (!this.running.delete(id)) return false;
    if (ID.test(id)) this.gone.push(id);
    return true;
  }
}
