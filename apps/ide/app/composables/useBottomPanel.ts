import {
  createEffect,
  createMemo,
  createSignal,
  runWithOwner,
  type Accessor
} from '@solidjs/signals'
import { browserStorage, readStored, writeStored } from '../utils/persistentStorage'
import {
  availableBottomPanels,
  resolveBottomPanelTab,
  type BottomPanelDescriptor
} from '../utils/bottomPanels'
import { useVerticalPanelSize } from './useVerticalPanelSize'

export function useBottomPanel(options: {
  descriptors: Accessor<readonly BottomPanelDescriptor[]> | readonly BottomPanelDescriptor[]
  activeStorageKey: string
  storageKey: string
  openStorageKey: string
  defaultSize: number
  minSize: number
  maxSize: number
  collapseThreshold?: number
  defaultOpen?: boolean
}) {
  const descriptors = createMemo(() =>
    typeof options.descriptors === 'function' ? options.descriptors() : options.descriptors
  )
  const storage = browserStorage()
  const panel = useVerticalPanelSize({
    storageKey: options.storageKey,
    openStorageKey: options.openStorageKey,
    defaultSize: options.defaultSize,
    minSize: options.minSize,
    maxSize: options.maxSize,
    collapseThreshold: options.collapseThreshold,
    defaultOpen: options.defaultOpen
  })
  let selected = resolveBottomPanelTab(descriptors(), readStored(storage, options.activeStorageKey))
  const [activeTab, publish] = createSignal<string | null>(selected)
  function select(value: string | null) {
    selected = value
    if (value) writeStored(storage, options.activeStorageKey, value)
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

  function selectTab(id: string) {
    if (!available().some(descriptor => descriptor.id === id)) return
    select(id)
    panel.expand()
  }

  return {
    ...panel,
    descriptors,
    available,
    activeTab,
    selectTab
  }
}
