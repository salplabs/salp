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

  // On a touchscreen, only this keeps two fingers from zooming the app. The browser then no longer
  // scrolls with several fingers either, so the rest of this file does.
  addEventListener('DOMContentLoaded', () => {
    document.documentElement.style.touchAction = 'pan-x pan-y'
  })

  /** CSS pixels that two fingers move before they scroll, so that a pinch does not. */
  const SLOP = 10
  /** Part of the speed that is left after a millisecond without fingers. */
  const FRICTION = 0.997
  /** Two fingers that rested this long before they were lifted do not make it go on. */
  const REST_MS = 50

  /** The fingers on the screen that the browser does not scroll with, and what is under them. */
  const fingers = new Map()
  /** From the element under the fingers outwards, or nothing with fewer than two of them. */
  let path
  let box
  let x = 0
  let y = 0
  let time = 0
  let speedX = 0
  let speedY = 0
  let frame = 0

  const canScroll = (element, dx, dy) => {
    const { overflowX, overflowY } = getComputedStyle(element)
    const { scrollLeft, scrollTop } = element
    return Math.abs(dx) > Math.abs(dy)
      ? /auto|scroll/.test(overflowX) &&
          (dx < 0 ? scrollLeft > 0 : scrollLeft + element.clientWidth < element.scrollWidth - 1)
      : /auto|scroll/.test(overflowY) &&
          (dy < 0 ? scrollTop > 0 : scrollTop + element.clientHeight < element.scrollHeight - 1)
  }

  const boxFor = (dx, dy) => {
    for (const element of path) {
      if (!(element instanceof Element)) continue
      // A canvas does something of its own with two fingers.
      if (getComputedStyle(element).touchAction === 'none') return
      if (canScroll(element, dx, dy)) return element
    }
  }

  const scroll = (dx, dy) => box.scrollBy({ left: dx, top: dy, behavior: 'instant' })

  /** As when the browser scrolls: whatever the fingers had begun to drag or press is called off. */
  const callOff = () => {
    for (const [pointerId, finger] of fingers) {
      if (finger.isOff) continue
      finger.target.dispatchEvent(
        new PointerEvent('pointercancel', {
          pointerId,
          pointerType: 'touch',
          bubbles: true,
          composed: true
        })
      )
      finger.isOff = true
    }
  }

  addEventListener(
    'pointerdown',
    event => {
      if (event.pointerType === 'touch')
        fingers.set(event.pointerId, { target: event.composedPath()[0], isOff: false })
    },
    true
  )
  for (const type of ['pointermove', 'pointerup', 'pointercancel'])
    addEventListener(
      type,
      event => {
        if (!event.isTrusted) return
        if (fingers.get(event.pointerId)?.isOff) event.stopImmediatePropagation()
        if (type !== 'pointermove') fingers.delete(event.pointerId)
      },
      true
    )

  /** The middle of all fingers. */
  const read = ({ touches }) => {
    let sumX = 0
    let sumY = 0
    for (const { clientX, clientY } of touches) {
      sumX += clientX
      sumY += clientY
    }
    return [sumX / touches.length, sumY / touches.length]
  }

  const glide = now => {
    const passed = Math.min(now - time, 32)
    time = now
    scroll(-speedX * passed, -speedY * passed)
    speedX *= FRICTION ** passed
    speedY *= FRICTION ** passed
    frame = Math.hypot(speedX, speedY) > 0.02 ? requestAnimationFrame(glide) : 0
  }

  addEventListener(
    'touchstart',
    event => {
      cancelAnimationFrame(frame)
      path = box = undefined
      // A finger that scrolls already is not in the list, and goes on when another one joins it.
      if (event.touches.length < 2 || event.touches.length !== fingers.size) return
      path = event.composedPath()
      speedX = speedY = 0
      ;[x, y] = read(event)
    },
    { capture: true, passive: true }
  )
  addEventListener(
    'touchmove',
    event => {
      if (!path) return
      const [nextX, nextY] = read(event)
      const dx = nextX - x
      const dy = nextY - y
      if (!box) {
        if (Math.hypot(dx, dy) < SLOP) return
        box = boxFor(-dx, -dy)
        if (!box) return (path = undefined)
        callOff()
      } else {
        const passed = Math.max(event.timeStamp - time, 1)
        speedX = speedX * 0.4 + (dx / passed) * 0.6
        speedY = speedY * 0.4 + (dy / passed) * 0.6
        scroll(-dx, -dy)
      }
      time = event.timeStamp
      x = nextX
      y = nextY
    },
    { capture: true, passive: true }
  )
  const onLift = event => {
    if (box && event.type === 'touchend' && event.timeStamp - time < REST_MS) {
      time = performance.now()
      frame = requestAnimationFrame(glide)
    }
    path = undefined
  }
  addEventListener('touchend', onLift, { capture: true, passive: true })
  addEventListener('touchcancel', onLift, { capture: true, passive: true })
}
