import type { ComponentType, ReactNode } from 'react'
import type { Me } from '../api.ts'

export type Session = { email: string; signOut: () => void; manageAccount?: () => void }
export type NavItem = { to: string; label: string }

// What a web add-on may contribute. Every slot is optional, so the empty add-on is `{}`.
export interface WebAddon {
  boot?: () => void                                         // before the first render
  Gate?: ComponentType<{ children: (s: Session) => ReactNode }>  // sign-in; default: the core's (main.tsx)
  routes?: (path: string) => ReactNode | null               // asked before NotFound
  nav?: NavItem[]                                           // extra AppNav entries
  menu?: NavItem[] | ((me: Me | null) => NavItem[])         // extra account-menu entries, or a function of GET /me
  HomeAside?: ComponentType                                 // the right column of Home
  AccountExtra?: ComponentType                              // below the core Account page
  onMe?: (me: Me) => void                                   // after GET /me
  upgrade?: { to: string }                                  // the app bar's Upgrade button leads here; absent: no button
}
