import { createEffect, createMemo, createSignal } from '@solidjs/signals'
import type {
  FlowEditorWorkspaceProps,
  FlowPoint,
  PendingPort,
  FlowQuickAddState,
  FlowContextTarget
} from './contracts'
import {
  type FlowEventPortDefinition,
  type FlowDraftNode,
  defaultFlowLayout,
  type FlowLayout
} from '@salpland/editor-flow'
import type { FlowDrag } from './gestures'
import type { FlowLibraryPlacement } from './library'
import type { FlowComponentCategory } from '@salpland/editor-flow'
import { flowEditorViewState } from '../flowEditorState'

/** One canonical command draft; native publication is a separate immutable view. */
export function createFlowState(props: FlowEditorWorkspaceProps) {
  const initialViewState = flowEditorViewState(props.viewState)
  const initial = {
    parsedValue: null as unknown,
    parseError: null as string | null,
    layoutError: null as string | null,
    layout: defaultFlowLayout() as FlowLayout,
    viewport: { ...initialViewState.viewport },
    layoutInitialized: false,
    layoutDirty: false,
    layoutRecoveryApproved: false,
    draftNodes: (initialViewState.flowLayoutPending
      ? initialViewState.flowDraftNodes
      : []) as FlowDraftNode[],
    componentEventPorts: new Map<string, FlowEventPortDefinition[]>(),
    closing: false,
    selectedNodeId: initialViewState.selectedNodeId as string | null,
    selectedNodeIds: new Set(initialViewState.selectedNodeIds) as Set<string>,
    selectedGroupId: null as string | null,
    selectedEdgeId: null as string | null,
    hoveredNodeId: null as string | null,
    optimisticPropertyValues: new Map<string, unknown>(),
    canvas: null as HTMLElement | null,
    minimapVisible: initialViewState.flowMinimapVisible,
    snapToGrid: initialViewState.flowSnapToGrid,
    groupDialog: null as {
      mode: 'create' | 'rename'
      targetId?: string
      connect?: PendingPort
    } | null,
    groupNameDraft: '',
    groupDialogError: null as string | null,
    eventDialogOpen: false,
    eventNameDraft: '',
    eventDialogError: null as string | null,
    dragging: null as FlowDrag | null,
    suppressNextNodeClick: false,
    panning: null as {
      x: number
      y: number
      viewportX: number
      viewportY: number
      moved: boolean
    } | null,
    marquee: null as { x: number; y: number; startX: number; startY: number } | null,
    connectionError: null as string | null,
    quickAdd: null as FlowQuickAddState | null,
    contextTarget: null as FlowContextTarget | null,
    lastPointer: null as FlowPoint | null,
    connectingPort: null as PendingPort | null,
    connectionLayoutSnapshot: null as Pick<FlowLayout, 'nodes' | 'groups'> | null,
    connectionPointer: null as FlowPoint | null,
    connectionStart: null as FlowPoint | null,
    disconnectingPortId: null as string | null,
    receiverSelectedEdgeId: null as string | null,
    query: initialViewState.flowLibraryQuery,
    librarySections: { ...initialViewState.librarySections },
    componentCategorySections: { ...initialViewState.componentCategorySections } as Record<
      FlowComponentCategory,
      boolean
    >,
    componentFavorites: [...initialViewState.flowComponentFavorites],
    recentComponents: [...initialViewState.flowRecentComponents],
    componentLibraryFilter: initialViewState.flowComponentFilter,
    librarySearchContainer: null as HTMLElement | null,
    searchIndex: -1,
    draggingPlacement: null as FlowLibraryPlacement | null
  }
  let current = initial
  const [read, publish] = createSignal(initial)
  const update = (change: (draft: typeof initial) => void) => {
    const next = { ...current }
    change(next)
    if (
      Object.keys(next).every(key => Object.is(Reflect.get(next, key), Reflect.get(current, key)))
    )
      return
    current = next
    publish(next)
  }
  const snapshot = () => current
  const [canvasWidth, setCanvasWidth] = createSignal(0)
  const [canvasHeight, setCanvasHeight] = createSignal(0)
  createEffect(
    () => read().canvas,
    element => {
      if (!element) return
      const measure = () => {
        setCanvasWidth(element.clientWidth)
        setCanvasHeight(element.clientHeight)
      }
      measure()
      if (typeof ResizeObserver === 'undefined') return
      const observer = new ResizeObserver(measure)
      observer.observe(element)
      return () => observer.disconnect()
    }
  )
  return {
    initialViewState,
    snapshot,
    update,
    canvasWidth,
    canvasHeight,
    parsedValue: createMemo(() => read().parsedValue),
    parseError: createMemo(() => read().parseError),
    layoutError: createMemo(() => read().layoutError),
    layout: createMemo(() => read().layout),
    viewport: createMemo(() => read().viewport),
    draftNodes: createMemo(() => read().draftNodes),
    componentEventPorts: createMemo(() => read().componentEventPorts),
    selectedNodeId: createMemo(() => read().selectedNodeId),
    selectedNodeIds: createMemo(() => read().selectedNodeIds),
    selectedGroupId: createMemo(() => read().selectedGroupId),
    selectedEdgeId: createMemo(() => read().selectedEdgeId),
    hoveredNodeId: createMemo(() => read().hoveredNodeId),
    optimisticPropertyValues: createMemo(() => read().optimisticPropertyValues),
    canvas: createMemo(() => read().canvas),
    minimapVisible: createMemo(() => read().minimapVisible),
    snapToGrid: createMemo(() => read().snapToGrid),
    groupDialog: createMemo(() => read().groupDialog),
    groupNameDraft: createMemo(() => read().groupNameDraft),
    groupDialogError: createMemo(() => read().groupDialogError),
    eventDialogOpen: createMemo(() => read().eventDialogOpen),
    eventNameDraft: createMemo(() => read().eventNameDraft),
    eventDialogError: createMemo(() => read().eventDialogError),
    dragging: createMemo(() => read().dragging),
    panning: createMemo(() => read().panning),
    marquee: createMemo(() => read().marquee),
    connectionError: createMemo(() => read().connectionError),
    quickAdd: createMemo(() => read().quickAdd),
    contextTarget: createMemo(() => read().contextTarget),
    lastPointer: createMemo(() => read().lastPointer),
    connectingPort: createMemo(() => read().connectingPort),
    connectionPointer: createMemo(() => read().connectionPointer),
    disconnectingPortId: createMemo(() => read().disconnectingPortId),
    receiverSelectedEdgeId: createMemo(() => read().receiverSelectedEdgeId),
    query: createMemo(() => read().query),
    librarySections: createMemo(() => read().librarySections),
    componentCategorySections: createMemo(() => read().componentCategorySections),
    componentFavorites: createMemo(() => read().componentFavorites),
    recentComponents: createMemo(() => read().recentComponents),
    componentLibraryFilter: createMemo(() => read().componentLibraryFilter),
    searchIndex: createMemo(() => read().searchIndex),
    draggingPlacement: createMemo(() => read().draggingPlacement)
  }
}

export type FlowState = ReturnType<typeof createFlowState>
