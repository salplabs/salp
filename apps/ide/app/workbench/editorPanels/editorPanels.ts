import type { ActionKeybind, IdeAction, IdeActionGroup } from '~/shell/actions/actions'
import {
  validateEditorPanels,
  createEditorPanelLayoutState,
  editorPanelShowsActionBarControl,
  editorPanelToggleIcon,
  type EditorPanelDescriptor as SharedEditorPanelDescriptor,
  type EditorPanelLayoutState,
  type EditorPanelActionState
} from '@salplabs/ui/editor-panel-model'

export { validateEditorPanels }
export type { EditorPanelActionState }

export type EditorPanelDescriptor = SharedEditorPanelDescriptor & { defaultKeybind?: ActionKeybind }

export type EditorPanelCommandTarget = {
  toggle: (id: string) => void
  readonly state?: EditorPanelLayoutState
  snapshot?: () => EditorPanelLayoutState
  hasPanel?: (id: string) => boolean
  /** True while the host shows the mobile tab bar, which replaces the toggles. */
  readonly mobile?: boolean
}

type EditorPanelActionGroupOptions = {
  namespace?: string
  controller?: EditorPanelCommandTarget | (() => EditorPanelCommandTarget | undefined)
  category?: string
  getState?: () => EditorPanelActionState | null
}

/** Build the standard action-bar group for a tab-panel descriptor list. */
export function createEditorPanelActionGroup(
  descriptors: readonly EditorPanelDescriptor[],
  state: EditorPanelActionState | null,
  options: EditorPanelActionGroupOptions = {}
): IdeActionGroup {
  const controller = () =>
    typeof options.controller === 'function' ? options.controller() : options.controller
  function currentState() {
    const target = controller()
    return target?.state ?? target?.snapshot?.() ?? options.getState?.() ?? state
  }
  // The pane can connect after its actions are created.
  function available(id: string) {
    const target = controller()
    return !target?.mobile && (target?.hasPanel?.(id) ?? true)
  }
  const actions: IdeAction[] = descriptors
    .filter(descriptor => descriptor.action !== false)
    .map((descriptor): IdeAction => {
      const active = () => {
        const layout = currentState()
        return layout?.open[descriptor.id] !== false && layout?.collapsed[descriptor.id] !== true
      }
      return {
        id: `${options.namespace ?? 'editor'}.panel.${descriptor.id}`,
        keybindId: `editor.panel.${descriptor.id}`,
        title: descriptor.label,
        // The action identifies the panel; active state communicates whether
        // it is open. A close action uses the same X icon as panel chrome.
        icon: descriptor.icon ?? (() => editorPanelToggleIcon(descriptor.placement, active())),
        tooltip: descriptor.label,
        category: options.category,
        surfaces: editorPanelShowsActionBarControl(descriptor) ? undefined : { tabBar: false },
        defaultKeybind: descriptor.defaultKeybind,
        control: 'toggle',
        pressed: active,
        when: options.controller ? () => available(descriptor.id) : undefined,
        run: options.controller ? () => controller()?.toggle(descriptor.id) : undefined
      }
    })

  return {
    id: 'editor.panels',
    label: 'Panels',
    displayMode: 'compact',
    placement: 'end',
    actions
  }
}

type EditorPanelSetOptions = {
  /** Action id namespace, e.g. `dialogue` → `dialogue.panel.<id>`. */
  namespace: string
  /** Command palette category and action group label. */
  category: string
}

type EditorPanelSet = {
  readonly descriptors: readonly EditorPanelDescriptor[]
  /** Tab action bar toggles bound to the pane's live panel controller. */
  actionGroup: (
    saved: Partial<EditorPanelLayoutState> | null | undefined,
    /** The editor that has the panels. Without it, the actions only fill the settings. */
    pane: (() => { panels?: EditorPanelCommandTarget } | null) | null
  ) => IdeActionGroup
}

export function defineEditorPanels(
  descriptors: readonly EditorPanelDescriptor[],
  options: EditorPanelSetOptions
): EditorPanelSet {
  validateEditorPanels(descriptors)
  return {
    descriptors,
    actionGroup: (saved, pane) => {
      const state = createEditorPanelLayoutState(descriptors, saved)
      return {
        ...createEditorPanelActionGroup(descriptors, state, {
          namespace: options.namespace,
          category: options.category,
          controller: pane ? () => pane()?.panels : undefined
        }),
        id: `${options.namespace}.panels`,
        label: options.category
      }
    }
  }
}
