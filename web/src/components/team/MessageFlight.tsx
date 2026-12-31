// The message-in-flight cue on the team page (M2 "Along the lines", C:/work/demo-team/mockup/messages/m2.html). When
// a computer messages another, a 15 px dot with an envelope (a page for a file) in the sender's team tint rides the
// team's own lines: the tree's connector lines in the Overview, a thin track between the rail and the big screen in
// the Focus view. The line lights up behind it. On landing the receiver rings for 0.9 s and a tinted dot sits by its
// name for 4 s. A receiver scrolled out of sight gets an edge chip instead. The owner's messages travel between the
// chat and the computers. Decoration only: one layer over the page that takes no clicks, hidden from screen readers.
// Which flights a batch of messages makes is in messageFlight.ts; this file measures the tiles and draws.
import { useEffect, useRef } from 'react'
import { isRtl } from '../../i18n'
import {
  BADGE_MS,
  CHIP_MS,
  RING_MS,
  STILL_RING_MS,
  SeenMessages,
  chipText,
  ease,
  flightMs,
  focusPath,
  offEdge,
  planFlights,
  treeEdges,
  treePath,
  walker,
  type End,
  type Flight,
  type Pt,
  type TreeGeo,
  type Walker,
} from '../../messageFlight'
import { OWNER, type TeamMember, type TeamMessage } from '../../team'
import { isGroupLead, isSubLead, leadOf, topGroupOf } from '../../teamTree'

const DOT = 15
const TAIL = 170 // px of lit line behind the dot
const TAIL_FADE_MS = 500
const SVG_NS = 'http://www.w3.org/2000/svg'

const ENVELOPE = (tint: string, w = DOT) =>
  `<svg viewBox="0 0 16 16" width="${w}" height="${w}"><circle cx="8" cy="8" r="7.5" fill="${tint}"/><rect x="4" y="5.2" width="8" height="5.8" rx="1" fill="none" stroke="#fff" stroke-width="1.2"/><path d="M4.4 5.8 8 8.4l3.6-2.6" fill="none" stroke="#fff" stroke-width="1.2" stroke-linejoin="round"/></svg>`
const PAGE = (tint: string, w = DOT) =>
  `<svg viewBox="0 0 16 16" width="${w}" height="${w}"><path d="M3.8 1.2h5.6l3.4 3.4v10.2H3.8z" fill="${tint}" stroke="${tint}" stroke-width="1.5" stroke-linejoin="round"/><path d="M9.2 1.4v3.4h3.4" fill="none" stroke="#fff" stroke-width="1.4" stroke-linejoin="round"/><path d="M6 8.4h4.6M6 11h4.6" stroke="#fff" stroke-width="1.2" stroke-linecap="round"/></svg>`

interface Live {
  f: Flight
  start: number // performance.now() when it leaves
  dur: number // set when it leaves
  path: Walker | null // the last measured path
  landed: boolean
}

interface Mark {
  to: string
  tint: string
  kind: Flight['kind']
  at: number // when it landed
  still?: boolean // reduced motion: a ring at both ends, no flight
  from?: string
  badge: boolean // false: only a ring (the sender's end of a reply to the owner)
}

interface Chip {
  to: string
  edge: 'above' | 'below'
  at: number
  tint: string
  kind: Flight['kind']
}

const reduced = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches

// ---- where things are on the page ----

type Rect = DOMRect

function centreX(r: Rect): number {
  return r.left + r.width / 2
}

class Page {
  private readonly root: HTMLElement
  readonly overview: boolean

  constructor(root: HTMLElement, overview: boolean) {
    this.root = root
    this.overview = overview
  }

  q<T extends Element>(sel: string, from: ParentNode = this.root): T | null {
    return from.querySelector<T>(sel)
  }

  get column(): HTMLElement | null {
    return this.overview ? this.q('.team-overview') : this.q('.team-rail')
  }

