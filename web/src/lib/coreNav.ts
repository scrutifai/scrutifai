import type { NavItem, WebAddon } from '../addon/types.ts'

// The core pages in the app bar (App.tsx routes them). Callers translate the labels with t(). Community is in both
// editions: it lists the programs other people made (pages/Community.tsx), and only the open edition installs them.
export const CORE_NAV: readonly NavItem[] = [
  { to: '/', label: 'Home' },
  { to: '/connect', label: 'Connect' },
  { to: '/account', label: 'Account' },
  { to: '/community', label: 'Community' },
]

// Pages only the open edition has. The core holds them, and they show when the add-on lists them: the open
// edition's add-on (addon/none.ts) does, the hosted one does not.
export const OPEN_NAV: readonly NavItem[] = [
  { to: '/more-computers', label: 'More computers' },
  { to: '/programs', label: 'Programs' },
]

// Open-edition pages that only work on the PC that runs ScrutifAI: they ask that PC to do the work (Programs sets up
// the programs of its computers). Opened from anywhere else they are no page and have no entry in the app bar.
export const PC_ONLY: readonly string[] = ['/programs']
const shownHere = (to: string, onThisPc: boolean) => onThisPc || !PC_ONLY.includes(to)

export function isOpenPage(addon: WebAddon, path: string, onThisPc = true): boolean {
  return OPEN_NAV.some((n) => n.to === path) && (addon.nav ?? []).some((n) => n.to === path) && shownHere(path, onThisPc)
}

// The app bar's Upgrade button (components/o1/AppNav.tsx): the page it leads to, or null for no button. The add-on
// names the page (addon.upgrade): without it there is no button. There is none on the page it leads to, and none
// while nobody is signed in: the bar's filled button is then Sign in.
export function upgradeTo(addon: WebAddon, path: string, signedIn = true): string | null {
  const to = addon.upgrade?.to
  return to && signedIn && path !== to ? to : null
}

// The app bar's entries: the core pages, then the add-on's.
export function navItems(addon: WebAddon, onThisPc = true): NavItem[] {
  return [...CORE_NAV, ...(addon.nav ?? []).filter((n) => shownHere(n.to, onThisPc))]
}
