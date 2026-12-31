import { useEffect, useRef, useState } from 'react'
import addon from '../../addon'
import type { Me } from '../../api'
import { t } from '../../i18n'
import { navItems, upgradeTo } from '../../lib/coreNav.ts'
import { OPEN_EDITION } from '../../addon/open.ts'
import { openOnThisPc } from '../../connect.ts'
import type { NavItem } from '../../addon/types.ts'
import { openAuth } from '../../signin'
import { ROUTE_EVENT } from '../../router'
import LanguagePicker from '../LanguagePicker'

// The app bar of every page (visual direction O1 "Clear desk", RECOMMENDATION.md 2.5): logo, the core pages and the
// add-on's (lib/coreNav.ts), and the round account button on the right. The add-on's menu entries go in that button's menu.
// Next to the account button is the filled Upgrade button, when the add-on names where it leads (lib/coreNav.ts upgradeTo).

function isOn(path: string, to: string): boolean {
  return to === '/' ? path === '/' : path === to || path.startsWith(`${to}/`)
}

export function AppNav({
  brand,
  path,
  email,
  me,
  signOut,
  languages = false,
}: {
  brand: React.ReactNode
  path: string
  email: string // '' when nobody is signed in
  me: Me | null // GET /me, null until it loads: the add-on's menu may depend on it
  signOut: () => void
  languages?: boolean // a signed-out visitor gets the language switch next to Sign in (App.tsx: /authorize, /device, 404)
}) {
  const upgrade = upgradeTo(addon, path, email !== '')
  return (
    <header className="o1-nav">
      {brand}
      <nav className="o1-nav-links" aria-label={t('Main')}>
        {navItems(addon, openOnThisPc(OPEN_EDITION, location.origin)).map((n) => {
          const on = isOn(path, n.to)
          return (
            <a key={n.to} href={n.to} className={on ? 'on' : undefined} aria-current={on ? 'page' : undefined}>
              {t(n.label)}
            </a>
          )
        })}
      </nav>
      <div className="o1-nav-end">
        {upgrade && (
          <a href={upgrade} className="o1-btn o1-btn-primary o1-btn-sm o1-nav-upgrade" data-track="Upgrade">
            {t('Upgrade')}
          </a>
        )}
        {email ? (
          <AccountButton email={email} menu={addon.menu(me)} signOut={signOut} on={path === '/account'} />
        ) : (
          <>
            {languages && <LanguagePicker />}
            <button type="button" className="primary" data-track="Top log in" onClick={() => openAuth('/sign-in')}>
              {t('Sign in')}
            </button>
          </>
        )}
      </div>
    </header>
  )
}

// The round account button: the email, Account, tokens, the add-on's entries, and Sign out.
function AccountButton({ email, menu, signOut, on }: { email: string; menu: NavItem[]; signOut: () => void; on: boolean }) {
  const [open, setOpen] = useState(false)
  const box = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => {
      if (!box.current?.contains(e.target as Node)) setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    const close = () => setOpen(false)
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    window.addEventListener(ROUTE_EVENT, close)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
      window.removeEventListener(ROUTE_EVENT, close)
    }
  }, [open])
  return (
    <div className="o1-account" ref={box}>
      <button
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={t('Account')}
        className={on ? 'on' : undefined}
        onClick={() => setOpen((v) => !v)}
      >
        {(email.trim()[0] ?? '?').toUpperCase()}
      </button>
      {open && (
        <div className="o1-account-menu" role="menu">
          <small>{email}</small>
          <a href="/account" role="menuitem">
            {t('Account')}
          </a>
          <a href="/connect#tokens" role="menuitem">
            {t('Tokens and connected tools')}
          </a>
          {menu.map((n) => (
            <a key={n.to} href={n.to} role="menuitem">
              {t(n.label)}
            </a>
          ))}
          <button type="button" role="menuitem" data-track="Sign out" onClick={signOut}>
            {t('Sign out')}
          </button>
        </div>
      )}
    </div>
  )
}
