// A team member's running subagents (docs/superpowers/specs/2026-12-30-subagents-design.md): the feed's `helpers` on
// each member, shown as small green squares at the side of its screen (components/team/HelperSquares.tsx). A
// subagent has no computer of its own: it works on its agent's.

export interface Helper {
  n: number // its number on the card, from 1
  text: string // what it does, as its agent described it: plain text, shown only as a hover text
}

type Tr = (key: string, vars?: Record<string, string | number>) => string

/** The line under the Subagents switch, in the team's set-up panel and in the Start a team box. */
export const SUBAGENTS_HELP =
  "Each Claude Code agent may start up to 2 subagents. They work on their agent's computer and use your AI subscription too."

/** Every string subagents added to the pages (teamHelpersStrings.test.ts checks each language has them). */
export const STRINGS = [
  'Subagents',
  SUBAGENTS_HELP,
  'Subagent {n}: {text}',
  'Subagent {n}',
  'Could not save. Try again.',
]

/** The feed's `helpers` as the card shows them: by number, each number once, anything that is not one left out. */
export function shownHelpers(list: unknown): Helper[] {
  if (!Array.isArray(list)) return []
  const seen = new Set<number>()
  const out: Helper[] = []
  for (const h of list as unknown[]) {
    if (!h || typeof h !== 'object') continue
    const { n, text } = h as { n?: unknown; text?: unknown }
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > 8 || typeof text !== 'string' || seen.has(n)) continue
    seen.add(n)
    out.push({ n, text })
  }
  return out.sort((a, b) => a.n - b.n)
}

/** What hovering a square says: "Subagent 1: check the price table". */
export function helperTitle(h: Helper, tr: Tr): string {
  return h.text.trim() ? tr('Subagent {n}: {text}', { n: h.n, text: h.text }) : tr('Subagent {n}', { n: h.n })
}
