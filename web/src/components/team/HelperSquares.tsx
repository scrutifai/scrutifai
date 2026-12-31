// The running subagents of one team computer's agent: a small green square each, at the right edge of its screen.
// Hovering one (or reaching it with the keyboard) says what it does: team.css draws the square's label next to it,
// as plain text. A subagent has no screen of its own.
import { t } from '../../i18n'
import { helperTitle, shownHelpers } from '../../teamHelpers'

export default function HelperSquares({ helpers }: { helpers: unknown }) {
  const list = shownHelpers(helpers)
  if (!list.length) return null
  return (
    <div className="team-helpers">
      {list.map((h) => {
        const title = helperTitle(h, t)
        return <span key={h.n} className="team-helper" role="img" tabIndex={0} aria-label={title} />
      })}
    </div>
  )
}
