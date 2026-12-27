import { createMemo, createSignal, onCleanup, runWithOwner } from '@solidjs/signals'
import { browserStorage, readStored, writeStored } from '~/utils/persistentStorage'

/**
 * Vertical height resize for bottom IDE panels.
 * Dragging below `collapseThreshold` collapses the panel.
 */
export function useVerticalPanelSize(options: {
  storageKey: string
  defaultSize: number
  minSize: number
  maxSize: number
  collapseThreshold?: number
  openStorageKey?: string
  defaultOpen?: boolean
}) {
  const collapseThreshold = options.collapseThreshold ?? Math.max(48, options.minSize)
  const storage = browserStorage()
  const raw = readStored(storage, options.storageKey)
  const parsed = raw ? Number(raw) : NaN
  const initial = Number.isFinite(parsed)
    ? Math.min(options.maxSize, Math.max(options.minSize, parsed))
    : options.defaultSize
  const openRaw = options.openStorageKey ? readStored(storage, options.openStorageKey) : null
  const current = {
    size: initial,
    open: openRaw === '0' || openRaw === 'false' ? false : (options.defaultOpen ?? true),
    lastOpenSize: initial
  }
  const [read, publish] = createSignal({ ...current })
  const size = createMemo(() => read().size),
    open = createMemo(() => read().open)
  function commit() {
    writeStored(storage, options.storageKey, String(current.size))
    if (options.openStorageKey)
      writeStored(storage, options.openStorageKey, current.open ? '1' : '0')
    runWithOwner(null, () => publish({ ...current }))
  }
  let stopResize: (() => void) | undefined
  onCleanup(() => stopResize?.())

  function collapse() {
    if (current.open) {
      current.lastOpenSize = current.size
    }
    current.open = false
    commit()
  }

  function expand() {
    current.open = true
    if (current.size < options.minSize) {
      current.size = current.lastOpenSize || options.defaultSize
    }
    commit()
  }

  function toggle() {
    if (current.open) {
      collapse()
    } else {
      expand()
    }
  }

  function startResize(event: MouseEvent | TouchEvent, handleEl?: HTMLElement | null) {
    stopResize?.()
    event.preventDefault()
    event.stopPropagation()

    const startY = 'touches' in event ? event.touches[0]?.clientY : event.clientY
    if (startY == null) {
      return
    }

    if (!current.open) {
      expand()
    }

    const startSize = current.size
    const onMove = (moveEvent: MouseEvent | TouchEvent) => {
      const clientY = 'touches' in moveEvent ? moveEvent.touches[0]?.clientY : moveEvent.clientY
      if (clientY == null) {
        return
      }
      // Dragging the top edge of the bottom panel: move up => taller panel.
      const next = startSize + (startY - clientY)
      if (next < collapseThreshold) {
        collapse()
        return
      }
      current.open = true
      current.size = Math.min(options.maxSize, Math.max(options.minSize, next))
      current.lastOpenSize = current.size
      commit()
    }
    const onUp = () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      window.removeEventListener('touchmove', onMove)
      window.removeEventListener('touchend', onUp)
      handleEl?.removeAttribute('data-dragging')
      if (stopResize === onUp) stopResize = undefined
    }

    stopResize = onUp
    handleEl?.setAttribute('data-dragging', 'true')
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    window.addEventListener('touchmove', onMove, { passive: false })
    window.addEventListener('touchend', onUp)
  }

  function onHandleMouseDown(event: MouseEvent) {
    startResize(event, event.currentTarget as HTMLElement)
  }

  function onHandleTouchStart(event: TouchEvent) {
    startResize(event, event.currentTarget as HTMLElement)
  }

  function onHandleDoubleClick() {
    current.size = options.defaultSize
    current.lastOpenSize = options.defaultSize
    current.open = true
    commit()
  }

  return {
    size,
    open,
    snapshot: () => ({ ...current }),
    setSize(value: number) {
      current.size = Math.min(options.maxSize, Math.max(options.minSize, value))
      commit()
    },
    collapse,
    expand,
    toggle,
    onHandleMouseDown,
    onHandleTouchStart,
    onHandleDoubleClick
  }
}
