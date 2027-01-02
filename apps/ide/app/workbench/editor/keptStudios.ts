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
  // Only clean panes compete for space. A slow flush keeps the original hide order.
  type Entry = { order: number; bytes: number; evict(): void }
  const cache: Entry[] = []
  const waiting = new Set<() => void>()
  let order = 0

  function cachePane(entry: Entry) {
    if (entry.bytes > limit) return entry.evict()
    const index = cache.findIndex(other => other.order < entry.order)
    cache.splice(index < 0 ? cache.length : index, 0, entry)
    let bytes = 0
    for (let i = 0; i < cache.length; i++) {
      bytes += cache[i]!.bytes
      if (i === MOST || bytes > limit) {
        for (const other of cache.splice(i)) other.evict()
        break
      }
    }
  }

  function track({ isShown, isConnected, handleNow, keep, close }: StudioPane) {
    let view: HTMLElement | undefined
    // Recount renderer allocations if a pane finishes loading while hidden.
    const state = () => (isShown() ? 'shown' : isConnected() ? 'hidden' : 'loading')
    createEffect(state, state => {
      if (state === 'shown') return () => void untrack(() => handleNow()?.persistTransientState?.())
      const focused = document.activeElement
      if (focused instanceof HTMLElement && view?.contains(focused)) focused.blur()
      for (const retry of [...waiting]) retry()

      const handle = handleNow()
      const pending = () => untrack(() => handle?.hasPendingEdits?.())
      let active = true
      let retry: ReturnType<typeof setTimeout> | undefined
      let closing = !!handle && !untrack(keep)
      const entry = {
        order: ++order,
        bytes: closing ? 0 : (view ? viewBytes(view) : 0) + untrack(() => handle?.park?.() ?? 0),
        evict() {
          closing = true
          if (pending()) void transfer()
          else if (active && !untrack(isShown)) close()
        }
      }

      async function transfer(again = true) {
        waiting.delete(transfer)
        if (!active || untrack(isShown)) return
        if (pending()) {
          try {
            await handle?.flush?.()
          } catch (error) {
            console.error(error)
            if (!active) return
            if (again) retry = setTimeout(() => void transfer(false), 250)
            else waiting.add(transfer)
            return
          }
        }
        if (!active || untrack(isShown)) return
        if (pending()) waiting.add(transfer)
        else if (closing) close()
        else cachePane(entry)
      }
      if (pending()) void transfer()
      else if (closing) close()
      else cachePane(entry)
      return () => {
        active = false
        clearTimeout(retry)
        waiting.delete(transfer)
        const index = cache.indexOf(entry)
        if (index >= 0) cache.splice(index, 1)
      }
    })
    return (element: HTMLElement) => void (view = element)
  }
  return { track }
}
