import {
  createContext,
  createEffect,
  createMemo,
  createSignal,
  createStore,
  onSettled,
  untrack,
  useContext,
  type ParentProps
} from 'solid-js'
import type { JSX } from '@solidjs/web'
import { SIDEBAR_ROW_HEIGHT } from './sidebar-types'
import { classes } from './classes'

type SectionEntry = {
  id: string
  element(): HTMLElement | null
  fit(): boolean
  defaultOpen?(): boolean
}
export type SidebarSectionsContext = {
  isOpen(id: string, fallback: boolean): boolean
  setOpen(id: string, open: boolean): void
  weight(id: string, fallback?: number): number
  register(entry: SectionEntry): () => void
  canResize(id: string, fallbackOpen: boolean): boolean
  startResize(id: string, event: PointerEvent): void
  resizeBy(id: string, delta: number): void
}
const SectionsContext = createContext<SidebarSectionsContext | null>(null)
/** Height of a section that shows only its header (px). */
const COLLAPSED_SECTION_HEIGHT = 36
/** An open section always shows its header plus two rows, so it never passes for closed. */
const MIN_SECTION_HEIGHT = COLLAPSED_SECTION_HEIGHT + 2 * SIDEBAR_ROW_HEIGHT

function readValues<T>(key: string, valid: (value: unknown) => value is T): Record<string, T> {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(key) ?? '{}')
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    return Object.fromEntries(Object.entries(parsed).filter(([, value]) => valid(value)))
  } catch {
    return {}
  }
}
function writeValues(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value))
  } catch {
    /* Storage is optional. */
  }
}

