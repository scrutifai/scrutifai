import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  FLIGHT_CAP,
  FAN_STAGGER_MS,
  MSG_STAGGER_MS,
  OWNER_TINT,
  SeenMessages,
  TEAM_TINTS,
  WAKE_MS,
  chipText,
  ease,
  flightMs,
  flightTint,
  focusPath,
  offEdge,
  planFlights,
  receivers,
  treeEdges,
  treeParent,
  treePath,
  walker,
  type Pt,
  type TreeGeo,
} from './messageFlight.ts'
import type { TeamMember, TeamMessage } from './team.ts'

const member = (label: string): TeamMember => ({ label, role: label === 'Lead' ? 'lead' : 'worker', run_id: `r-${label}`, status: 'running', activity: 'quiet' })
const TREE = ['Lead', 'L1', 'L1·W1', 'L1·W2', 'L1·W3', 'L2', 'L2·W1', 'L2·W2', 'L2·W3'].map(member)
const FLAT = ['Lead', 'W1', 'W2', 'W3'].map(member)
let n = 0
const msg = (from: string, to: string, extra: Partial<TeamMessage> = {}): TeamMessage => ({ id: `m${++n}`, ts: null, from, to, text: 'hi', files: [], ...extra })

test('tints: the Lead group amber, each sub-Lead group its own colour, the owner blue', () => {
  assert.equal(flightTint('Lead'), TEAM_TINTS[0])
  assert.equal(flightTint('W2'), TEAM_TINTS[0]) // the Lead's own worker
  assert.equal(flightTint('L1'), '#0e9384')
  assert.equal(flightTint('L1·W3'), '#0e9384')
  assert.equal(flightTint('L2·W1'), '#7a5af8')
  assert.equal(flightTint('owner'), OWNER_TINT)
  assert.equal(flightTint('L9'), TEAM_TINTS[9 % TEAM_TINTS.length])
})

test('receivers: a member, every other member of a channel, the owner', () => {
  assert.deepEqual(receivers(msg('Lead', 'L1'), TREE), ['L1'])
  assert.deepEqual(receivers(msg('L1', '#L1'), TREE), ['L1·W1', 'L1·W2', 'L1·W3'])
  assert.deepEqual(receivers(msg('Lead', '#team'), TREE), ['L1', 'L2']) // #team: the Lead, its own workers, sub-Leads
  assert.deepEqual(receivers(msg('W1', '#team'), FLAT), ['Lead', 'W2', 'W3']) // a flat team: everyone
  assert.deepEqual(receivers(msg('owner', '#L2'), TREE), ['L2', 'L2·W1', 'L2·W2', 'L2·W3'])
  assert.deepEqual(receivers(msg('L2·W2', 'owner'), TREE), ['owner'])
  assert.deepEqual(receivers(msg('Lead', 'W9'), TREE), []) // not on the page
})

test('a direct message is one flight, a file flies as a file', () => {
  const [f] = planFlights([msg('Lead', 'L1')], TREE)
  assert.equal(f.from, 'Lead')
  assert.equal(f.to, 'L1')
  assert.equal(f.kind, 'message')
  assert.equal(f.tint, TEAM_TINTS[0])
  assert.equal(f.delay, 0)
  assert.equal(f.fly, true)
  const [g] = planFlights([msg('L1·W2', 'L2·W2', { files: ['rear_shell_v4.blend'] })], TREE)
  assert.equal(g.kind, 'file')
  assert.equal(g.tint, '#0e9384')
})

test('a channel post fans out to each receiver, slightly staggered', () => {
  const out = planFlights([msg('L1', '#L1')], TREE)
  assert.deepEqual(
    out.map((f) => [f.to, f.delay]),
    [
      ['L1·W1', 0],
      ['L1·W2', FAN_STAGGER_MS],
      ['L1·W3', 2 * FAN_STAGGER_MS],
    ],
  )
})

