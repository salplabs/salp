import { createStore, getOwner, onCleanup, reconcile, untrack } from '@solidjs/signals'
import type { EditorPanelMemory } from './editorPanelLayoutCache'
import {
  clampEditorPanelSize,
  cloneEditorPanelLayoutState,
  createEditorPanelLayoutState,
  editorPanelDescriptorsForMobile,
  setEditorPanelCollapsed,
  setEditorPanelOpen,
  type EditorPanelDescriptor,
  type EditorPanelLayoutState
} from '@salplabs/ui/editor-panel-model'

export type PanelLayoutOptions = {
  /** Where the panels are remembered. Without it, they last as long as the editor. */
  memory?: EditorPanelMemory
  /** Changes what was remembered, for a panel that depends on more than that. */
  restore?(saved: Partial<EditorPanelLayoutState>): Partial<EditorPanelLayoutState>
  onResizeEnd?(): void
  onChange?(state: EditorPanelLayoutState): void
  onTransition?(transition: {
    id: string
    wasVisible: boolean
    visible: boolean
    state: EditorPanelLayoutState
  }): void
}
/** Canonical panel commands own a draft; native store publication serves presentation. */
export function createEditorPanelLayout<D extends EditorPanelDescriptor>(
  descriptors: () => readonly D[],
  options: PanelLayoutOptions = {}
) {
  let active = true
  if (getOwner())
    onCleanup(() => {
      active = false
    })
  const saved = options.memory?.load()
  const initial = options.restore ? options.restore(saved ?? {}) : saved
  let current = createEditorPanelLayoutState(untrack(descriptors), initial)
  // Panels held closed only because they were empty; they open once content arrives unless the reader chose first.
  const waiting = new Set(
    untrack(descriptors)
      .filter(
        panel =>
          panel.empty && initial?.open?.[panel.id] === undefined && (panel.defaultOpen ?? true)
      )
      .map(panel => panel.id)
  )
  const [state, setState] = createStore(cloneEditorPanelLayoutState(current))
  const publish = (next: EditorPanelLayoutState) => {
    current = next
    setState(draft => reconcile(cloneEditorPanelLayoutState(next))(draft))
  }
  const descriptorFor = (id: string) => untrack(descriptors).find(panel => panel.id === id)
  const visible = (state: EditorPanelLayoutState, id: string) =>
    !!descriptorFor(id) && state.open[id] === true && state.collapsed[id] !== true
  const snapshot = () => cloneEditorPanelLayoutState(current)
  /** Another one shows while this one isn't there yet. */
  let chosenMobileTab = initial?.activeMobileTab
  const retain = (
    prior: Partial<EditorPanelLayoutState> | null | undefined,
    current: EditorPanelLayoutState
  ) => ({
    ...current,
    sizes: { ...prior?.sizes, ...current.sizes },
    collapsed: { ...prior?.collapsed, ...current.collapsed },
    open: { ...prior?.open, ...current.open },
    activeMobileTab: chosenMobileTab ?? current.activeMobileTab
  })
  let retained = retain(initial, snapshot())
  const change = (update: (state: EditorPanelLayoutState) => void) => {
    if (!active) return
    const before = snapshot()
    const next = snapshot()
    update(next)
    if (JSON.stringify(before) === JSON.stringify(next)) return
    publish(next)
    retained = retain(retained, next)
    options.memory?.save(retained)
    for (const id of new Set([...Object.keys(before.open), ...Object.keys(next.open)])) {
      const wasVisible = before.open[id] === true && before.collapsed[id] !== true
      const isVisible = visible(next, id)
      if (wasVisible !== isVisible)
        options.onTransition?.({ id, wasVisible, visible: isVisible, state: next })
    }
    options.onChange?.(next)
  }
  const setSize = (id: string, value: number) => {
    const descriptor = descriptorFor(id)
    if (descriptor)
      change(state => {
        state.sizes[id] = clampEditorPanelSize(descriptor, value)
      })
  }
  const setCollapsed = (id: string, value: boolean) =>
    change(state => setEditorPanelCollapsed(state, untrack(descriptors), id, value))
  const setOpen = (id: string, value: boolean) => {
    waiting.delete(id)
    change(state => setEditorPanelOpen(state, untrack(descriptors), id, value))
  }
  const isVisible = (id: string) => visible(current, id)
  const activate = (id: string) => {
    if (!descriptorFor(id)) return
    waiting.delete(id)
    change(state => {
      setEditorPanelOpen(state, untrack(descriptors), id, true)
      if (editorPanelDescriptorsForMobile(untrack(descriptors)).some(panel => panel.id === id))
        chosenMobileTab = state.activeMobileTab = id
    })
  }
  const toggle = (id: string) => {
    const descriptor = descriptorFor(id)
    if (!descriptor) return
    waiting.delete(id)
    change(state => {
      if (!visible(state, id)) setEditorPanelOpen(state, untrack(descriptors), id, true)
      else if (descriptor.collapsible && !descriptor.parentId && !descriptor.exclusiveGroup)
        setEditorPanelCollapsed(state, untrack(descriptors), id, true)
      else setEditorPanelOpen(state, untrack(descriptors), id, false)
    })
  }
  return {
    descriptors,
    state,
    snapshot,
    refreshDescriptors() {
      const list = untrack(descriptors)
      retained = retain(retained, snapshot())
      const next = createEditorPanelLayoutState(list, retained)
      retained = retain(retained, next)
      change(state => Object.assign(state, next))
      for (const panel of list) {
        if (!waiting.has(panel.id) || panel.empty) continue
        waiting.delete(panel.id)
        const taken =
          !!panel.exclusiveGroup &&
          list.some(
            other =>
              other.id !== panel.id &&
              other.exclusiveGroup === panel.exclusiveGroup &&
              snapshot().open[other.id] === true
          )
        if (!taken) change(state => setEditorPanelOpen(state, list, panel.id, true))
      }
    },
    isVisible,
    hasPanel: (id: string) => !!descriptorFor(id),
    setSize,
    resetSize: (id: string) => {
      const panel = descriptorFor(id)
      if (panel) setSize(id, panel.defaultSize)
    },
    setCollapsed,
    setOpen,
    activate,
    toggle,
    setActiveMobileTab: activate,
    open: (id: string) => setOpen(id, true),
    notifyResizeEnd: () => {
      if (active) options.onResizeEnd?.()
    }
  }
}
export type EditorPanelLayoutModel = ReturnType<typeof createEditorPanelLayout>