  /** A member's card and where it is: the big screen, the rail, the Overview, or its folded group's head. */
  tile(label: string): { el: HTMLElement; at: 'big' | 'rail' | 'overview' | 'folded' } | null {
    const sel = `[data-member="${CSS.escape(label)}"]`
    if (this.overview) {
      const el = this.q<HTMLElement>(sel, this.q('.team-overview') ?? this.root)
      return el ? { el, at: 'overview' } : null
    }
    const big = this.q<HTMLElement>(`.team-main-fit ${sel}`)
    if (big) return { el: big, at: 'big' }
    const rail = this.q<HTMLElement>('.team-rail')
    const small = rail && this.q<HTMLElement>(sel, rail)
    if (small) return { el: small, at: 'rail' }
    const head = rail && this.q<HTMLElement>(`[data-group="${CSS.escape(topGroupOf(label) ?? 'Lead')}"] .team-tree-head`, rail)
    return head ? { el: head, at: 'folded' } : null
  }

  head(el: HTMLElement): Rect {
    return (el.querySelector('.team-card-head') ?? el).getBoundingClientRect()
  }

  /** Scrolled out of its column (the rail, or the Overview). */
  out(label: string): 'above' | 'below' | null {
    const t = this.tile(label)
    const col = this.column
    if (!t || !col || t.at === 'big') return null
    return offEdge(this.head(t.el), col.getBoundingClientRect())
  }

  /** The point by a computer's name, where the badge sits. */
  nameDot(label: string): Pt | null {
    const t = this.tile(label)
    if (!t || t.at === 'folded') return null
    const n = (t.el.querySelector('.team-card-name') ?? t.el).getBoundingClientRect()
    return { x: isRtl ? n.left + 1 : n.right - 1, y: n.top - 3 } // a small dot on the name's upper corner
  }

  edgePt(edge: 'above' | 'below'): End | null {
    const col = this.column
    if (!col) return null
    const r = col.getBoundingClientRect()
    return { x: centreX(r), y: edge === 'below' ? r.bottom - 18 : r.top + 18, edge: true }
  }

  /** The owner's end: the latest own bubble (sending), the foot of the messages (receiving), or the closed chat tab. */
  owner(sending: boolean): Pt | null {
    const tab = this.q<HTMLElement>('.team-chat-tab')
    if (tab) {
      const r = tab.getBoundingClientRect()
      return { x: centreX(r), y: r.top + r.height / 2 }
    }
    const chat = this.q<HTMLElement>('.team-chat')
    if (!chat) return null
    const list = this.q<HTMLElement>('.team-msgs', chat)
    const side = (r: Rect, inset: number) => (isRtl ? r.right - inset : r.left + inset)
    if (!list) {
      const r = chat.getBoundingClientRect()
      return { x: side(r, 24), y: r.top + r.height / 2 }
    }
    const lr = list.getBoundingClientRect()
    if (sending) {
      const mine = [...list.querySelectorAll<HTMLElement>('.team-msg.is-me')].pop()
      const r = mine?.getBoundingClientRect()
      if (r && r.top >= lr.top && r.bottom <= lr.bottom + 4) return { x: isRtl ? r.right + 4 : r.left - 4, y: r.top + 18 }
      const box = (this.q<HTMLElement>('.team-input', chat) ?? chat).getBoundingClientRect()
      return { x: side(box, 20), y: box.top + box.height / 2 }
    }
    return { x: side(lr, 34), y: lr.bottom - 26 }
  }

  /** The Focus view's end by a computer: its side towards the track, or the rail's edge when out of sight. */
  focusEnd(label: string): End | null {
    const t = this.tile(label)
    if (!t) return null
    if (t.at !== 'big') {
      const edge = this.out(label)
      if (edge) return this.edgePt(edge)
    }
    const r = t.el.getBoundingClientRect()
    const h = t.at === 'folded' ? r : this.head(t.el)
    const y = h.top + h.height / 2
    const towardsMiddle = t.at === 'big' ? !isRtl : isRtl
    return { x: towardsMiddle ? r.left : r.right, y }
  }

  trackX(): number | null {
    const rail = this.q<HTMLElement>('.team-rail')
    if (!rail) return null
    const r = rail.getBoundingClientRect()
    return isRtl ? r.left - 6 : r.right + 6
  }