test('messages in one batch start one after another', () => {
  const out = planFlights([msg('Lead', 'L2'), msg('L1', '#L1'), msg('L1·W1', 'L1')], TREE)
  assert.deepEqual(
    out.map((f) => f.delay),
    [0, MSG_STAGGER_MS, MSG_STAGGER_MS + FAN_STAGGER_MS, MSG_STAGGER_MS + 2 * FAN_STAGGER_MS, 2 * MSG_STAGGER_MS + 2 * FAN_STAGGER_MS],
  )
})

test('owner messages travel between the chat and the computers', () => {
  const [a] = planFlights([msg('owner', 'L2')], TREE)
  assert.deepEqual([a.from, a.to, a.tint, a.fly], ['owner', 'L2', OWNER_TINT, true])
  const [b] = planFlights([msg('L2', 'owner')], TREE)
  assert.deepEqual([b.from, b.to, b.tint], ['L2', 'owner', '#7a5af8'])
})

test('system lines and messages to nobody make no flight', () => {
  assert.deepEqual(planFlights([msg('system', '#team'), msg('owner', 'Lead', { system: true }), msg('Lead', 'Lead')], TREE), [])
})

test('duplicates coalesce: in one batch, and with a pair already in the air', () => {
  const out = planFlights([msg('L1·W1', 'L1'), msg('L1·W1', 'L1'), msg('L1·W1', 'L1', { files: ['a.png'] })], TREE)
  assert.deepEqual(
    out.map((f) => f.pair),
    ['L1·W1>L1:message', 'L1·W1>L1:file'],
  )
  assert.deepEqual(planFlights([msg('L1·W1', 'L1')], TREE, ['L1·W1>L1:message']), [])
})

test('a busy moment: at most the cap in the air, the rest only ring, nothing queues', () => {
  const burst = [msg('owner', '#team'), msg('L1', '#L1'), msg('L2', '#L2'), msg('Lead', 'L1')]
  const out = planFlights(burst, TREE)
  assert.equal(out.filter((f) => f.fly).length, FLIGHT_CAP)
  assert.equal(out.length, 3 + 3 + 3 + 1)
  assert.ok(out.slice(FLIGHT_CAP).every((f) => !f.fly))
  // with 4 already in the air only 2 more fly
  assert.equal(planFlights(burst, TREE, ['a', 'b', 'c', 'd']).filter((f) => f.fly).length, 2)
})

test('a sender no longer on the page: the receiver rings, nothing flies', () => {
  const [f] = planFlights([msg('L3', 'Lead')], TREE)
  assert.equal(f.fly, false)
})

test('seen messages: the first feed and a hidden tab never replay, only new ids while visible fly', () => {
  const s = new SeenMessages()
  const a = msg('Lead', 'L1')
  const b = msg('L1', 'Lead')
  assert.deepEqual(s.take([a], 0, false), []) // the page loads: old messages do not fly
  assert.deepEqual(s.take([a, b], 2000, false), [b])
  assert.deepEqual(s.take([a, b], 4000, false), [])
  const c = msg('L2', 'Lead')
  assert.deepEqual(s.take([a, b, c], 6000, true), []) // hidden: taken as read
  const d = msg('L2', 'L2·W1')
  s.wake(10_000)
  assert.deepEqual(s.take([a, b, c, d], 10_300, false), []) // the first feed after the tab shows again
  const e = msg('Lead', 'L2')
  assert.deepEqual(s.take([a, b, c, d, e], 12_300, false), [e])
  s.wake(20_000)
  const f = msg('Lead', 'L1')
  assert.deepEqual(s.take([e, f], 20_000 + WAKE_MS + 1, false), [f]) // a wake with no feed after it runs out
})

test('the walker gives points along a polyline and skips hidden pieces in the lit line', () => {
  const w = walker([{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 50, hidden: true }, { x: 200, y: 50 }])
  assert.equal(w.len, 250)
  assert.deepEqual(w.at(50), { x: 50, y: 0, hidden: false })
  assert.equal(w.at(120).hidden, true)
  assert.deepEqual(w.at(999), { x: 200, y: 50, hidden: false })
  assert.equal(w.d(0, 250), 'M0.0 0.0L100.0 0.0M100.0 50.0L200.0 50.0')
  assert.equal(w.d(25, 75), 'M25.0 0.0L75.0 0.0')
})

