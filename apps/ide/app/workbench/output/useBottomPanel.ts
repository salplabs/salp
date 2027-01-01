import {
  createEffect,
  createMemo,
  createSignal,
  runWithOwner,
  type Accessor
} from '@solidjs/signals'
import { browserStorage, readStored, writeStored } from '~/shared/persistentStorage'
import {
  availableBottomPanels,
  resolveBottomPanelTab,
  type BottomPanelDescriptor
} from './bottomPanels'

const TAB_KEY = 'salp-ide-bottom-tab'
const SIZE_KEY = 'salp-ide-build-height'
const clampSize = (size: number) => Math.min(480, Math.max(120, size))

/** The panel below the editor. Its tab and height are stored, and it always starts closed. */
export function useBottomPanel<T extends BottomPanelDescriptor>(
  descriptors: Accessor<readonly T[]>
) {
  const storage = browserStorage()
  const savedSize = Number(readStored(storage, SIZE_KEY) || NaN)
  const current = { size: Number.isFinite(savedSize) ? clampSize(savedSize) : 208, open: false }
  const [read, publishPanel] = createSignal({ ...current })
  const size = createMemo(() => read().size)
  const open = createMemo(() => read().open)
  function change(next: Partial<typeof current>) {
    Object.assign(current, next)
    runWithOwner(null, () => publishPanel({ ...current }))
  }

  let selected = resolveBottomPanelTab(descriptors(), readStored(storage, TAB_KEY))
  const [activeTab, publish] = createSignal<string | null>(selected)
  function select(value: string | null) {
    selected = value
    if (value) writeStored(storage, TAB_KEY, value)
    runWithOwner(null, () => publish(value))
  }

  createEffect(
    descriptors,
    next => {
      const resolved = resolveBottomPanelTab(next, selected)
      if (resolved !== selected) select(resolved)
    },
    { defer: true }
  )

  const available = createMemo(() => availableBottomPanels(descriptors()))
  const expand = () => change({ open: true })

  return {
    size,
    open,
    setSize(value: number) {
      change({ size: clampSize(value) })
      writeStored(storage, SIZE_KEY, String(current.size))
    },
    collapse: () => change({ open: false }),
    expand,
    available,
    activeTab,
    selectTab(id: string) {
      if (!available().some(descriptor => descriptor.id === id)) return
      select(id)
      expand()
    }
  }
}
