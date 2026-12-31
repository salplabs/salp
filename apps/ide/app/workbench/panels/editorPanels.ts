import type { ActionKeybind, IdeAction, IdeActionGroup } from '~/utils/actions'
import {
  validateEditorPanels,
  createEditorPanelLayoutState,
  editorPanelShowsActionBarControl,
  editorPanelToggleIcon,
  type EditorPanelDescriptor as SharedEditorPanelDescriptor,
  type EditorPanelLayoutState,
  type EditorPanelActionState
} from '@salplabs/ui/editor-panel-model'

export {
  validateEditorPanels,
  editorPanelIsChild,
  editorPanelCanCollapse,
  editorPanelShowsActionBarControl,
  editorPanelShowsRailControl,
  clampEditorPanelSize,
  createEditorPanelLayoutState,
  cloneEditorPanelLayoutState,
  editorPanelDescriptorsForMobile,
  editorPanelDescriptorsForDesktop,
  editorPanelDescriptorsForMain,
  setEditorPanelOpen,
  setEditorPanelCollapsed,
  editorPanelToggleIcon
} from '@salplabs/ui/editor-panel-model'
export type {
  EditorPanelPlacement,
  EditorPanelControlLocation,
  EditorPanelLayoutState,
  EditorPanelActionState
} from '@salplabs/ui/editor-panel-model'

export type EditorPanelDescriptor = SharedEditorPanelDescriptor & { defaultKeybind?: ActionKeybind }

type EditorPanelActionOptions = {
  namespace?: string
  category?: string
  placement?: 'start' | 'end'
  getState?: () => EditorPanelActionState | null
  /** Panel controls usually toggle visibility, while a rail control expands it. */
  run?: (descriptor: EditorPanelDescriptor) => void
  isActive?: (descriptor: EditorPanelDescriptor) => boolean
  isAvailable?: (descriptor: EditorPanelDescriptor) => boolean
}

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
  toggle?: (id: string) => void
  getState?: () => EditorPanelActionState | null
}

/** Build the standard action-bar group for a tab-panel descriptor list. */
export function createEditorPanelActionGroup(
  descriptors: readonly EditorPanelDescriptor[],
  state: EditorPanelActionState | null,
  options: EditorPanelActionGroupOptions
): IdeActionGroup {
  const controller = () =>
    typeof options.controller === 'function' ? options.controller() : options.controller
  return createEditorPanelActions(descriptors, state, {
    namespace: options.namespace,
    // Controllers are often assigned after action groups are created (pane expose).
    // Keep actions enabled until a live controller explicitly rejects a panel.
    isAvailable: options.controller
      ? descriptor => {
          const target = controller()
          if (target?.mobile) return false
          if (!target?.hasPanel) return true
          return target.hasPanel(descriptor.id)
        }
      : undefined,
    category: options.category,
    placement: 'end',
    run: options.controller
      ? descriptor => controller()?.toggle(descriptor.id)
      : options.toggle
        ? descriptor => options.toggle!(descriptor.id)
        : undefined,
    getState: () =>
      controller()?.state ?? controller()?.snapshot?.() ?? options.getState?.() ?? state
  })
}

/** Generate toolbar actions from descriptors so editors do not duplicate panel buttons. */
export function createEditorPanelActions(
  descriptors: readonly EditorPanelDescriptor[],
  state: EditorPanelActionState | null,
  options: EditorPanelActionOptions = {}
): IdeActionGroup {
  const actions: IdeAction[] = descriptors
    .filter(descriptor => descriptor.action !== false)
    .map((descriptor): IdeAction => {
      const currentState = () => options.getState?.() ?? state
      const isOpen = () => currentState()?.open[descriptor.id] !== false
      const isCollapsed = () => currentState()?.collapsed[descriptor.id] === true
      const active = options.isActive
        ? () => options.isActive!(descriptor)
        : () => isOpen() && !isCollapsed()
      return {
        id: `${options.namespace ?? 'editor'}.panel.${descriptor.id}`,
        keybindId: `editor.panel.${descriptor.id}`,
        title: descriptor.label,
        // The action identifies the panel; active state communicates whether
        // it is open. A close action uses the same X icon as panel chrome.
        icon:
          descriptor.icon ??
          (() => editorPanelToggleIcon(descriptor.placement, isOpen() && !isCollapsed())),
        tooltip: descriptor.label,
        category: options.category,
        surfaces: editorPanelShowsActionBarControl(descriptor) ? undefined : { tabBar: false },
        defaultKeybind: descriptor.defaultKeybind,
        control: 'toggle',
        pressed: active,
        when: options.isAvailable ? () => options.isAvailable!(descriptor) : undefined,
        run: options.run ? () => options.run!(descriptor) : undefined
      }
    })

  return {
    id: 'editor.panels',
    label: 'Panels',
    displayMode: 'compact',
    placement: options.placement ?? 'end',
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
  /** Complete, normalized layout state (fills defaults for missing/partial caches). */
  layoutState: (saved?: Partial<EditorPanelLayoutState> | null) => EditorPanelLayoutState
  /** Tab action bar toggles bound to the pane's live panel controller. */
  actionGroup: (
    saved: Partial<EditorPanelLayoutState> | null | undefined,
    pane: { panels?: EditorPanelCommandTarget } | null | undefined
  ) => IdeActionGroup
}

/**
 * Declare an editor's panels once. The returned set owns the layout-state
 * normalization used by action adapters and the generated panel toggles, so
 * features do not hand-roll `createEditorPanelLayoutState` /
 * `createEditorPanelActionGroup` wrappers.
 */
export function defineEditorPanels(
  descriptors: readonly EditorPanelDescriptor[],
  options: EditorPanelSetOptions
): EditorPanelSet {
  validateEditorPanels(descriptors)
  const layoutState = (saved?: Partial<EditorPanelLayoutState> | null) =>
    createEditorPanelLayoutState(descriptors, saved)
  return {
    descriptors,
    layoutState,
    actionGroup: (saved, pane) => {
      const state = layoutState(saved)
      return {
        ...createEditorPanelActionGroup(descriptors, state, {
          namespace: options.namespace,
          category: options.category,
          controller: pane ? () => pane.panels : undefined,
          getState: () => state
        }),
        id: `${options.namespace}.panels`,
        label: options.category
      }
    }
  }
}