test('flight time is 600 to 1000 ms by path length', () => {
  assert.equal(flightMs(0), 600)
  assert.equal(flightMs(800), 740)
  assert.equal(flightMs(5000), 1000)
  assert.equal(ease(0), 0)
  assert.equal(ease(1), 1)
  assert.equal(ease(0.5), 0.5)
})

// A drawn Overview: the Lead at the top, L1 and L2 groups under it, three workers under each sub-Lead.
const BOX: Record<string, { x: number; top: number; bottom: number }> = {
  Lead: { x: 500, top: 0, bottom: 200 },
  L1: { x: 250, top: 250, bottom: 450 }, // its group box starts at 230
  L2: { x: 750, top: 250, bottom: 450 },
  'L1·W1': { x: 150, top: 500, bottom: 600 },
  'L1·W2': { x: 250, top: 500, bottom: 600 },
  'L1·W3': { x: 350, top: 500, bottom: 600 },
  'L2·W1': { x: 650, top: 500, bottom: 600 },
  'L2·W2': { x: 750, top: 500, bottom: 600 },
  'L2·W3': { x: 850, top: 500, bottom: 600 },
}
const GEO: TreeGeo = {
  port: (p) => (BOX[p] ? { x: BOX[p].x, y: BOX[p].bottom } : null),
  top: (c) => (BOX[c] ? { x: BOX[c].x, y: /^L\d+$/.test(c) ? 230 : BOX[c].top } : null),
}
const xy = (pts: Pt[] | null) => pts?.map((p) => `${p.x},${p.y}${p.hidden ? 'h' : ''}`)

test('tree parents', () => {
  assert.equal(treeParent('Lead'), null)
  assert.equal(treeParent('L1'), 'Lead')
  assert.equal(treeParent('W2'), 'Lead')
  assert.equal(treeParent('L2·W3'), 'L2')
})

test('tree path: Lead down to a sub-Lead rides its connector line', () => {
  assert.deepEqual(xy(treePath('Lead', 'L1', GEO)), ['500,200', '500,215', '250,215', '250,230'])
})

test('tree path: between two workers of one group it turns along the bus, no bounce', () => {
  assert.deepEqual(xy(treePath('L1·W1', 'L1·W3', GEO)), ['150,500', '150,475', '250,475', '350,475', '350,500'])
})

test('tree path: a worker to a worker in another group goes up under its sub-Lead and over the top', () => {
  const p = treePath('L1·W2', 'L2·W2', GEO)
  assert.deepEqual(xy(p), ['250,500', '250,475', '250,450', '250,230h', '250,215', '500,215', '750,215', '750,230', '750,450h', '750,475', '750,500'])
  // the straight pieces through the sub-Lead L1 and L2 are hidden, so only the lines are lit
  assert.ok(walker(p!).len > 0)
})

test('tree path: a member that is not on the page makes no path', () => {
  assert.equal(treePath('L3', 'L1', GEO), null)
})

test('tree edges: one connector line per member with a parent on the page', () => {
  const edges = treeEdges(TREE.map((m) => m.label), GEO)
  assert.equal(edges.length, 8)
  assert.deepEqual(xy(edges[0]), ['500,200', '500,215', '250,215', '250,230'])
})

