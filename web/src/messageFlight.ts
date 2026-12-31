// A message in flight on the team page (M2 "Along the lines", C:/work/demo-team/mockup/messages/m2.html): when one
// computer messages another, a small dot in the sender's team tint travels from the sender to the receiver along the
// team's own lines. This file is the pure part: which messages are new, which flights a batch of them makes (sender,
// receivers, kind, tint, stagger, cap, coalescing), the paths and the timing. components/team/MessageFlight.tsx measures
// the tiles and draws. No i18n, React or DOM import, so node --test can load this file.
import { OWNER, type TeamMember, type TeamMessage } from './team.ts'
import { channelMembers, leadOf, topGroupOf } from './teamTree.ts'

/** At most this many cues fly at once. The rest of a burst only ring at the receiver: nothing waits in a queue. */
export const FLIGHT_CAP = 6
/** Between the messages of one batch, and between the receivers of one channel post. */
export const MSG_STAGGER_MS = 90
export const FAN_STAGGER_MS = 60
/** The tinted ring round the receiver after a landing, and the tinted dot by its name. */
export const RING_MS = 900
export const BADGE_MS = 4000
/** With reduced motion nothing flies: both ends ring this long. */
export const STILL_RING_MS = 1200
/** The rail's edge chip for a receiver that is scrolled out of sight. */
export const CHIP_MS = 4000
/** After the tab shows again, the first feed is taken as read: what came while it was hidden never flies. */
export const WAKE_MS = 5000

/** Team tints (the mockup's): the Lead's group amber, then one per sub-Lead (L1 teal, L2 violet, L3 pink, ...). The
 * hues follow voiceLook.ts TINTS in the same order, in deeper shades so a white envelope reads on them and they read on
 * the light frame and on a dark one. */
export const TEAM_TINTS = ['#b7791f', '#0e9384', '#7a5af8', '#dd2590', '#e04f16', '#4ca30d', '#d92d20'] as const
/** The owner's blue (o1.css --o1-primary). */
export const OWNER_TINT = '#2e5bd8'

export type FlightKind = 'message' | 'file'

export interface Flight {
  key: string // unique per flight
  pair: string // from>to:kind, what coalescing compares
  from: string // a member's label or 'owner'
  to: string // a member's label or 'owner'
  kind: FlightKind
  tint: string
  delay: number // ms after the batch arrives
  fly: boolean // false: over the cap, or the sender is not on the page, so only the receiver rings
}

/** The sender's team tint: the owner blue, the main group amber, a sub-Lead's group (its group Leads' too) its own colour. */
export function flightTint(label: string): string {
  if (label === OWNER) return OWNER_TINT
  const g = topGroupOf(label)
  if (!g) return TEAM_TINTS[0]
  const n = Number(g.slice(1))
  return TEAM_TINTS[n % TEAM_TINTS.length]
}

/** Who a message reaches on the page: a member, every other member of a channel, or the owner's chat. */
export function receivers(m: TeamMessage, members: TeamMember[]): string[] {
  if (m.to === OWNER) return m.from === OWNER ? [] : [OWNER]
  if (m.to.startsWith('#')) return channelMembers(members, m.to).map((x) => x.label).filter((l) => l !== m.from)
  return members.some((x) => x.label === m.to) && m.to !== m.from ? [m.to] : []
}

/** System lines (the owner pressed Start, an agent could not start) are notes, not messages between computers. */
export function isCue(m: TeamMessage): boolean {
  return m.from !== 'system' && m.system !== true
}

/**
 * The flights a batch of new messages makes. Each message starts MSG_STAGGER_MS after the one before, a channel post
 * fans out FAN_STAGGER_MS apart. A pair already in the air (`inAir`) or seen earlier in the batch does not fly again.
 * Once `cap` flights are in the air the rest land at once (fly: false).
 */
export function planFlights(fresh: TeamMessage[], members: TeamMember[], inAir: string[] = [], cap = FLIGHT_CAP): Flight[] {
  const known = new Set(members.map((m) => m.label))
  const taken = new Set(inAir)
  let room = Math.max(0, cap - inAir.length)
  const out: Flight[] = []
  let at = 0
  for (const m of fresh) {
    if (!isCue(m)) continue
    const to = receivers(m, members)
    if (to.length === 0) continue
    const kind: FlightKind = m.files.length > 0 ? 'file' : 'message'
    const fromShown = m.from === OWNER || known.has(m.from)
    let i = 0
    for (const r of to) {
      const pair = `${m.from}>${r}:${kind}`
      if (taken.has(pair)) continue
      taken.add(pair)
      const fly = fromShown && room > 0
      if (fly) room -= 1
      out.push({ key: `${m.id}>${r}`, pair, from: m.from, to: r, kind, tint: flightTint(m.from), delay: at + i * FAN_STAGGER_MS, fly })
      i += 1
    }
    if (i > 0) at += MSG_STAGGER_MS + (i - 1) * FAN_STAGGER_MS
  }
  return out
}