  /** The Overview's connector lines: where a parent's line leaves and where it ends on a child. */
  treeGeo(): TreeGeo {
    const box = (label: string) => this.tile(label)?.el.getBoundingClientRect() ?? null
    // A group Lead's workers sit one under the other: their lines run down the side of the group, not through the
    // screens, and end at the middle of each worker's side.
    const stacked = (child: string) => !isSubLead(child) && isGroupLead(leadOf(child) ?? '')
    const side = (r: DOMRect) => (isRtl ? r.right + 3 : r.left - 3)
    // More than three workers make a second row: the first tile of the row above, when this one is lower.
    const above = (child: string) => {
      const el = this.tile(child)?.el
      const first = el?.closest('.team-tree-row')?.firstElementChild?.getBoundingClientRect()
      return el && first && el.getBoundingClientRect().top > first.bottom - 1 ? first : null
    }
    const geo: TreeGeo = {
      port: (parent, child) => {
        const p = box(parent)
        if (!p) return null
        if (stacked(child)) return { x: side(p), y: p.top + p.height / 2 }
        // the Lead's line to a sub-Lead leaves under the Lead's block, below the Lead's own workers
        let block = parent === 'Lead' && isSubLead(child) ? this.q<HTMLElement>('.team-overview-top')?.getBoundingClientRect() : null
        // a sub-Lead's line to a group Lead leaves below the sub-Lead's own workers too
        if (isGroupLead(child)) block = this.tile(parent)?.el.closest('.team-tree-group')?.querySelector(':scope > .team-tree-row')?.getBoundingClientRect() ?? null
        return { x: centreX(p), y: (block ?? p).bottom }
      },
      top: (child) => {
        const t = this.tile(child)
        if (!t) return null
        const r = t.el.getBoundingClientRect()
        if (stacked(child)) return { x: side(r), y: r.top + r.height / 2 }
        if (above(child)) {
          const h = this.head(t.el)
          return { x: isRtl ? r.right : r.left, y: h.top + h.height / 2 }
        }
        const g = isSubLead(child) ? t.el.closest('.team-tree-group')?.getBoundingClientRect() : null
        return { x: centreX(r), y: (g ?? r).top }
      },
      via: (child) => {
        const first = above(child)
        const r = box(child)
        const p = first && geo.port(leadOf(child) ?? 'Lead', child)
        return first && r && p ? { x: side(r), y: (p.y + first.top) / 2 } : null
      },
    }
    return geo
  }

  path(f: Flight): Pt[] | null {
    if (f.from === OWNER || f.to === OWNER) {
      const a = f.from === OWNER ? this.owner(true) : this.ownerSide(f.from)
      const b = f.to === OWNER ? this.owner(false) : this.ownerSide(f.to)
      return a && b ? [a, b] : null
    }
    if (this.overview) return treePath(f.from, f.to, this.treeGeo())
    const a = this.focusEnd(f.from)
    const b = this.focusEnd(f.to)
    const x = this.trackX()
    if (!a || !b) return null
    return x === null ? [a, b] : focusPath(a, b, x)
  }

  /** A computer's end of a flight to or from the chat: by its name, or at its column's edge when out of sight. */
  private ownerSide(label: string): Pt | null {
    const edge = this.out(label)
    if (edge) return this.edgePt(edge)
    const t = this.tile(label)
    if (t?.at === 'folded') {
      const r = t.el.getBoundingClientRect()
      return { x: isRtl ? r.left : r.right, y: r.top + r.height / 2 }
    }
    return this.nameDot(label)
  }
}

// ---- the drawing ----

class Painter {
  private readonly pool = new Map<string, HTMLElement>()
  private used = new Set<string>()
  private readonly svg: SVGSVGElement
  private readonly clip: SVGRectElement
  private readonly clipped: SVGGElement
  private readonly free: SVGGElement
  private readonly chip: HTMLElement
  private readonly layer: HTMLElement

  constructor(layer: HTMLElement) {
    this.layer = layer
    this.svg = document.createElementNS(SVG_NS, 'svg')
    this.svg.setAttribute('class', 'team-flight-lines')
    const defs = document.createElementNS(SVG_NS, 'defs')
    const cp = document.createElementNS(SVG_NS, 'clipPath')
    const id = `team-flight-clip-${Math.random().toString(36).slice(2, 8)}`
    cp.setAttribute('id', id)
    this.clip = document.createElementNS(SVG_NS, 'rect')
    cp.appendChild(this.clip)
    defs.appendChild(cp)
    this.clipped = document.createElementNS(SVG_NS, 'g')
    this.clipped.setAttribute('clip-path', `url(#${id})`)
    this.free = document.createElementNS(SVG_NS, 'g')
    this.svg.append(defs, this.clipped, this.free)
    this.chip = document.createElement('div')
    this.chip.className = 'team-flight-chip'
    layer.append(this.svg, this.chip)
  }

