/* Copy words to the clipboard and say whether it worked.
 *
 * navigator.clipboard exists only on https and localhost pages. On a plain http link (the LAN or a tailnet address)
 * the old way (a hidden textarea and execCommand) still works, but only while the tap that asked is running. So this
 * tries the old way at once when the new one is missing, and resolves false when nothing copied. */

import { useCallback, useEffect, useRef, useState } from 'react'

function fallback(text: string): boolean {
  const area = document.createElement('textarea')
  area.value = text
  area.setAttribute('readonly', '')
  area.setAttribute('aria-hidden', 'true')
  // on screen and unzoomed (iOS ignores an off-screen or tiny field), but invisible and out of the way
  area.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;pointer-events:none;font-size:16px'
  const held = document.activeElement instanceof HTMLElement ? document.activeElement : null
  const was = getSelection()
  const ranges = was ? Array.from({ length: was.rangeCount }, (_, i) => was.getRangeAt(i)) : []
  document.body.append(area)
  area.focus({ preventScroll: true })
  area.select()
  area.setSelectionRange(0, text.length)
  let ok = false
  try {
    ok = document.execCommand('copy')
  } catch {
    ok = false
  }
  area.remove()
  // put back what the person had selected or focused
  if (was) {
    was.removeAllRanges()
    for (const r of ranges) was.addRange(r)
  }
  held?.focus({ preventScroll: true })
  return ok
}

/** true only when the text really reached the clipboard */
export function copyText(text: string): Promise<boolean> {
  if (navigator.clipboard && isSecureContext) {
    return navigator.clipboard.writeText(text).then(
      () => true,
      () => fallback(text),
    )
  }
  return Promise.resolve(fallback(text))
}

export type CopyState = 'idle' | 'copied' | 'failed'

/** a copy button's state: 'copied' or 'failed' for a moment after the tap, never 'copied' unless it worked */
export function useCopy(ms = 1500): [CopyState, (text: string) => void] {
  const [state, setState] = useState<CopyState>('idle')
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  useEffect(() => () => clearTimeout(timer.current), [])
  const copy = useCallback(
    (text: string) => {
      void copyText(text).then((ok) => {
        setState(ok ? 'copied' : 'failed')
        clearTimeout(timer.current)
        timer.current = setTimeout(() => setState('idle'), ms)
      })
    },
    [ms],
  )
  return [state, copy]
}
