import addon from '../../addon'
import { OPEN_EDITION } from '../../addon/open.ts'
import { openOnThisPc } from '../../connect.ts'
import { t } from '../../i18n'
import { navItems } from '../../lib/coreNav.ts'

// The app's pages in the team page's own bar: the same list as the app bar (components/o1/AppNav.tsx). The team page
// fills the window and has no app bar, so without these only the logo led anywhere, and only to Home. A window too
// narrow for the row (o1.css: 1500px and under) shows the same list in a menu.
export function TeamNav() {
  const links = navItems(addon, openOnThisPc(OPEN_EDITION, location.origin)).map((n) => (
    <a key={n.to} href={n.to}>
      {t(n.label)}
    </a>
  ))
  return (
    <>
      <nav className="team-nav" aria-label={t('Main')}>
        {links}
      </nav>
      <details className="team-nav-menu">
        <summary aria-label={t('Main')}>
          <svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true">
            <path d="M3 5h14M3 10h14M3 15h14" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
          </svg>
        </summary>
        <nav aria-label={t('Main')}>{links}</nav>
      </details>
    </>
  )
}
