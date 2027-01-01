import { createEffect, createMemo, createSignal, type Accessor } from '@solidjs/signals'
import { Cell } from '~/shared/cell'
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
  const [size, setSize] = createSignal(Number.isFinite(savedSize) ? clampSize(savedSize) : 208, {
    ownedWrite: true
  })
  const [open, setOpen] = createSignal(false, { ownedWrite: true })
  const selected = new Cell(resolveBottomPanelTab(descriptors(), readStored(storage, TAB_KEY)))
  function select(id: string | null) {
    selected.set(id)
    if (id) writeStored(storage, TAB_KEY, id)
  }

  createEffect(
    descriptors,
    next => {
      const resolved = resolveBottomPanelTab(next, selected.now)
      if (resolved !== selected.now) select(resolved)
    },
    {
      defer: true
    }
  )

  const available = createMemo(() => availableBottomPanels(descriptors()))
  const expand = () => void setOpen(true)

  return {
    size,
    open,
    setSize(value: number) {
      const next = clampSize(value)
      setSize(next)
      writeStored(storage, SIZE_KEY, String(next))
    },
    collapse: () => void setOpen(false),
    expand,
    available,
    activeTab: () => selected.value,
    selectTab(id: string) {
      if (!available().some(descriptor => descriptor.id === id)) return
      select(id)
      expand()
    }
  }
}
