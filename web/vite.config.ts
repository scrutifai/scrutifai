import react from '@vitejs/plugin-react'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig, searchForWorkspaceRoot } from 'vite'
import { addonEntry, addonProxy, page } from './addonPath.ts'

const webDir = dirname(fileURLToPath(import.meta.url))
// The web add-on (SCRUTIFAI_WEB_ADDON), or the empty one. The core imports it as `@addon`.
const addon = addonEntry(process.env, webDir)

// The API the dev server forwards to. The local prototype (scripts/proto.ps1) runs its own API on another port.
const target = process.env.SCRUTIFAI_API_TARGET || 'http://localhost:8000'

export default defineConfig({
  plugins: [react()],
  build: { target: 'es2022' },
  resolve: {
    alias: { '@addon': addon, '@core': `${webDir}/src` },
    // One copy of these, whichever folder an add-on imports them from.
    dedupe: ['react', 'react-dom', '@clerk/clerk-react'],
  },
  server: {
    fs: { allow: [searchForWorkspaceRoot(webDir), dirname(addon)] },
    proxy: {
      ...addonProxy(addon, target),
      '/runs': { target, ws: true, bypass: page },
      '/teams': { target, bypass: page },
      '/files': { target, bypass: page },
      '/me': { target, bypass: page },
      // The community list for the Community page (api/routes/community_packs.py). No page: /community is the page.
      '/community-packs': { target },
      // The open edition's requests to the user's own PC (api/routes/local.py). No pages.
      '/local': { target },
      // The open edition's sign-in link and sign-out (api/routes/local_signin.py). Not pages.
      '/auth': { target },
      // The host agents' API (api/hosts.py): a websocket and file transfers, no pages.
      '/hosts': { target, ws: true },
      // OAuth sign-in for MCP clients and the CLI (api/routes/oauth.py), and /mcp itself, so the issuer and the MCP
      // address are this origin as in production. None of these are pages: /authorize and /device are.
      '/oauth': { target },
      '/.well-known': { target },
      '/mcp': { target },
      // The REST API (api/routes/v1.py) on the same origin, as the Connect page's API tab and the SDKs expect.
      '/v1': { target },
    },
  },
})
