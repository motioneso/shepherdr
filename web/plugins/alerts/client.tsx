import { useEffect, useState } from 'react'
import { definePlugin, openLink, setPushEndpoint, useSnap, useStore, visibleChats } from '@client/kernel.ts'
import { keptTags, waiting } from '@shared/alerts.ts'
import { openCount } from '@shared/inbox.ts'
import { Toasts } from './toasts.tsx'

/** Ask this device for push alerts (the app must be installed to the home screen on an iPhone). */
export async function subscribePush(): Promise<string> {
  if (!isSecureContext) return 'Alerts need the secure tailnet link. The home network link is plain http, where browsers give no push alerts.'
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) return 'This browser has no push alerts. On an iPhone, add Bellwethr to the home screen first.'
  const reg = await navigator.serviceWorker.register('sw.js')
  const perm = await Notification.requestPermission()
  if (perm !== 'granted') return 'Alerts are off for this device.'
  const { key } = await fetch('api/push/key').then((r) => r.json())
  const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key })
  await fetch('api/push/subscribe', { method: 'POST', headers: { 'content-type': 'application/json', 'x-shepherdr': '1' }, body: JSON.stringify({ sub, device: navigator.userAgent }) })
  setPushEndpoint(sub.endpoint)
  return 'Alerts are on for this device.'
}

const TITLE = 'Bellwethr'

let plainIcon: string | null = null
let dottedIcon: string | null = null

/** the tab's icon with a red dot while something waits on the person, the plain icon when nothing does */
export function markIcon(on: boolean) {
  const link = document.querySelector<HTMLLinkElement>('link[rel="icon"]')
  if (!link) return
  plainIcon ??= link.href
  const plain = plainIcon
  if (!on) {
    if (link.href !== plain) {
      link.type = 'image/svg+xml'
      link.href = plain
    }
    return
  }
  if (dottedIcon) {
    link.type = 'image/png'
    link.href = dottedIcon
    return
  }
  try {
    const img = new Image()
    img.onload = () => {
      const c = document.createElement('canvas')
      c.width = c.height = 64
      const g = c.getContext('2d')
      if (!g) return
      g.drawImage(img, 0, 0, 64, 64)
      g.fillStyle = '#ef4444'
      g.beginPath()
      g.arc(48, 16, 14, 0, Math.PI * 2)
      g.fill()
      dottedIcon = c.toDataURL('image/png')
      // the count may have dropped to zero while the icon loaded
      if (document.title.startsWith('(')) {
        link.type = 'image/png'
        link.href = dottedIcon
      }
    }
    img.src = plain
  } catch {
    // no canvas here: the title count and the app badge still show
  }
}

/** the app icon's count (Badging API: iPhone, Mac, Windows, ChromeOS) and, where there is no icon to mark (Linux), the
 *  window's title: "(3) Shepherdr" */
export function showCount(n: number) {
  document.title = n > 0 ? `(${n}) ${TITLE}` : TITLE
  markIcon(n > 0)
  const nav = navigator as Navigator & { setAppBadge?: (n: number) => Promise<void>; clearAppBadge?: () => Promise<void> }
  ;(n > 0 ? nav.setAppBadge?.(n) : nav.clearAppBadge?.())?.catch(() => undefined)
}

/** close the alerts about what no longer waits on you, or is on screen now (you opened its card) */
async function tidy(keep: string[]) {
  const reg = await navigator.serviceWorker?.getRegistration()
  for (const n of (await reg?.getNotifications()) ?? []) if (n.data?.waits && !keep.includes(n.tag)) n.close()
}

/** keeps the icon's count and the alerts left in step with what waits on you, while the app is open */
function Keeper() {
  const snap = useSnap()
  const ui = useStore((s) => s.ui)
  const [visible, setVisible] = useState(document.visibilityState === 'visible')
  useEffect(() => {
    const on = () => setVisible(document.visibilityState === 'visible')
    document.addEventListener('visibilitychange', on)
    return () => document.removeEventListener('visibilitychange', on)
  }, [])
  // what waits on the person: agents that need them plus open Inbox cards (each counted once, as the window counts them)
  const count = snap ? waiting(snap).count + openCount(snap.inbox?.cards ?? []) : 0
  const keep = snap && visible ? keptTags(snap, visibleChats(ui, snap)).join('\n') : null
  // in the background too (the Linux title, the Dock), and again on coming back on screen: an alert meanwhile set the
  // icon's count from the service worker
  useEffect(() => {
    if (snap) showCount(count)
  }, [count, !!snap, visible])
  useEffect(() => {
    if (keep !== null) tidy(keep ? keep.split('\n') : []).catch(() => undefined)
  }, [keep])
  return null
}

export default definePlugin({
  name: 'alerts',
  setup(reg) {
    reg.settingActions.alerts = subscribePush
    // the window's toasts while the app is on screen (push alerts while it isn't)
    reg.overlays.push(Keeper, Toasts)
    if (!('serviceWorker' in navigator)) return
    navigator.serviceWorker
      .register('sw.js')
      // tell the server which push subscription is this screen, so it sends none while the app is on screen
      .then((r) => r.pushManager?.getSubscription())
      .then((s) => s && setPushEndpoint(s.endpoint))
      .catch(() => undefined)
    // a tap on an alert while the app is open: straight to its card, without reloading
    navigator.serviceWorker.addEventListener('message', (e) => {
      if (e.data?.type === 'open' && typeof e.data.url === 'string') openLink(e.data.url)
    })
  },
})