/**
 * Which messages are new since the page last looked. The first feed is taken as read (no replay on load), and so is
 * the first one after the tab shows again (wake), or any while the tab is hidden.
 */
export class SeenMessages {
  private seen: Set<string> | null = null
  private wokeAt: number | null = null

  /** The tab shows again at `now`. */
  wake(now: number): void {
    this.wokeAt = now
  }

  /** The messages to fly: those with ids not seen before, unless this read is the first or is taken as read. */
  take(messages: TeamMessage[], now: number, hidden: boolean): TeamMessage[] {
    const first = this.seen === null
    const seen = (this.seen ??= new Set())
    const fresh = messages.filter((m) => !seen.has(m.id))
    for (const m of fresh) seen.add(m.id)
    const waking = this.wokeAt !== null && now - this.wokeAt < WAKE_MS
    this.wokeAt = null
    return first || hidden || waking ? [] : fresh
  }
}

// ---- paths ----

export interface Pt {
  x: number
  y: number
  hidden?: boolean // the piece that ends here passes under a computer: the dot fades and no line is lit
}

export interface Walker {
  len: number
  at: (s: number) => Pt
  /** The visible pieces between path lengths s1 and s2, as an SVG path. */
  d: (s1: number, s2: number) => string
}

/** Walks a polyline by path length. */
export function walker(pts: Pt[]): Walker {
  const segs: { a: Pt; b: Pt; l: number; s0: number; hidden: boolean }[] = []
  let len = 0
  for (let i = 1; i < pts.length; i++) {
    const l = Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y)
    segs.push({ a: pts[i - 1], b: pts[i], l, s0: len, hidden: !!pts[i].hidden })
    len += l
  }
  const at = (s: number): Pt => {
    if (segs.length === 0) return { x: pts[0]?.x ?? 0, y: pts[0]?.y ?? 0 }
    const c = Math.max(0, Math.min(len, s))
    const g = segs.find((x) => c <= x.s0 + x.l) ?? segs[segs.length - 1]
    const u = g.l ? (c - g.s0) / g.l : 0
    return { x: g.a.x + (g.b.x - g.a.x) * u, y: g.a.y + (g.b.y - g.a.y) * u, hidden: g.hidden }
  }
  const d = (s1: number, s2: number): string => {
    let out = ''
    for (const g of segs) {
      const lo = Math.max(s1, g.s0)
      const hi = Math.min(s2, g.s0 + g.l)
      if (hi <= lo || g.hidden) continue
      const u1 = g.l ? (lo - g.s0) / g.l : 0
      const u2 = g.l ? (hi - g.s0) / g.l : 0
      const x = (u: number) => (g.a.x + (g.b.x - g.a.x) * u).toFixed(1)
      const y = (u: number) => (g.a.y + (g.b.y - g.a.y) * u).toFixed(1)
      out += `M${x(u1)} ${y(u1)}L${x(u2)} ${y(u2)}`
    }
    return out
  }
  return { len, at, d }
}

/** 600 to 1000 ms by path length (px). */
export function flightMs(len: number): number {
  return Math.round(Math.max(600, Math.min(1000, 300 + len * 0.55)))
}

/** Ease in and out (cubic). */
export function ease(p: number): number {
  const c = Math.max(0, Math.min(1, p))
  return c < 0.5 ? 4 * c * c * c : 1 - Math.pow(-2 * c + 2, 3) / 2
}

/** A member's parent in the tree: the Lead for a sub-Lead and the Lead's own workers, the sub-Lead for its workers
 *  and its group Leads, the group Lead for its workers. */
export function treeParent(label: string): string | null {
  return leadOf(label)
}

/** What a tree path needs from the page: where a parent's line leaves for a child, and where it ends on the child. */
export interface TreeGeo {
  port: (parent: string, child: string) => Pt | null // bottom centre of the parent (or of the block above the child)
  top: (child: string) => Pt | null // top centre of the child (a sub-Lead: its group box)
  /** For a child in a lower row: the corner where its line turns down the gap beside the tiles above it. */
  via?: (child: string) => Pt | null
}

const same = (p: Pt, q: Pt) => Math.abs(p.x - q.x) < 0.5 && Math.abs(p.y - q.y) < 0.5

/** The connector line from a parent to a child: down from the port, across at half height, down into the child. */
export function edgePoly(parent: string, child: string, geo: TreeGeo): Pt[] | null {
  const p = geo.port(parent, child)
  const c = geo.top(child)
  if (!p || !c) return null
  const v = geo.via?.(child)
  if (v) return [{ x: p.x, y: p.y }, { x: p.x, y: v.y }, { x: v.x, y: v.y }, { x: v.x, y: c.y }, { x: c.x, y: c.y }]
  const mid = (p.y + c.y) / 2
  return [
    { x: p.x, y: p.y },
    { x: p.x, y: mid },
    { x: c.x, y: mid },
    { x: c.x, y: c.y },
  ]
}

