import { OPEN_NAV } from '../lib/coreNav.ts'
import type { WebAddon } from './types.ts'

// The add-on the open edition builds with. It brings no code of its own: it lists the open edition's own pages
// (lib/coreNav.ts OPEN_NAV), which the core holds and shows only when the add-on lists them. The app bar's Upgrade
// button leads to More computers, the page that offers ScrutifAI's servers.
const addon: WebAddon = { nav: [...OPEN_NAV], upgrade: { to: '/more-computers' } }
export default addon
