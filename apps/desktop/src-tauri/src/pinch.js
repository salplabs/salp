// Runs in the Windows app before the page does. WebView2 only tells a page about a pinch on a
// touchpad if it may zoom, and it would then zoom the whole app. The page still gets every event.
{
  const isZoom = event =>
    event.ctrlKey && !event.altKey && (event.type === 'wheel' || /^[-+=_0]$/.test(event.key))
  const keep = event => {
    if (isZoom(event)) event.preventDefault()
  }
  addEventListener('wheel', keep, { capture: true, passive: false })
  // Shortcuts skip a key that somebody else has handled, so this has to come after all of them.
  addEventListener(
    'keydown',
    event => {
      removeEventListener('keydown', keep)
      if (isZoom(event)) addEventListener('keydown', keep)
    },
    true
  )
  // The same for two fingers on a touchscreen.
  addEventListener('DOMContentLoaded', () => {
    document.documentElement.style.touchAction = 'pan-x pan-y'
  })
}
