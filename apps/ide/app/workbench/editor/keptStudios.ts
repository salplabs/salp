import { createEffect, untrack } from '@solidjs/signals'
import type { EditorPaneHandle } from './editorRegistry'

type StudioPane = {
  isShown(): boolean
  /** Whether the editor has loaded. */
  isConnected(): boolean
  handleNow(): Pick<
    EditorPaneHandle,
    'flush' | 'hasPendingEdits' | 'persistTransientState' | 'park'
  > | null
  keep(): boolean
  close(): void
}

/** The shared budget includes renderer allocations and browser-owned view storage. */
const LIMIT = 256 * 1024 * 1024

/**
 * How many studios can be hidden at once. Nearly all have a WebGL context, and with more than 16 of
 * them in a window the browser stops the oldest ones, also those on the screen.
 */
const MOST = 8

/** The picture on the screen and the one that is drawn next. */
const CANVAS_PIXEL = 8
/** An estimate for an element with its styles, layout, listeners and the computations behind it. */
const ELEMENT = 4 * 1024

/** About how many bytes the elements of a view hold. */
export function viewBytes(view: HTMLElement) {
  let bytes = view.getElementsByTagName('*').length * ELEMENT
  for (const canvas of view.getElementsByTagName('canvas'))
    bytes += canvas.width * canvas.height * CANVAS_PIXEL
  return bytes
}

export type KeptStudios = ReturnType<typeof createKeptStudios>

/** The studios of a window that stay built while another tab shows. */
export function createKeptStudios(limit = LIMIT) {
  /** How to close each hidden studio, and its bytes. The one that showed last is at the end. */
  const hidden = new Map<() => void, number>()
  function track({ isShown, isConnected, handleNow, keep, close }: StudioPane) {
    let view: HTMLElement | undefined
    // A studio can finish loading while it is hidden, and is only then as large as it gets.
    const state = () => (isShown() ? 'shown' : isConnected() ? 'hidden' : 'loading')
    createEffect(state, state => {
      // Save while the tab still exists, before focus leaves its fields.
      if (state === 'shown') return () => void untrack(() => handleNow()?.persistTransientState?.())
      const focused = document.activeElement
      if (focused instanceof HTMLElement && view?.contains(focused)) focused.blur()
      const handle = handleNow()
      let active = true
      let evict = !!handle && !untrack(keep)
      let flushing = false
      let retry: ReturnType<typeof setTimeout> | undefined
      const pending = () => untrack(() => handle?.hasPendingEdits?.())
      async function transfer(again = true) {
        if (flushing || !active || retry !== undefined) return
        if (pending()) {
          flushing = true
          try {
            await handle?.flush?.()
          } catch (error) {
            console.error(error)
            if (active && again)
              retry = setTimeout(() => {
                retry = undefined
                void transfer(false)
              }, 250)
            return
          } finally {
            flushing = false
          }
        }
        if (!active || !evict || untrack(isShown) || pending()) return
        active = false
        close()
      }
      // A loading pane can connect while hidden. Eviction shares the handoff started here.
      if (evict || pending()) void transfer()
      // A studio that isn't kept is over every limit, so it is asked again while it can't save.
      const bytes = evict
        ? Infinity
        : (view ? viewBytes(view) : 0) + untrack(() => handle?.park?.() ?? 0)
      const remove = hide(bytes, () => {
        evict = true
        void transfer()
      })
      return () => {
        active = false
        clearTimeout(retry)
        remove()
      }
    })
    return (element: HTMLElement) => void (view = element)
  }

  /**
   * Keeps a studio that holds `bytes` and was just hidden. Closes those that showed longest ago
   * while there are too many or all of them hold too much, and any that is too large on its own,
   * unless it is the only one. Returns what to call when the studio shows again or is gone.
   */
  function hide(bytes: number, close: () => void) {
    hidden.set(close, bytes)
    if (hidden.size > 1) {
      let sum = 0
      let count = 0
      for (const [close, bytes] of [...hidden].reverse()) {
        if (bytes <= limit) {
          sum += bytes
          count++
        }
        if (bytes > limit || sum > limit || count > MOST) close()
      }
    }
    return () => void hidden.delete(close)
  }
  return { track, hide }
}
