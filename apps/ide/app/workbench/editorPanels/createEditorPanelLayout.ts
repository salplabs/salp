import {
  createEffect,
  createStore,
  getOwner,
  onCleanup,
  reconcile,
  untrack
} from '@solidjs/signals'
import { heldWhileHidden } from '@salplabs/ui/view-shown'
import type { EditorPanelMemory } from './editorPanelLayoutCache'
import {
  clampEditorPanelSize,
  cloneEditorPanelLayoutState,
  createEditorPanelLayoutState,
  editorPanelCanCollapse,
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
  onTransition?(transition: { id: string; visible: boolean; state: EditorPanelLayoutState }): void
}
/** Commands see changes immediately. Solid publishes them to the host on the next flush. */
export function createEditorPanelLayout<D extends EditorPanelDescriptor>(
  source: readonly D[] | (() => readonly D[]),
  options: PanelLayoutOptions = {}
) {
  const descriptors = typeof source === 'function' ? heldWhileHidden(source) : () => source
  let active = true
  if (getOwner())
    onCleanup(() => {
      active = false
    })
  const saved = options.memory?.load()
  const initial = options.restore ? options.restore(saved ?? {}) : saved
  const first = untrack(descriptors)
  let current = createEditorPanelLayoutState(first, initial)
  // Panels held closed only because they were empty; they open once content arrives unless the reader chose first.
  const waiting = new Set(
    first
      .filter(
        panel =>
          panel.empty && initial?.open?.[panel.id] === undefined && (panel.defaultOpen ?? true)
      )
      .map(panel => panel.id)
  )
  const [state, setState] = createStore(cloneEditorPanelLayoutState(current))
  const descriptorFor = (id: string) => untrack(descriptors).find(panel => panel.id === id)
  const visible = (state: EditorPanelLayoutState, id: string) =>
    !!descriptorFor(id) && state.open[id] === true && state.collapsed[id] !== true
  const snapshot = () => cloneEditorPanelLayoutState(current)
  // Keep the choices for panels that are temporarily absent, including the mobile tab.
  function retain(
    previous: Partial<EditorPanelLayoutState> | null | undefined,
    next: EditorPanelLayoutState,
    selected = previous?.activeMobileTab
  ) {
    return {
      sizes: { ...previous?.sizes, ...next.sizes },
      collapsed: { ...previous?.collapsed, ...next.collapsed },
      open: { ...previous?.open, ...next.open },
      activeMobileTab: selected ?? next.activeMobileTab
    }
  }
  let retained = retain(initial, current)
  function apply(next: EditorPanelLayoutState, selected?: string) {
    if (!active) return
    const before = current
    const changed = JSON.stringify(before) !== JSON.stringify(next)
    if (!changed && (!selected || selected === retained.activeMobileTab)) return
    if (changed) {
      current = next
      setState(draft => reconcile(cloneEditorPanelLayoutState(next))(draft))
    }
    retained = retain(retained, next, selected)
    options.memory?.save(retained)
    if (!changed) return
    if (options.onTransition) {
      for (const id of new Set([...Object.keys(before.open), ...Object.keys(next.open)])) {
        const wasVisible = before.open[id] === true && before.collapsed[id] !== true
        const isVisible = visible(next, id)
        if (wasVisible !== isVisible) options.onTransition({ id, visible: isVisible, state: next })
      }
    }
    options.onChange?.(next)
  }
  function change(update: (state: EditorPanelLayoutState) => void) {
    if (!active) return
    const next = snapshot()
    update(next)
    apply(next)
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
    const panel = descriptorFor(id)
    if (!active || !panel) return
    waiting.delete(id)
    const next = snapshot()
    setEditorPanelOpen(next, untrack(descriptors), id, true)
    if (panel.mobile !== false) next.activeMobileTab = id
    apply(next, panel.mobile === false ? undefined : id)
  }
  const toggle = (id: string) => {
    const descriptor = descriptorFor(id)
    if (!descriptor) return
    waiting.delete(id)
    change(state => {
      if (!visible(state, id)) setEditorPanelOpen(state, untrack(descriptors), id, true)
      else if (editorPanelCanCollapse(descriptor) && !descriptor.exclusiveGroup)
        setEditorPanelCollapsed(state, untrack(descriptors), id, true)
      else setEditorPanelOpen(state, untrack(descriptors), id, false)
    })
  }
  function refreshDescriptors(list: readonly D[]) {
    apply(createEditorPanelLayoutState(list, retained))
    for (const panel of list) {
      if (panel.empty || !waiting.delete(panel.id)) continue
      const taken =
        panel.exclusiveGroup &&
        list.some(
          other =>
            other.id !== panel.id &&
            other.exclusiveGroup === panel.exclusiveGroup &&
            current.open[other.id]
        )
      if (!taken) change(state => setEditorPanelOpen(state, list, panel.id, true))
    }
  }
  if (typeof source === 'function' && getOwner())
    createEffect(descriptors, list => untrack(() => refreshDescriptors(list)), { defer: true })
  return {
    descriptors,
    state,
    snapshot,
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
    open: (id: string) => setOpen(id, true),
    notifyResizeEnd: () => {
      if (active) options.onResizeEnd?.()
    }
  }
}
export type EditorPanelLayoutModel = ReturnType<typeof createEditorPanelLayout>
