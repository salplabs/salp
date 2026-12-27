import {
  createMemo as computed,
  createSignal as ref,
  onCleanup as onScopeDispose,
  type Accessor
} from '@solidjs/signals'
import type { createFlowController } from '../../../../app/features/flow/runtime/createFlowController'
import { onKeybindChange } from '../../../../app/utils/actions'
import type { EditorPanelLayoutSnapshot } from '@salpland/ui/editor-panel-model'

export type FlowController = ReturnType<typeof createFlowController>
const FLOW_FIELDS = [
  'graph',
  'parseError',
  'layoutError',
  'sourceOnlyNodeCount',
  'hasFlowContent',
  'selectedNodeId',
  'selectedGroupId',
  'selectedNode',
  'selectedEdge',
  'selectedGroupEdge',
  'selectionSummary',
  'alignableSelection',
  'canvasWidth',
  'canvasHeight',
  'viewport',
  'zoomPercent',
  'zoomTier',
  'renderedNodeViews',
  'renderedEdgeViews',
  'visibleNodeCount',
  'edgeCount',
  'groupViews',
  'marqueeStyle',
  'minimapVisible',
  'minimapItems',
  'snapToGrid',
  'componentDropGroupId',
  'floatingComponentId',
  'focusIds',
  'connectingPort',
  'connectingColor',
  'connectingDescription',
  'connectionPreviewPath',
  'connectionError',
  'disconnectingPortId',
  'canDeleteSelectedEdge',
  'quickAdd',
  'quickAddSources',
  'groupChoices',
  'eventTriggeredBy',
  'eventResponseCount',
  'eventGroupChanges',
  'groupReferencedBy',
  'selectedGroupComponentCount',
  'entityStats',
  'componentForm',
  'componentModel',
  'schemaLoading',
  'responseForm',
  'query',
  'librarySections',
  'componentCategorySections',
  'componentFavorites',
  'componentLibraryFilter',
  'componentLibraryGroups',
  'componentLibraryResultCount',
  'filteredEventLibrary',
  'filteredFilterCatalog',
  'filteredEventResponseCatalog',
  'searchMatches',
  'searchResultLabel',
  'componentCatalogLoading',
  'eventResponseCatalogLoading',
  'filterCatalogLoading',
  'builtInEventsLoading',
  'groupDialog',
  'groupNameDraft',
  'groupDialogError',
  'eventDialogOpen',
  'eventNameDraft',
  'eventDialogError'
] as const satisfies readonly (keyof FlowController)[]
type Field = (typeof FLOW_FIELDS)[number]
type Value<T> = T extends Accessor<infer V> ? V : T
export type FlowSnapshot = { [K in Field]: Value<FlowController[K]> } & {
  documentKey: string
  filePath: string
  readonly: boolean
  selection: string[]
  error: string | null
  menus: Array<
    Array<{
      id: string
      label: string
      iconName?: string
      tone?: 'danger'
      disabled?: boolean
      shortcuts?: string[]
    }>
  >
  disconnectingChoices: Array<{ id: string; label: string }>
  canDuplicate: boolean
  canDelete: boolean
  canCollapse: boolean
  panels: EditorPanelLayoutSnapshot
}
/** Plain immutable values only; no ref, resource, session or controller crosses the renderer boundary. */
function flowData<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value
  const raw = value
  if (Array.isArray(raw)) return raw.map(flowData) as T
  return Object.fromEntries(Object.entries(raw).map(([key, entry]) => [key, flowData(entry)])) as T
}
export function flowMenuKey(controller: FlowController) {
  return encodeURIComponent(
    JSON.stringify([
      controller.contextTarget(),
      [...controller.selectedNodeIds()],
      controller.selectedEdgeId()
    ])
  )
}
export function projectFlow(controller: FlowController) {
  // One memo per field: a pan re-copies only viewport fields, and unchanged
  // fields keep their identity so the renderer store can skip them.
  const fields = FLOW_FIELDS.map(key => [key, computed(() => flowData(controller[key]()))] as const)
  const menus = computed(() =>
    controller.contextMenuItems().map((group, section) =>
      group.map((item, index) => ({
        id: `${flowMenuKey(controller)}|${section}|${index}|${encodeURIComponent(item.label)}`,
        label: item.label,
        iconName: item.icon,
        tone: item.color === 'error' ? ('danger' as const) : undefined,
        disabled: item.disabled,
        shortcuts: item.kbds
      }))
    )
  )
  const selection = computed(() => [...controller.selectedNodeIds()])
  const disconnectingChoices = computed(() =>
    controller
      .disconnectingEdges()
      .map(edge => ({ id: edge.id, label: controller.edgeRemovalLabel(edge) }))
  )
  const panels = computed(() => ({
    descriptors: controller.panelLayout
      .descriptors()
      .map(({ defaultKeybind: _keybind, ...descriptor }) => descriptor),
    state: {
      ...controller.panelLayout.state,
      sizes: { ...controller.panelLayout.state.sizes },
      open: { ...controller.panelLayout.state.open },
      collapsed: { ...controller.panelLayout.state.collapsed }
    }
  }))
  const shortcutRevision = ref(0)
  onScopeDispose(
    onKeybindChange(() => {
      shortcutRevision[1](previous => previous + 1)
    })
  )
  return computed<FlowSnapshot>(() => {
    void shortcutRevision[0]()
    return {
      ...(Object.fromEntries(fields.map(([key, value]) => [key, value()])) as Pick<
        FlowSnapshot,
        Field
      >),
      documentKey: controller.documentKey,
      filePath: controller.filePath,
      readonly: !!controller.readonly,
      selection: selection(),
      error:
        controller.parseError() ||
        controller.layoutError() ||
        controller.graph().errors.join(' ') ||
        controller.sourceResource?.editError.value ||
        controller.layoutResource?.editError.value ||
        null,
      menus: menus(),
      disconnectingChoices: disconnectingChoices(),
      canDuplicate: controller.canDuplicateSelection(),
      canDelete: controller.canDeleteSelection(),
      canCollapse: controller.canToggleSelectionCollapsed(),
      panels: panels()
    }
  })
}
