import { useEffect, useRef, useState } from 'react'
import RFB from '@novnc/novnc'
import { wsUrl } from '../api'
import { t } from '../i18n'
import type { LiveState } from '../medallion/types.ts'

// Wait before each retry: 1, 2, 4, 8 seconds, then every 10 seconds.
const RETRY_DELAYS = [1000, 2000, 4000, 8000]
const RETRY_EVERY = 10000
// Stop retrying after this long without a successful connect.
const GIVE_UP_AFTER = 120000

export default function LiveView({
  runId,
  path = 'live',
  active,
  interactive,
  notice,
  onState,
  zoom = false,
  move = false,
  onRfb,
}: {
  runId: string
  path?: 'live' | 'login/live' // the agent's desktop, or the owner's private login window
  active: boolean
  interactive: boolean
  notice?: string
  onState?: (s: LiveState) => void
  zoom?: boolean // show the desktop at full size, clipped to the box, instead of shrunk to fit
  move?: boolean // while zoomed: dragging moves the picture instead of clicking
  onRfb?: (rfb: RFB | null) => void // the connection, for sending keys from the phone keyboard
}) {
  const box = useRef<HTMLDivElement>(null)
  const rfb = useRef<RFB | null>(null)
  const interactiveRef = useRef(interactive)
  interactiveRef.current = interactive
  const viewRef = useRef({ zoom, move })
  viewRef.current = { zoom, move }
  const onRfbRef = useRef(onRfb)
  onRfbRef.current = onRfb
  const [state, setState] = useState<LiveState>('connecting')
  // Report every state change. The callback goes through a ref so a new parent callback never reconnects.
  const onStateRef = useRef(onState)
  onStateRef.current = onState
  useEffect(() => {
    onStateRef.current?.(state)
  }, [state])
  // Bumped by the Reconnect button to start the retry cycle again.
  const [cycle, setCycle] = useState(0)

  // Reconnect only when the run or active flag changes, not when interactive changes.
  useEffect(() => {
    if (!active || !box.current) return
    setState('connecting')
    let cancelled = false
    let timer: number | undefined
    let r: RFB | null = null
    let failures = 0
    let firstFailure = 0

    const failed = () => {
      if (cancelled) return
      const now = Date.now()
      if (!firstFailure) firstFailure = now
      if (now - firstFailure >= GIVE_UP_AFTER) {
        setState('lost')
        return
      }
      setState('reconnecting')
      const delay = RETRY_DELAYS[failures] ?? RETRY_EVERY
      failures += 1
      timer = window.setTimeout(connect, delay)
    }

    const connect = () => {
      wsUrl(`/runs/${runId}/${path}`).then(
        (url) => {
          if (cancelled || !box.current) return
          // Drop any canvas left behind by the previous connection.
          box.current.replaceChildren()
          try {
            r = new RFB(box.current, url, { wsProtocols: ['binary'] })
          } catch {
            failed()
            return
          }
          r.scaleViewport = !viewRef.current.zoom
          r.clipViewport = viewRef.current.zoom
          r.dragViewport = viewRef.current.zoom && viewRef.current.move
          r.resizeSession = false
          r.viewOnly = !interactiveRef.current
          r.addEventListener('connect', () => {
            failures = 0
            firstFailure = 0
            setState('connected')
          })
          r.addEventListener('disconnect', failed)
          rfb.current = r
          onRfbRef.current?.(r)
        },
        failed,
      )
    }
    connect()

    return () => {
      cancelled = true
      window.clearTimeout(timer)
      rfb.current = null
      onRfbRef.current?.(null)
      try {
        r?.disconnect()
      } catch {
        /* already closed */
      }
    }
  }, [runId, path, active, cycle])

  useEffect(() => {
    if (rfb.current) rfb.current.viewOnly = !interactive
  }, [interactive])

  useEffect(() => {
    const r = rfb.current
    if (!r) return
    r.scaleViewport = !zoom
    r.clipViewport = zoom
    r.dragViewport = zoom && move
  }, [zoom, move])

  return (
    <div className="live">
      {/* Look-only: touches go to the page. Otherwise noVNC draws its phone cursor where the finger was, fixed on
          the screen, so it slides over the page as the page scrolls. */}
      <div ref={box} className={`live-box${interactive ? '' : ' look-only'}`} />
      {!active ? (
        <div className="live-note">{t('Live view is off while the run is not active')}</div>
      ) : notice ? (
        <div className="live-note">{notice}</div>
      ) : state === 'lost' ? (
        <div className="live-note">
          {t('Live view lost')} <button onClick={() => setCycle((c) => c + 1)}>{t('Reconnect')}</button>
        </div>
      ) : state !== 'connected' ? (
        <div className="live-note">{state === 'reconnecting' ? t('Reconnecting') : t('connecting')}</div>
      ) : null}
    </div>
  )
}
