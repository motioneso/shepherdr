// Copying words to the clipboard on any link: the tailnet's https one, and the home network's plain http one, where
// the browser has no clipboard API.

/** copy words: the clipboard where the page may use it, the old way on a plain http link */
export function copyText(text: string) {
  if (navigator.clipboard && isSecureContext) return navigator.clipboard.writeText(text).catch(() => fallback(text))
  fallback(text)
  return Promise.resolve()
}

function fallback(text: string) {
  const area = document.createElement('textarea')
  area.value = text
  area.setAttribute('readonly', '')
  area.style.cssText = 'position:fixed;opacity:0;pointer-events:none'
  document.body.append(area)
  area.select()
  try {
    document.execCommand('copy')
  } finally {
    area.remove()
  }
}