function chain(label: string): string[] {
  const out = [label]
  let p: string | null
  while ((p = treeParent(out[out.length - 1]))) out.push(p)
  return out
}

/** Adds a piece to a path. A piece that does not start where the path is gets there under the computers (hidden). */
function append(pts: Pt[], piece: Pt[]): void {
  piece.forEach((q, i) => {
    const last = pts[pts.length - 1]
    if (last && same(last, q)) return
    pts.push(i === 0 && last ? { ...q, hidden: true } : q)
  })
}

/**
 * The Overview path from one member to another along the tree's connector lines: up to the nearest shared parent and
 * down again. Passing a computer on the way (a sub-Lead between its worker and the Lead) is hidden. null when a
 * member is not on the page.
 */
export function treePath(from: string, to: string, geo: TreeGeo): Pt[] | null {
  const up = chain(from)
  const down = chain(to)
  const lca = up.find((x) => down.includes(x))
  if (!lca || from === to) return null
  const ups = up.slice(0, up.indexOf(lca) + 1)
  const downs = down.slice(0, down.indexOf(lca) + 1).reverse()
  const pts: Pt[] = []
  if (from === lca) {
    const p = geo.port(from, downs[1])
    if (!p) return null
    pts.push(p)
  } else {
    const t = geo.top(from)
    if (!t) return null
    pts.push(t)
  }
  for (let i = 0; i + 1 < ups.length; i++) {
    const poly = edgePoly(ups[i + 1], ups[i], geo)
    if (!poly) return null
    append(pts, poly.reverse())
    if (ups[i + 1] !== lca) {
      const t = geo.top(ups[i + 1])
      if (!t) return null
      pts.push({ ...t, hidden: true }) // passes under the sub-Lead
    }
  }
  for (let i = 0; i + 1 < downs.length; i++) {
    const poly = edgePoly(downs[i], downs[i + 1], geo)
    if (!poly) return null
    append(pts, poly)
  }
  // a bounce at the meeting point (up a stub and straight back down) is cut out: the cue turns along the bus
  for (let i = 1; i + 1 < pts.length; i++) {
    if (same(pts[i - 1], pts[i + 1])) {
      pts.splice(i, 2)
      i = 0
    }
  }
  return pts
}

/** Every connector line of a tree team's Overview, as polylines. */
export function treeEdges(labels: string[], geo: TreeGeo): Pt[][] {
  const out: Pt[][] = []
  for (const l of labels) {
    const p = treeParent(l)
    if (!p || !labels.includes(p)) continue
    const poly = edgePoly(p, l, geo)
    if (poly) out.push(poly)
  }
  return out
}

/** One end of a Focus view path: by a computer's name, or at the rail's edge (`edge`) for one out of sight. */
export interface End extends Pt {
  edge?: boolean
}

/**
 * The Focus view path: from the sender's side to the thin track in the gap between the rail and the big screen, along
 * it, and in to the receiver. A long piece across the rail (from the rail's edge point, or from a worker tile under
 * its neighbours) is hidden.
 */
export function focusPath(a: End, b: End, trackX: number): Pt[] {
  const far = (x: number) => Math.abs(trackX - x) > 24
  return [
    { x: a.x, y: a.y },
    { x: trackX, y: a.y, hidden: far(a.x) },
    { x: trackX, y: b.y },
    { x: b.x, y: b.y, hidden: far(b.x) && !b.edge },
  ]
}

export interface Box {
  top: number
  bottom: number
}

/** Whether a computer's header is scrolled out of its column: below the bottom (less 30 px) or above the top. */
export function offEdge(head: Box, column: Box): 'above' | 'below' | null {
  const mid = (head.top + head.bottom) / 2
  if (mid > column.bottom - 30) return 'below'
  if (head.bottom < column.top) return 'above'
  return null
}

/** The edge chip's words, with no words to translate: "L2·W2 ↓", or "L2·W2 +2 ↓" for more. The chip sits at the
 * bottom edge when any receiver is below, else at the top. */
export function chipText(hits: { to: string; edge: 'above' | 'below' }[]): { text: string; edge: 'above' | 'below' } | null {
  if (hits.length === 0) return null
  const below = hits.filter((h) => h.edge === 'below')
  const list = below.length > 0 ? below : hits
  const edge = list[0].edge
  const names = [...new Set(list.map((h) => h.to))]
  const last = names[names.length - 1]
  return { text: `${last}${names.length > 1 ? ` +${names.length - 1}` : ''} ${edge === 'below' ? '↓' : '↑'}`, edge }
}