  begin(clip: Rect | null, origin: Rect): void {
    this.used = new Set()
    this.clipped.innerHTML = ''
    this.free.innerHTML = ''
    const r = clip ?? origin
    this.clip.setAttribute('x', String(r.left - origin.left))
    this.clip.setAttribute('y', String(r.top - origin.top))
    this.clip.setAttribute('width', String(r.width))
    this.clip.setAttribute('height', String(r.height))
  }

  lines(html: string, clipped: boolean): void {
    if (!html) return
    if (clipped) this.clipped.insertAdjacentHTML('beforeend', html)
    else this.free.insertAdjacentHTML('beforeend', html)
  }

  el(key: string, cls: string, html = ''): HTMLElement {
    this.used.add(key)
    let e = this.pool.get(key)
    if (!e) {
      e = document.createElement('div')
      e.className = cls
      e.innerHTML = html
      this.layer.appendChild(e)
      this.pool.set(key, e)
    }
    return e
  }

  setChip(text: string | null, edge: 'above' | 'below', at: Rect | null, origin: Rect, icon: string, opacity: number): void {
    if (!text || !at) {
      this.chip.style.display = 'none'
      return
    }
    this.chip.innerHTML = `${icon}<span></span>`
    this.chip.lastElementChild!.textContent = text
    this.chip.style.display = 'inline-flex'
    this.chip.style.left = `${at.left - origin.left + at.width / 2}px`
    this.chip.style.top = edge === 'below' ? `${at.bottom - origin.top - 34}px` : `${at.top - origin.top + 8}px`
    this.chip.style.opacity = opacity.toFixed(2)
  }

  end(): void {
    for (const [key, e] of this.pool) {
      if (this.used.has(key)) continue
      e.remove()
      this.pool.delete(key)
    }
  }

  destroy(): void {
    this.layer.innerHTML = ''
    this.pool.clear()
  }
}

class Engine {
  live: Live[] = []
  marks: Mark[] = []
  chips: Chip[] = []
  overview = false
  members: string[] = []
  private frame = 0
  private readonly painter: Painter
  private readonly layer: HTMLElement

  constructor(layer: HTMLElement) {
    this.layer = layer
    this.painter = new Painter(layer)
  }

  private page(): Page | null {
    const root = this.layer.parentElement
    return root ? new Page(root, this.overview) : null
  }

  inAir(): string[] {
    return this.live.filter((l) => !l.landed).map((l) => l.f.pair)
  }

  add(flights: Flight[], now: number): void {
    const still = reduced()
    for (const f of flights) {
      const start = now + f.delay
      if (f.fly && !still) this.live.push({ f, start, dur: 0, path: null, landed: false })
      else this.land(f, start, still)
    }
    this.kick()
  }

  private land(f: Flight, at: number, still = false): void {
    if (f.to === OWNER) {
      if (still) this.marks.push({ to: f.from, tint: f.tint, kind: f.kind, at, still: true, badge: false })
      return
    }
    const p = this.page()
    const edge = p?.out(f.to) ?? null
    if (edge) this.chips.push({ to: f.to, edge, at, tint: f.tint, kind: f.kind })
    this.marks.push({ to: f.to, tint: f.tint, kind: f.kind, at, still, from: still && f.from !== OWNER ? f.from : undefined, badge: true })
  }

  /** Draw on the next frame (a feed, a scroll, a resize). */
  kick(): void {
    if (!this.frame) this.frame = requestAnimationFrame((t) => this.draw(t))
  }

  stop(): void {
    if (this.frame) cancelAnimationFrame(this.frame)
    this.frame = 0
    this.painter.destroy()
  }

