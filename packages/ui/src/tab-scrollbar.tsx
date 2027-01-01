import { onSettled } from 'solid-js'
import { tabStyles as t } from './tabs.styles'

const SHORTEST_THUMB_PX = 24
/** Keeps the thumb out of the round corners of the panel. */
const INSET_PX = 8
/** How long it stays after the last scroll step. */
const LINGER_MS = 800

/**
 * Shows how far the list before it is scrolled, above its tabs, while the pointer is over the strip
 * or the list scrolls. It watches the list only as long as it shows. Screen readers don't need it,
 * because the tabs have their own keys.
 */
export function TabScrollbar() {
  let bar!: HTMLDivElement
  let thumb!: HTMLDivElement
  onSettled(() => {
    const list = bar.previousElementSibling
    if (list instanceof HTMLElement && typeof ResizeObserver !== 'undefined')
      return connect(list, bar, thumb)
  })
  return (
    <div ref={bar} class={t.scrollbar} aria-hidden="true" data-slot="tab-scrollbar" hidden>
      <div ref={thumb} class={t.scrollbarThumb} />
    </div>
  )
}

function connect(list: HTMLElement, bar: HTMLElement, thumb: HTMLElement) {
  const strip = bar.parentElement!
  // Where the browser moves the thumb by itself, scrolling needs no script for it.
  const timeline =
    typeof ScrollTimeline === 'undefined'
      ? undefined
      : new ScrollTimeline({ source: list, axis: 'x' })
  let animation: Animation | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let isWatching = false
  let isHovered = false
  let isDragged = false
  /** How far the list and the thumb can move. Negative from right to left, as `scrollLeft` is. */
  let range = 0
  let travel = 0
  let length = 0

  const place = () => {
    if (!timeline) thumb.style.transform = `translateX(${(list.scrollLeft / range) * travel}px)`
  }
  const measure = () => {
    const { clientWidth, scrollWidth, offsetLeft } = list
    const track = clientWidth - 2 * INSET_PX
    bar.hidden = scrollWidth <= clientWidth + 1 || track <= SHORTEST_THUMB_PX
    if (bar.hidden) return
    const direction = getComputedStyle(list).direction === 'rtl' ? -1 : 1
    length = Math.max(SHORTEST_THUMB_PX, (clientWidth / scrollWidth) * track)
    range = direction * (scrollWidth - clientWidth)
    travel = direction * (track - length)
    bar.style.left = `${offsetLeft + INSET_PX}px`
    bar.style.width = `${track}px`
    thumb.style.width = `${length}px`
    animation?.cancel()
    animation =
      timeline &&
      thumb.animate({ transform: ['none', `translateX(${travel}px)`] }, { timeline, fill: 'both' })
    place()
    bar.dataset.shown = ''
  }
  // It answers after the layout of the frame, also for the first time, so measuring forces none.
  const size = new ResizeObserver(measure)
  const content = new MutationObserver(() => {
    size.disconnect()
    size.observe(list)
  })
  const show = () => {
    clearTimeout(timer)
    if (isWatching) return
    isWatching = true
    size.observe(list)
    content.observe(list, { childList: true, characterData: true, subtree: true })
  }
  const hide = () => {
    isWatching = false
    size.disconnect()
    content.disconnect()
    delete bar.dataset.shown
  }
  const hideSoon = () => {
    clearTimeout(timer)
    if (!isHovered && !isDragged) timer = setTimeout(hide, LINGER_MS)
  }

  const listeners = new AbortController()
  const { signal } = listeners
  const onScroll = () => {
    show()
    hideSoon()
    if (!bar.hidden) place()
  }
  list.addEventListener('scroll', onScroll, { passive: true, signal })
  strip.addEventListener(
    'pointerenter',
    () => {
      isHovered = true
      show()
    },
    { signal }
  )
  strip.addEventListener(
    'pointerleave',
    () => {
      isHovered = false
      hideSoon()
    },
    { signal }
  )

  let moveTo: ((x: number) => void) | undefined
  bar.addEventListener(
    'pointerdown',
    event => {
      if (event.button !== 0) return
      const { left, right } = bar.getBoundingClientRect()
      const start = travel < 0 ? right : left
      const thumbAt = (list.scrollLeft / range) * travel
      const pressed = event.clientX - start - thumbAt
      const middle = (Math.sign(travel) * length) / 2
      // Beside the thumb, its middle comes to the pointer.
      const held = Math.abs(pressed - middle) <= length / 2 ? pressed : middle
      moveTo = x => {
        list.scrollLeft = ((x - start - held) / travel) * range
      }
      moveTo(event.clientX)
      isDragged = true
      bar.setPointerCapture?.(event.pointerId)
    },
    { signal }
  )
  bar.addEventListener('pointermove', event => moveTo?.(event.clientX), { signal })
  bar.addEventListener(
    'lostpointercapture',
    () => {
      moveTo = undefined
      isDragged = false
      hideSoon()
    },
    { signal }
  )
  // As with any scrollbar, the focus stays where it is.
  bar.addEventListener(
    'mousedown',
    event => {
      event.preventDefault()
      event.stopPropagation()
    },
    { signal }
  )
  // It lies above the list and not in it, so the browser would scroll nothing here.
  bar.addEventListener('wheel', event => list.scrollBy({ left: event.deltaX }), {
    passive: true,
    signal
  })
  return () => {
    clearTimeout(timer)
    hide()
    animation?.cancel()
    listeners.abort()
  }
}
