import { createEffect, createSignal } from 'solid-js'

/**
 * Wait for the first usable frame, then yield to input before mounting secondary views. With
 * `soon`, what someone just asked for follows in the very next frame.
 */
export function afterFirstPaint(ready: () => boolean, soon = false) {
  const [released, setReleased] = createSignal(false, { ownedWrite: true })
  createEffect(
    () => !released() && ready(),
    waiting => {
      if (!waiting) return
      let idle: number | undefined
      let timer: ReturnType<typeof setTimeout> | undefined
      const release = () => setReleased(true)
      const schedule = () => {
        if (!soon && typeof requestIdleCallback === 'function')
          idle = requestIdleCallback(release, { timeout: 200 })
        else timer = setTimeout(release, 0)
      }
      const frame =
        typeof requestAnimationFrame === 'function' ? requestAnimationFrame(schedule) : undefined
      if (frame === undefined) schedule()
      return () => {
        if (frame !== undefined && typeof cancelAnimationFrame === 'function')
          cancelAnimationFrame(frame)
        if (idle !== undefined && typeof cancelIdleCallback === 'function') cancelIdleCallback(idle)
        if (timer !== undefined) clearTimeout(timer)
      }
    }
  )
  return released
}
