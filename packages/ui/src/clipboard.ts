/** Clipboard API with a selection fallback for webviews that do not expose it. */
export async function writeClipboardText(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text)
      return
    } catch {
      // Some webviews expose the API but deny it. Try the user-gesture fallback.
    }
  }
  const active = document.activeElement
  const input = document.createElement('textarea')
  input.value = text
  input.readOnly = true
  input.style.cssText = 'position:fixed;opacity:0;pointer-events:none'
  document.body.appendChild(input)
  try {
    input.focus({ preventScroll: true })
    input.select()
    if (typeof document.execCommand !== 'function' || !document.execCommand('copy')) {
      throw new Error('Clipboard access is unavailable or was denied.')
    }
  } finally {
    input.remove()
    if (active instanceof HTMLElement) active.focus({ preventScroll: true })
  }
}
