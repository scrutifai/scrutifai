import { useEffect, useState } from 'react'
import { api, type Me } from './api'
import addon, { type Session } from './addon'
import { t } from './i18n'
import { CORE_NAV, isOpenPage } from './lib/coreNav.ts'
import Home from './pages/Home'
import Connect from './pages/Connect'
import Account from './pages/Account'
import Community from './pages/Community'
import MoreComputers from './pages/MoreComputers'
import Programs from './pages/Programs'
import { OPEN_EDITION } from './addon/open.ts'
import { onThisPc } from './ownTools.ts'
import { Frame } from './components/product/Frame'
import { AppNav } from './components/o1/AppNav'
import TeamView from './pages/TeamView'
import Authorize from './pages/Authorize'
import Device from './pages/Device'
import NotFound from './pages/NotFound'
import { ROUTE_EVENT } from './router'

// Renders the caller again when the address changes, so location.pathname stays current.
function useHashChange(): void {
  const [, bump] = useState(0)
  useEffect(() => {
    const on = () => {
      bump((n) => n + 1)
      window.scrollTo(0, 0)
    }
    window.addEventListener(ROUTE_EVENT, on)
    return () => window.removeEventListener(ROUTE_EVENT, on)
  }, [])
}

// The scrutifai.com logo: five fanned browser windows, the front one with a green cursor.
function Window({ color, angle, cursor = false }: { color: string; angle: number; cursor?: boolean }) {
  return (
    <g transform={`rotate(${angle} 100 128)`} color={color}>
      <rect x="66" y="30" width="68" height="62" rx="7" fill="#101927" stroke="currentColor" strokeWidth="5" />
      <path d="M69 47 H131" stroke="currentColor" strokeWidth="4" />
      <circle cx="79" cy="39" r="2.6" fill="currentColor" />
      <circle cx="88" cy="39" r="2.6" fill="currentColor" />
      <circle cx="97" cy="39" r="2.6" fill="currentColor" />
      {cursor && <path transform="translate(92 56)" d="M0 0 L0 20 L5 15 L8 22 L11.5 20.5 L8.5 13.8 L15 13.5 Z" fill="#3FCB94" />}
    </g>
  )
}

function Brand({ to }: { to: string }) {
  return (
    <a href={to} className="brand" aria-label={t('ScrutifAI home')}>
      <svg viewBox="16 22 168 92" aria-hidden="true">
        <Window color="#29477E" angle={-28} />
        <Window color="#29477E" angle={28} />
        <Window color="#3F6FD8" angle={-14} />
        <Window color="#3F6FD8" angle={14} />
        <Window color="#6D9BFF" angle={0} cursor />
      </svg>
      <span className="wordmark">
        Scrutif<b>AI</b>
      </span>
    </a>
  )
}

// GET /me once someone is signed in, handed to the add-on (addon.onMe) and to the app bar (addon.menu). Retried, so
// the add-on still gets it after a blip. Null until it loads.
function useMe(signedIn: boolean): Me | null {
  const [me, setMe] = useState<Me | null>(null)
  useEffect(() => {
    if (!signedIn) return
    let stop = false
    let timer = 0
    const load = (tries: number) => {
      api<Me>('GET', '/me')
        .then((m) => {
          if (stop) return
          setMe(m)
          addon.onMe(m)
        })
        .catch(() => {
          if (!stop && tries < 4) timer = window.setTimeout(() => load(tries + 1), 1000 * tries)
        })
    }
    load(1)
    return () => {
      stop = true
      window.clearTimeout(timer)
    }
  }, [signedIn])
  return me
}

// The app. The Gate (main.tsx) says who is signed in. An empty email is nobody: the core pages show Sign in.
export default function App({ session }: { session: Session }) {
  useHashChange()
  const { email, signOut } = session
  const signedIn = email !== ''
  const me = useMe(signedIn)
  const path = location.pathname

  // An agent team's page (prototype, scripts/team.ps1) fills the whole window: no app bar.
  const teamPage = path.match(/^\/teams\/([0-9a-fA-F-]+)$/)
  if (teamPage && signedIn) return <TeamView key={teamPage[1]} id={teamPage[1]} />

  // Home, Connect, Account and Community: the O1 frame (components/product/Frame.tsx). In the open edition, More
  // computers too, and Programs on the PC that runs ScrutifAI (signed in, at an address on the PC itself). Community
  // is told whether this is that PC: only there it can install.
  const thisPc = onThisPc(OPEN_EDITION, signedIn, location.origin)
  const openPage = isOpenPage(addon, path, thisPc)
  if (openPage || CORE_NAV.some((n) => n.to === path)) {
    return (
      <Frame brand={<Brand to="/" />} path={path} email={email} me={me} signOut={signOut}>
        {openPage ? (
          path === '/programs' ? (
            <Programs />
          ) : (
            <MoreComputers />
          )
        ) : path === '/connect' ? (
          <Connect signedIn={signedIn} />
        ) : path === '/account' && signedIn ? (
          <Account email={email} signOut={signOut} />
        ) : path === '/community' && signedIn ? (
          <Community onThisPc={thisPc} />
        ) : (
          <Home signedIn={signedIn} />
        )}
      </Frame>
    )
  }

  // The add-on's pages are asked for before NotFound. On the core's own pages a signed-out visitor can change the
  // language in the app bar; an add-on's pages place their own switch.
  let page: React.ReactNode
  let languages = true
  if (path === '/authorize') page = <Authorize signedIn={signedIn} />
  else if (path === '/device') page = <Device signedIn={signedIn} />
  else {
    const added = addon.routes(path) ?? null
    languages = added === null
    page = added ?? <NotFound />
  }

  return (
    <div className="app">
      <AppNav brand={<Brand to="/" />} path={path} email={email} me={me} signOut={signOut} languages={languages} />
      <main>{page}</main>
    </div>
  )
}