test('six workers: a line to the second row runs down the gap beside the screens above it, not through them', () => {
  // the Lead over two rows of three: W4 is under W1, its line leaves the shared line at 97 and enters at its side
  const x: Record<string, number> = { W1: 100, W2: 200, W3: 300, W4: 50, W5: 150 }
  const geo: TreeGeo = {
    port: () => ({ x: 200, y: 80 }),
    top: (c) => ({ x: x[c], y: c > 'W3' ? 230 : 114 }),
    via: (c) => (c > 'W3' ? { x: x[c] - 3, y: 97 } : null),
  }
  assert.deepEqual(xy(treePath('Lead', 'W4', geo)), ['200,80', '200,97', '47,97', '47,230', '50,230'])
  assert.deepEqual(xy(treePath('W5', 'W1', geo)), ['150,230', '147,230', '147,97', '200,97', '100,97', '100,114'])
  assert.deepEqual(xy(treePath('Lead', 'W1', geo)), ['200,80', '200,97', '100,97', '100,114'])
})

test('third level: a group Lead hangs under its sub-Lead, its workers under it, in the sub-Lead group colour', () => {
  assert.equal(treeParent('L1·G1'), 'L1')
  assert.equal(treeParent('L1·G2·W3'), 'L1·G2')
  assert.equal(flightTint('L2·G1'), flightTint('L2'))
  assert.equal(flightTint('L2·G1·W3'), flightTint('L2'))
  assert.equal(flightTint('L1·G3·W1'), '#0e9384')
  const box = { ...BOX, 'L1·G1': { x: 150, top: 650, bottom: 700 }, 'L1·G1·W1': { x: 150, top: 720, bottom: 770 } }
  const geo: TreeGeo = {
    port: (p) => (box[p] ? { x: box[p].x, y: box[p].bottom } : null),
    top: (c) => (box[c] ? { x: box[c].x, y: /^L\d+$/.test(c) ? 230 : box[c].top } : null),
  }
  const labels = [...TREE.map((m) => m.label), 'L1·G1', 'L1·G1·W1']
  assert.equal(treeEdges(labels, geo).length, 10)
  const up = treePath('L1·G1·W1', 'Lead', geo)
  assert.deepEqual(xy(up)?.[0], '150,720')
  assert.deepEqual(xy(up)?.at(-1), '500,200')
  // a post in a group Lead's channel reaches its own workers only
  const members = labels.map(member)
  assert.deepEqual(receivers(msg('L1·G1', '#L1·G1'), members), ['L1·G1·W1'])
  assert.deepEqual(receivers(msg('L1', '#L1'), members), ['L1·W1', 'L1·W2', 'L1·W3', 'L1·G1'])
})

test('focus path: out to the track, along it, in to the receiver', () => {
  assert.deepEqual(xy(focusPath({ x: 300, y: 100 }, { x: 318, y: 600 }, 306)), ['300,100', '306,100', '306,600', '318,600'])
  // from a tiny tile in the middle of the rail: the piece under its neighbours is hidden
  assert.deepEqual(xy(focusPath({ x: 100, y: 640 }, { x: 318, y: 120 }, 306)), ['100,640', '306,640h', '306,120', '318,120'])
  // to the rail's edge: the last piece along the bottom shows
  assert.deepEqual(xy(focusPath({ x: 300, y: 100 }, { x: 150, y: 960, edge: true }, 306)), ['300,100', '306,100', '306,960', '150,960'])
})

test('a computer scrolled out of its column is above or below it', () => {
  const col = { top: 100, bottom: 900 }
  assert.equal(offEdge({ top: 400, bottom: 430 }, col), null)
  assert.equal(offEdge({ top: 870, bottom: 900 }, col), 'below')
  assert.equal(offEdge({ top: 40, bottom: 70 }, col), 'above')
})

test('the edge chip names the receiver out of sight, with no words to translate', () => {
  assert.equal(chipText([]), null)
  assert.deepEqual(chipText([{ to: 'L2·W2', edge: 'below' }]), { text: 'L2·W2 ↓', edge: 'below' })
  assert.deepEqual(chipText([{ to: 'L2·W1', edge: 'below' }, { to: 'L2·W2', edge: 'below' }, { to: 'L1', edge: 'above' }]), { text: 'L2·W2 +1 ↓', edge: 'below' })
  assert.deepEqual(chipText([{ to: 'L1', edge: 'above' }]), { text: 'L1 ↑', edge: 'above' })
})