  private draw(now: number): void {
    this.frame = 0
    const page = this.page()
    if (!page) return
    const origin = this.layer.getBoundingClientRect()
    const col = page.column?.getBoundingClientRect() ?? null
    const P = this.painter
    const at = (p: Pt) => ({ x: p.x - origin.left, y: p.y - origin.top })
    const d = (pts: Pt[]) => pts.map((p, i) => `${i ? 'L' : 'M'}${at(p).x.toFixed(1)} ${at(p).y.toFixed(1)}`).join('')
    P.begin(this.overview ? col : null, origin)

    // the team's lines: the Overview's connector lines, or the Focus view's thin track
    if (this.overview) {
      const geo = page.treeGeo()
      P.lines(treeEdges(this.members, geo).map((e) => `<path d="${d(e)}" class="team-flight-base"/>`).join(''), true)
    } else {
      const x = page.trackX()
      const rail = page.q<HTMLElement>('.team-rail')?.getBoundingClientRect()
      if (x !== null && rail) P.lines(`<path d="M${(x - origin.left).toFixed(1)} ${(rail.top - origin.top + 8).toFixed(1)}V${(rail.bottom - origin.top - 8).toFixed(1)}" class="team-flight-track"/>`, false)
    }

    // flights
    for (const l of this.live) {
      if (now < l.start) continue
      const pts = page.path(l.f)
      if (pts && pts.length > 1) l.path = walker(pts)
      if (!l.path) {
        // a tile went away before it left: only the receiver rings
        l.landed = true
        l.start = -Infinity
        this.land(l.f, now)
        continue
      }
      if (!l.dur) l.dur = flightMs(l.path.len)
      const W = l.path
      const p = (now - l.start) / l.dur
      const clipped = this.overview && l.f.from !== OWNER && l.f.to !== OWNER
      const tint = l.f.tint
      if (p < 1) {
        const s = ease(p) * W.len
        const tail = W.d(Math.max(0, s - TAIL), s)
        if (tail) P.lines(lit(shift(tail, origin), tint, 0.85), clipped)
        const pos = W.at(s)
        const dot = P.el(`f:${l.f.key}`, 'team-flight-dot', l.f.kind === 'file' ? PAGE(tint) : ENVELOPE(tint))
        const o = at(pos)
        dot.style.transform = `translate(${(o.x - DOT / 2).toFixed(1)}px, ${(o.y - DOT / 2).toFixed(1)}px)`
        dot.style.opacity = pos.hidden ? '0' : Math.min(1, p / 0.06).toFixed(2)
      } else {
        if (!l.landed) {
          l.landed = true
          this.land(l.f, l.start + l.dur)
        }
        const age = now - l.start - l.dur
        if (age < TAIL_FADE_MS) {
          const tail = W.d(Math.max(0, W.len - TAIL), W.len)
          if (tail) P.lines(lit(shift(tail, origin), tint, 0.85 * (1 - age / TAIL_FADE_MS)), clipped)
        }
      }
    }
    this.live = this.live.filter((l) => !(l.landed && now - l.start - l.dur > TAIL_FADE_MS))

    // arrivals: a ring round the receiver, and a dot by its name
    const badges = new Map<string, Mark>()
    for (const m of this.marks) {
      const age = now - m.at
      if (age < 0) continue
      const ringFor = m.still ? STILL_RING_MS : RING_MS
      if (age < ringFor) {
        for (const who of m.still && m.from ? [m.to, m.from] : [m.to]) {
          const t = page.tile(who)
          if (!t || t.at === 'folded' || page.out(who)) continue
          const r = t.el.getBoundingClientRect()
          const ring = P.el(`r:${who}:${m.at}`, 'team-flight-ring')
          Object.assign(ring.style, {
            left: `${r.left - origin.left - 2}px`,
            top: `${r.top - origin.top - 2}px`,
            width: `${r.width + 4}px`,
            height: `${r.height + 4}px`,
            borderColor: m.tint,
            boxShadow: m.still ? `0 0 0 3px ${m.tint}33` : 'none',
            opacity: (1 - age / ringFor).toFixed(2),
          })
        }
      }
      if (age < BADGE_MS && m.badge) badges.set(m.to, m) // the latest one wins
    }
    for (const [who, m] of badges) {
      if (page.out(who)) continue
      const pt = page.nameDot(who)
      if (!pt) continue
      const o = at(pt)
      const file = m.kind === 'file'
      const b = P.el(`b:${who}:${m.kind}:${m.tint}`, `team-flight-badge${file ? ' is-file' : ''}`, file ? PAGE(m.tint, 9) : '')
      if (!file) b.style.background = m.tint
      const w = file ? 9 : 7
      b.style.transform = `translate(${(o.x - (isRtl ? w : 0)).toFixed(1)}px, ${(o.y - (file ? 1 : 0)).toFixed(1)}px)`
      const age = now - m.at
      b.style.opacity = Math.min(1, age / 150, (BADGE_MS - age) / 400).toFixed(2)
    }
    this.marks = this.marks.filter((m) => now - m.at < Math.max(BADGE_MS, STILL_RING_MS))

    // the edge chip: arrivals for computers scrolled out of sight
    this.chips = this.chips.filter((c) => now - c.at < CHIP_MS)
    const shown = this.chips.filter((c) => now >= c.at)
    const chip = chipText(shown)
    if (chip) {
      const first = shown[0]
      const last = shown[shown.length - 1]
      const icon = last.kind === 'file' ? PAGE(last.tint, 13) : ENVELOPE(last.tint, 13)
      P.setChip(chip.text, chip.edge, col, origin, icon, Math.min(1, (now - first.at) / 150, (CHIP_MS - (now - last.at)) / 400))
    } else P.setChip(null, 'below', null, origin, '', 0)

    P.end()
    const pending = this.live.length > 0 || this.marks.length > 0 || this.chips.length > 0
    if (pending) this.kick()
  }
}

