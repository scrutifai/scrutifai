// Add computers while a team works (docs/superpowers/specs/2026-12-31-add-computers-design.md): what the team page's
// panel offers and says. No i18n or React import, so node --test can load this file.
import type { Msg } from './teamSetup.ts'

// Every string the panel shows, so the locale test covers it (teamAdd.test.ts).
export const ADD_STRINGS = [
  'Add computers',
  'Adding {n}…',
  'The Lead is choosing the work for them. They start by themselves.',
  'The Lead picks work for each one, and they start by themselves.',
  'How many more?',
  'What for? (optional)',
  'For example: one to check the prices, one for the poster',
  'Add',
  'Cancel',
  'Could not add computers. Try again.',
  'You added these',
  'This PC can run {max} computers at once.',
  'A team can have at most {max} computers. A stopped one still counts.',
  'The Lead can have at most 6 workers and 3 sub-Leads.',
  'See plans',
] as const

export const ADD_NOTE_MAX = 500

/** The feed's `add`: how many more computers can join now, what limits it, and how many were added and not started.
 *  `why.text`: the server's own sentence for what limits it (an add-on's: the plan on our servers, code `plan`). */
export interface TeamAdd {
  most: number
  why: { code: 'pc' | 'team' | 'lead' | string; max: number; text?: string }
  asked: number
}

/** What limits the number, in the owner's words: the server's own sentence when it sends one. */
export function addLimit(add: TeamAdd): Msg {
  if (add.why.text) return { key: add.why.text }
  if (add.why.code === 'pc') return { key: 'This PC can run {max} computers at once.', vars: { max: add.why.max } }
  if (add.why.code === 'lead') return { key: 'The Lead can have at most 6 workers and 3 sub-Leads.' }
  return { key: 'A team can have at most {max} computers. A stopped one still counts.', vars: { max: add.why.max } }
}

/** Where "See plans" under the limit leads: the add-on's upgrade page when a plan is what limits, else null. */
export function addPlans(add: TeamAdd, upgrade?: string): string | null {
  return add.why.code === 'plan' && upgrade ? upgrade : null
}

/** The numbers the panel offers: 1 to what can join now. Empty: nothing can. */
export function addCounts(add: TeamAdd): number[] {
  return Array.from({ length: Math.max(0, add.most) }, (_, i) => i + 1)
}

/** The button's words: waiting for the Lead, or Add computers. */
export function addButton(add: TeamAdd): Msg {
  return add.asked > 0 ? { key: 'Adding {n}…', vars: { n: add.asked } } : { key: 'Add computers' }
}

export function addBody(count: number, note: string): { count: number; note?: string } {
  const text = note.trim().slice(0, ADD_NOTE_MAX)
  return text ? { count, note: text } : { count }
}
