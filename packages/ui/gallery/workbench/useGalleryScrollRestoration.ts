import { onSettled } from 'solid-js'

type PersistentStorage = Pick<Storage, 'getItem' | 'setItem'>

type Position = { x: number; y: number }
const KEY = 'salp-component-workbench-scroll:v1:'
function sessionStorage(): PersistentStorage | null {
  try {
    return window.sessionStorage
  } catch {
    return null
  }
}
function checkpoint(storage: PersistentStorage | null, key: string): Position | null {
  try {
    const value: unknown = JSON.parse(storage?.getItem(key) ?? 'null')
    if (!value || typeof value !== 'object') return null
    const { x, y } = value as Partial<Position>
    return typeof x === 'number' &&
      Number.isFinite(x) &&
      x >= 0 &&
      x <= 1e7 &&
      typeof y === 'number' &&
      Number.isFinite(y) &&
      y >= 0 &&
      y <= 1e7
      ? { x, y }
      : null
  } catch {
    return null
  }
}

/** Only the asynchronously mounted component gallery owns this page checkpoint. */
export function useGalleryScrollRestoration() {
  onSettled(() => {
    const storage = sessionStorage()
    const key = `${KEY}${location.pathname}${location.search}`
    const saved = checkpoint(storage, key)
    let restoring = saved !== null
    let disposed = false
    let frame: number | undefined
    let attempts = 0
    let last: Position | undefined
    const position = (): Position => ({ x: window.scrollX, y: window.scrollY })
    const save = (value = position()) => {
      if (disposed || restoring) return
      last = value
      try {
        storage?.setItem(key, JSON.stringify(value))
      } catch {
        /* Storage can be denied or full. */
      }
    }
    const cancelFrame = () => {
      if (frame !== undefined) window.cancelAnimationFrame(frame)
      frame = undefined
    }
    const queueSave = () => {
      if (disposed || restoring || frame !== undefined) return
      frame = window.requestAnimationFrame(() => {
        frame = undefined
        save()
      })
    }
    const cancelRestore = () => {
      if (!restoring) return
      restoring = false
      cancelFrame()
      queueSave()
    }
    const restore = () => {
      frame = undefined
      if (disposed || !restoring || !saved) return
      const page = document.scrollingElement ?? document.documentElement
      const maxY = Math.max(0, page.scrollHeight - page.clientHeight)
      const maxX = Math.max(0, page.scrollWidth - page.clientWidth)
      // Give async layout a bounded opportunity to grow before clamping a
      // checkpoint from an older/taller gallery. Nothing fights user input.
      if ((attempts++ === 0 || saved.y > maxY + 1 || saved.x > maxX + 1) && attempts < 60) {
        frame = window.requestAnimationFrame(restore)
        return
      }
      const target = { x: Math.min(saved.x, maxX), y: Math.min(saved.y, maxY) }
      if (Math.abs(window.scrollX - target.x) > 1 || Math.abs(window.scrollY - target.y) > 1) {
        window.scrollTo({ left: target.x, top: target.y, behavior: 'instant' })
      }
      restoring = false
      save()
    }
    const pagehide = () => save()
    const inputEvents = ['pointerdown', 'keydown', 'wheel', 'touchstart'] as const
    window.addEventListener('scroll', queueSave, { passive: true })
    window.addEventListener('pagehide', pagehide)
    for (const event of inputEvents)
      window.addEventListener(event, cancelRestore, { capture: true, passive: true })
    if (saved) {
      void Promise.resolve(document.fonts?.ready).then(() => {
        if (!disposed && restoring) frame = window.requestAnimationFrame(restore)
      })
    }
    return () => {
      // A presentation teardown may already have shortened the document. Keep
      // the last observed checkpoint instead of recording its resulting zero.
      if (last) save(last)
      disposed = true
      cancelFrame()
      window.removeEventListener('scroll', queueSave)
      window.removeEventListener('pagehide', pagehide)
      for (const event of inputEvents) window.removeEventListener(event, cancelRestore, true)
    }
  })
}