/** Writable derived state resets for a different view; writes batch at the v2 boundary. */
export function createSidebarSections(storageKey: string | (() => string)): SidebarSectionsContext {
  const key = () => (typeof storageKey === 'function' ? storageKey() : storageKey)
  const [state, setState] = createStore(
    draft => {
      const current = key()
      draft.open = readValues(
        `salp.sidebar.${current}.open`,
        (value): value is boolean => typeof value === 'boolean'
      )
      draft.weights = readValues(
        `salp.sidebar.${current}.weights`,
        (value): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0
      )
    },
    { open: {} as Record<string, boolean>, weights: {} as Record<string, number> }
  )
  const [entries, setEntries] = createSignal<SectionEntry[]>([])
  // The dragged section keeps its handle while the drag snaps it closed.
  const [dragged, setDragged] = createSignal<string | null>(null)
  let stopDrag: (() => void) | undefined
  let draggingSections: readonly string[] = []
  const scopeKey = createMemo(key)
  createEffect(scopeKey, () => stopDrag?.(), { defer: true })
  createEffect(
    () => ({
      key: key(),
      open: Object.fromEntries(Object.entries(state.open)),
      weights: Object.fromEntries(Object.entries(state.weights))
    }),
    value => {
      writeValues(`salp.sidebar.${value.key}.open`, value.open)
      writeValues(`salp.sidebar.${value.key}.weights`, value.weights)
    }
  )
  onSettled(() => () => stopDrag?.())
  const isOpen = (id: string, fallback: boolean) => state.open[id] ?? fallback
  const ordered = () =>
    [...entries()].sort((a, b) => {
      const first = a.element(),
        second = b.element()
      if (!first || !second || first === second) return 0
      return first.compareDocumentPosition(second) & 4 ? -1 : 1
    })
  const pair = (id: string) => {
    const list = ordered()
    const index = list.findIndex(entry => entry.id === id)
    const self = list[index]
    if (!self || self.fit() || !isOpen(self.id, self.defaultOpen?.() ?? true)) return null
    for (let previous = index - 1; previous >= 0; previous--) {
      const candidate = list[previous]!
      if (!isOpen(candidate.id, candidate.defaultOpen?.() ?? true)) continue
      if (candidate.fit()) return null
      return { self, previous: candidate }
    }
    return null
  }
  const measurements = (id: string) => {
    const neighbours = pair(id)
    const self = neighbours?.self.element(),
      previous = neighbours?.previous.element()
    if (!neighbours || !self || !previous) return null
    const first = previous.getBoundingClientRect().height
    const second = self.getBoundingClientRect().height
    if (first + second <= 0) return null
    const normalized = entries().flatMap(entry => {
      const element = entry.element()
      return element && !entry.fit() && isOpen(entry.id, entry.defaultOpen?.() ?? true)
        ? [[entry.id, Math.max(1, element.getBoundingClientRect().height)] as const]
        : []
    })
    return { ...neighbours, first, total: first + second, normalized }
  }
  type Measurement = NonNullable<ReturnType<typeof measurements>>
  /** Keyboard resizing clamps; pointer drags past half the minimum snap that side closed. */
  const resize = (measurement: Measurement, delta: number, snap = false) => {
    const { total, previous: above, self: below } = measurement
    const minimum = Math.min(MIN_SECTION_HEIGHT, total / 2)
    const proposed = measurement.first + delta
    const closed = !snap
      ? null
      : proposed < minimum / 2
        ? above
        : total - proposed < minimum / 2
          ? below
          : null
    const previous = Math.min(total - minimum, Math.max(minimum, proposed))
    setState(draft => {
      for (const [id, height] of measurement.normalized) draft.weights[id] = height
      for (const side of [above, below]) {
        const open = closed !== side
        if (isOpen(side.id, side.defaultOpen?.() ?? true) !== open) draft.open[side.id] = open
      }
      if (closed) {
        // The survivor takes the space; the closed side reopens at its minimum.
        const survivor = closed === above ? below : above
        draft.weights[survivor.id] = total - COLLAPSED_SECTION_HEIGHT
        draft.weights[closed.id] = MIN_SECTION_HEIGHT
        return
      }
      draft.weights[above.id] = previous
      draft.weights[below.id] = total - previous
    })
  }
  /**
   * Reopened sections take back at least the minimum height from their open siblings.
   * Callers may open a section from an effect, so measure a one-off untracked snapshot.
   */
  const reopen = (id: string) => untrack(() => reopenNow(id))
  const reopenNow = (id: string) => {
    const entry = entries().find(item => item.id === id)
    const stored = state.weights[id]
    if (!entry || entry.fit() || isOpen(id, entry.defaultOpen?.() ?? true)) return
    const siblings = entries().flatMap(item => {
      const element = item.element()
      return item !== entry &&
        element &&
        !item.fit() &&
        isOpen(item.id, item.defaultOpen?.() ?? true)
        ? [[item.id, element.getBoundingClientRect().height] as const]
        : []
    })
    // Without any stored pixel weights the default flex weights still share the space.
    if (stored === undefined && siblings.every(([sibling]) => state.weights[sibling] === undefined))
      return
    const space = siblings.reduce((sum, [, height]) => sum + height, 0)
    if (space <= 0) return
    const available = space + COLLAPSED_SECTION_HEIGHT
    const target = Math.min(
      Math.max(stored ?? 0, MIN_SECTION_HEIGHT),
      Math.max(MIN_SECTION_HEIGHT, available - siblings.length * MIN_SECTION_HEIGHT)
    )
    // Take the space from what siblings hold above their own minimum, so none drops below it.
    const need = target - COLLAPSED_SECTION_HEIGHT
    const excess = siblings.reduce(
      (sum, [, height]) => sum + Math.max(0, height - MIN_SECTION_HEIGHT),
      0
    )
    const scale = Math.max(0, available - target) / space
    setState(draft => {
      for (const [sibling, height] of siblings)
        draft.weights[sibling] =
          excess >= need
            ? height - (need * Math.max(0, height - MIN_SECTION_HEIGHT)) / excess
            : Math.max(1, height * scale)
      draft.weights[id] = target
    })
  }
  return {
    isOpen,
    setOpen(id, open) {
      // An explicit toggle wins over the drag's measurement from pointerdown.
      if (draggingSections.includes(id)) stopDrag?.()
      if (open) reopen(id)
      setState(draft => {
        draft.open[id] = open
      })
    },
    weight: (id, fallback = 1) => state.weights[id] ?? fallback,
    register(entry) {
      if (draggingSections.includes(entry.id)) stopDrag?.()
      setEntries(previous => [...previous.filter(item => item.id !== entry.id), entry])
      return () => {
        if (draggingSections.includes(entry.id)) stopDrag?.()
        setEntries(previous => previous.filter(item => item !== entry))
      }
    },
    canResize: (id, fallbackOpen) =>
      dragged() === id || (isOpen(id, fallbackOpen) && pair(id) !== null),
    resizeBy(id, delta) {
      const measurement = measurements(id)
      if (measurement && Number.isFinite(delta)) resize(measurement, delta)
    },
    startResize(id, event) {
      if (event.button !== 0) return
      const measurement = measurements(id)
      const target = event.currentTarget as HTMLElement | null
      if (!measurement || !target) return
      stopDrag?.()
      event.preventDefault()
      const document = target.ownerDocument
      const oldCursor = document.body.style.cursor
      const startY = event.clientY
      const pointerId = event.pointerId
      let stopped = false
      const stop = () => {
        if (stopped) return
        stopped = true
        target.removeEventListener('pointermove', move)
        target.removeEventListener('pointerup', up)
        target.removeEventListener('pointercancel', up)
        target.removeEventListener('lostpointercapture', up)
        if (target.hasPointerCapture?.(pointerId)) target.releasePointerCapture(pointerId)
        delete target.dataset.resizing
        document.body.style.cursor = oldCursor
        stopDrag = undefined
        draggingSections = []
        setDragged(null)
      }
      const move = (next: PointerEvent) => {
        if (next.pointerId === pointerId) resize(measurement, next.clientY - startY, true)
      }
      const up = (next: PointerEvent) => {
        if (next.pointerId === pointerId) stop()
      }
      target.addEventListener('pointermove', move)
      target.addEventListener('pointerup', up)
      target.addEventListener('pointercancel', up)
      target.addEventListener('lostpointercapture', up)
      stopDrag = stop
      draggingSections = [measurement.previous.id, measurement.self.id]
      setDragged(measurement.self.id)
      target.setPointerCapture?.(pointerId)
      target.dataset.resizing = ''
      document.body.style.cursor = 'row-resize'
    }
  }
}
export function SidebarSections(
  props: ParentProps<{ storageKey: string; class?: JSX.ClassValue }>
) {
  const sections = createSidebarSections(() => props.storageKey)
  return (
    <SectionsContext value={sections}>
      <div
        class={classes(
          'salp-sidebar-sections flex min-h-0 flex-1 flex-col overflow-hidden',
          props.class
        )}
      >
        {props.children}
      </div>
    </SectionsContext>
  )
}
export function useSidebarSections(): SidebarSectionsContext | undefined {
  return useContext(SectionsContext) ?? undefined
}