// The lit piece of line behind the dot, in the sender's tint.
function lit(d: string, tint: string, opacity: number): string {
  return `<path d="${d}" fill="none" stroke="${tint}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" opacity="${opacity.toFixed(2)}"/>`
}

// An SVG path in page coordinates, moved to the layer's.
function shift(d: string, origin: Rect): string {
  if (!origin.left && !origin.top) return d
  return d.replace(/([ML])(-?[\d.]+) (-?[\d.]+)/g, (_, c: string, x: string, y: string) => `${c}${(Number(x) - origin.left).toFixed(1)} ${(Number(y) - origin.top).toFixed(1)}`)
}

export default function MessageFlight({ messages, members, overview }: { messages: TeamMessage[]; members: TeamMember[]; overview: boolean }) {
  const layer = useRef<HTMLDivElement>(null)
  const engine = useRef<Engine | null>(null)
  const seen = useRef(new SeenMessages())

  useEffect(() => {
    if (!layer.current) return
    const e = new Engine(layer.current)
    engine.current = e
    const redraw = () => e.kick()
    const onVisible = () => {
      if (document.visibilityState === 'visible') seen.current.wake(performance.now())
    }
    window.addEventListener('resize', redraw)
    document.addEventListener('scroll', redraw, { capture: true, passive: true })
    document.addEventListener('visibilitychange', onVisible)
    const body = layer.current.parentElement
    const ro = typeof ResizeObserver === 'undefined' || !body ? null : new ResizeObserver(redraw)
    if (body && ro) for (const el of body.querySelectorAll('.team-body')) ro.observe(el)
    return () => {
      window.removeEventListener('resize', redraw)
      document.removeEventListener('scroll', redraw, { capture: true })
      document.removeEventListener('visibilitychange', onVisible)
      ro?.disconnect()
      e.stop()
      engine.current = null
    }
  }, [])

  // The view and the team: the lines are drawn again (after React has drawn the tiles).
  useEffect(() => {
    const e = engine.current
    if (!e) return
    e.overview = overview
    e.members = members.map((m) => m.label)
    e.kick()
  }, [overview, members])

  // New messages: those with ids not seen before, while the page is open and visible.
  useEffect(() => {
    const e = engine.current
    if (!e) return
    const now = performance.now()
    const fresh = seen.current.take(messages, now, document.visibilityState === 'hidden')
    if (fresh.length) e.add(planFlights(fresh, members, e.inAir()), now)
  }, [messages, members])

  return <div ref={layer} className="team-flight" aria-hidden="true" />
}
