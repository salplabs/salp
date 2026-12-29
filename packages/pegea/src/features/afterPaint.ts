/** Reserve space now, defer optional content until after the first frame. */
export function afterPaint(start: () => () => void) {
  let stop: (() => void) | undefined
  let idle = 0
  const attach = () => {
    stop = start()
  }
  let frame = requestAnimationFrame(() => {
    frame = requestAnimationFrame(() => {
      idle =
        typeof requestIdleCallback === 'function'
          ? requestIdleCallback(attach, { timeout: 150 })
          : window.setTimeout(attach, 0)
    })
  })
  return () => {
    cancelAnimationFrame(frame)
    if (typeof cancelIdleCallback === 'function') cancelIdleCallback(idle)
    else clearTimeout(idle)
    stop?.()
  }
}

/** Called before measuring the first frame, so the GPU surface only sizes once. */
export function reserveOverview(parent: HTMLElement, mode: string) {
  parent.style.setProperty(
    '--salp-code-width',
    mode === 'map' ? 'calc(100% - 89px)' : mode === 'marks' ? 'calc(100% - 9px)' : ''
  )
}
