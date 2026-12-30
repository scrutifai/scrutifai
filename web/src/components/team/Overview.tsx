// The Overview of a team with two computers or more. A team with no sub-Leads (at most 4 computers): the Lead's screen
// over its workers' screens, as large as the space allows (.is-few). A tree team's (docs/superpowers/specs/2026-12-19-team-gpu-and-layouts-design.md L15): the Lead's screen on
// top (with its own workers), and one column per sub-Lead under it: the sub-Lead's screen over its workers' screens.
// The experimental third level: under those, one narrow column per group Lead, its screen over its workers' screens,
// one under the other. Clicking a screen focuses it. Screens stream only while on screen.
import { useLayoutEffect, useRef, useState } from 'react'
import { t } from '../../i18n'
import type { TeamMember } from '../../team'
import { groupSize, groups } from '../../teamTree'
import { Tile, computers, groupTask, type TileProps } from './TeamRail'
import '../../teamTree.css'

// The header's Focus/Overview switch, for a team with two computers or more (hasOverview).
export function ViewSwitch({ overview, onChange }: { overview: boolean; onChange: (overview: boolean) => void }) {
  return (
    <span className="team-seg" role="group" aria-label={t('Team view')}>
      <button type="button" aria-pressed={!overview} className={overview ? '' : 'is-on'} onClick={() => onChange(false)}>
        {t('Focus')}
      </button>
      <button type="button" aria-pressed={overview} className={overview ? 'is-on' : ''} onClick={() => onChange(true)}>
        {t('Overview')}
      </button>
    </span>
  )
}

// Zoom for the whole tree: out to see every group at once, in for a close look. Kept between visits. It changes the
// tree's width, not CSS zoom: the live screens (noVNC) size themselves from their on-screen box, and CSS zoom would
// shrink them a second time inside their cards.
const ZOOM_KEY = 'scrutifai_team_zoom'
const ZOOM_MIN = 0.5
const ZOOM_MAX = 1.6

function savedZoom(): number {
  try {
    const v = Number(localStorage.getItem(ZOOM_KEY))
    return v >= ZOOM_MIN && v <= ZOOM_MAX ? v : 1
  } catch {
    return 1
  }
}

export default function Overview({ members, ...tile }: TileProps & { members: TeamMember[] }) {
  const [main, ...subs] = groups(members)
  const [zoom, setZoom] = useState(savedZoom)
  const few = subs.length === 0
  const box = useRef<HTMLElement>(null)
  const tree = useRef<HTMLDivElement>(null)
  const set = (z: number) => {
    const v = Math.round(Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, z)) * 100) / 100
    setZoom(v)
    try {
      localStorage.setItem(ZOOM_KEY, String(v))
    } catch {
      /* private mode: the zoom lasts for this visit only */
    }
  }
  const [base, setBase] = useState(0)
  useLayoutEffect(() => {
    const b = box.current
    if (!b) return
    const measure = () => setBase(b.clientWidth - 8)
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(measure)
    ro.observe(b)
    return () => ro.disconnect()
  }, [])
  // Fit: the largest zoom (up to 100%) that shows the whole tree without scrolling. Height follows width except for the
  // fixed headers and gaps, so it measures again once after the first step.
  const [fitting, setFitting] = useState(0)
  const fit = () => setFitting(2)
  useLayoutEffect(() => {
    if (!fitting) return
    const b = box.current
    const el = tree.current
    if (!b || !el || !el.offsetHeight) return setFitting(0)
    const want = Math.min(1, zoom * ((b.clientHeight - 52) / el.offsetHeight))
    const next = Math.max(ZOOM_MIN, Math.floor(want * 20) / 20)
    setFitting(fitting - 1)
    if (Math.abs(next - zoom) > 0.001) set(next)
  }, [fitting, zoom])
  // The message arrows read screen positions: redraw them after a zoom.
  useLayoutEffect(() => {
    window.dispatchEvent(new Event('resize'))
  }, [zoom])
  return (
    <main ref={box} className="team-main team-overview" aria-label={t('Overview')}>
      <div className="team-zoom" role="group" aria-label={t('Zoom')}>
        <button type="button" onClick={() => set(zoom - 0.1)} disabled={zoom <= ZOOM_MIN} aria-label={t('Zoom out')}>
          −
        </button>
        <button type="button" onClick={() => set(1)} title={t('Actual size')}>
          {Math.round(zoom * 100)}%
        </button>
        <button type="button" onClick={() => set(zoom + 0.1)} disabled={zoom >= ZOOM_MAX} aria-label={t('Zoom in')}>
          +
        </button>
        <button type="button" onClick={fit}>
          {t('Fit')}
        </button>
      </div>
      <div ref={tree} className={`team-overview-tree${few ? ' is-few' : ''}`} style={{ width: base > 0 ? Math.round(base * zoom) : undefined, ['--tz' as string]: zoom }}>
      <div className="team-overview-top">
        {main.lead && <Tile m={main.lead} {...tile} />}
        {main.workers.length > 0 && (
          <div className="team-tree-row" data-count={main.workers.length}>
            {main.workers.map((w) => (
              <Tile key={w.run_id} m={w} small={!few} {...tile} />
            ))}
          </div>
        )}
      </div>
      {!few && (
      <div className="team-overview-cols" style={{ gridTemplateColumns: `repeat(${Math.max(subs.length, 1)}, minmax(0, 1fr))` }}>
        {subs.map((g) => (
          <section key={g.key} className="team-tree-group" aria-label={t('Group {name}', { name: g.key })}>
            <div className="team-tree-head is-static">
              <strong>{g.key}</strong>
              <span className="team-tree-what">{groupTask(g)}</span>
              <span className="team-tree-size">{computers(groupSize(g))}</span>
            </div>
            {g.lead && <Tile m={g.lead} {...tile} />}
            {g.workers.length > 0 && (
              <div className="team-tree-row">
                {g.workers.map((w) => (
                  <Tile key={w.run_id} m={w} small {...tile} />
                ))}
              </div>
            )}
            {(g.groups ?? []).length > 0 && (
              <div className="team-tree-subs" style={{ gridTemplateColumns: `repeat(${(g.groups ?? []).length}, minmax(0, 1fr))` }}>
                {(g.groups ?? []).map((s) => (
                  <section key={s.key} className="team-tree-group team-tree-subgroup" aria-label={t('Group {name}', { name: s.key })}>
                    <div className="team-tree-head is-static" title={groupTask(s)}>
                      <strong>{s.key}</strong>
                    </div>
                    {s.lead && <Tile m={s.lead} small {...tile} />}
                    {s.workers.length > 0 && (
                      <div className="team-tree-stack">
                        {s.workers.map((w) => (
                          <Tile key={w.run_id} m={w} small {...tile} />
                        ))}
                      </div>
                    )}
                  </section>
                ))}
              </div>
            )}
          </section>
        ))}
      </div>
      )}
      </div>
    </main>
  )
}
