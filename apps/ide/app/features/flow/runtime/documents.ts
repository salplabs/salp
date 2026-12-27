import type { Accessor } from '@solidjs/signals'

import {
  readViewStateLayout,
  type FlowLocalState,
  type FlowDraftNode,
  type FlowGraph,
  parseFlowLayoutDocument,
  type FlowLayout
} from '@salpland/editor-flow'
import { cloneFlowDraftNodes, cloneFlowLayout, mergeFlowLayout } from '../flowLayoutReconcile'
import { flowEditorViewState } from '../flowEditorState'
import type { FlowEditingSession } from '../flowTransactions'
import { flowError } from './errors'
import type { FlowEditorWorkspaceProps } from './createFlowController'

export type Dependencies = {
  parseGeneration: number
  props: FlowEditorWorkspaceProps
  parsedValue: unknown
  parseError: string | null
  draftNodes: FlowDraftNode[]
  layout: FlowLayout
  viewport: { x: number; y: number; scale: number }
  selectedNodeId: string | null
  selectedNodeIds: Set<string>
  selectedGroupId: string | null
  selectedEdgeId: string | null
  draftsInitializedKey: string | null
  layoutKey: Accessor<string>
  emitState: () => void
  markLayoutDirty: () => void
  flowSession: FlowEditingSession<
    FlowLocalState,
    Pick<
      FlowLocalState,
      'selectedNodeId' | 'selectedNodeIds' | 'selectedGroupId' | 'selectedEdgeId'
    >
  >
  layoutError: string | null
  graph: Accessor<FlowGraph>
  layoutDirty: boolean
  layoutInitialized: boolean
  nextTick: <T>(apply?: (() => T) | undefined) => Promise<T | void>
  fitView: (markDirty?: boolean) => void
  layoutDocumentKey: string | null
}
export function createFlowDocuments(deps: Dependencies) {
  // An edit parses its source before commit; the committed model value and the
  // post-commit refresh then repeat that text. Reuse the newest parse instead.
  let latest: { source: string; parser: unknown; generation: number; done: Promise<void> } | null =
    null
  function parseSource(
    source = deps.props.modelValue,
    parser = deps.props.parseJsonc ?? null
  ): Promise<void> {
    if (
      latest &&
      latest.source === source &&
      latest.parser === parser &&
      latest.generation === deps.parseGeneration
    )
      return latest.done
    const generation = ++deps.parseGeneration
    const done = (async () => {
      try {
        const next = parser ? await parser(source) : JSON.parse(source)
        if (generation !== deps.parseGeneration) return
        deps.parsedValue = next
        deps.parseError = null
      } catch (error) {
        if (generation !== deps.parseGeneration) return
        deps.parseError = flowError(error)
        deps.parsedValue = null
      }
    })()
    latest = { source, parser, generation, done }
    return done
  }

  function captureFlowLocalState(): FlowLocalState {
    return {
      draftNodes: cloneFlowDraftNodes(deps.draftNodes),
      layout: cloneFlowLayout({ ...deps.layout, viewport: { ...deps.viewport } }, deps.draftNodes),
      selectedNodeId: deps.selectedNodeId,
      selectedNodeIds: [...deps.selectedNodeIds],
      selectedGroupId: deps.selectedGroupId,
      selectedEdgeId: deps.selectedEdgeId
    }
  }

  function flowLocalStatesEqual(left: FlowLocalState, right: FlowLocalState): boolean {
    return JSON.stringify(left) === JSON.stringify(right)
  }

  function setDrafts(next: FlowDraftNode[]) {
    deps.draftNodes = next
    deps.draftsInitializedKey = deps.layoutKey()
    deps.layout = { ...deps.layout, draftNodes: cloneFlowDraftNodes(next) }
  }

  function restoreFlowLocalState(state: FlowLocalState) {
    const current = captureFlowLocalState()
    deps.draftNodes = cloneFlowDraftNodes(state.draftNodes)
    deps.layout = cloneFlowLayout(state.layout, state.draftNodes)
    deps.viewport = { ...state.layout.viewport }
    deps.selectedNodeId = state.selectedNodeId
    deps.selectedNodeIds = new Set(state.selectedNodeIds)
    deps.selectedGroupId = state.selectedGroupId
    deps.selectedEdgeId = state.selectedEdgeId
    if (flowLocalStatesEqual(current, state)) deps.emitState()
    else deps.markLayoutDirty()
  }

  function recordLocalFlowMutation(before: FlowLocalState): boolean {
    const after = captureFlowLocalState()
    if (flowLocalStatesEqual(before, after)) return false
    void deps.flowSession.recordLocal(before, after).catch(error => {
      deps.layoutError = flowError(error)
    })
    return true
  }

  function localGesture(change: () => void) {
    const before = captureFlowLocalState()
    change()
    deps.markLayoutDirty()
    recordLocalFlowMutation(before)
  }

  function restoreDraftNodes(stored: FlowLayout | undefined, force = false) {
    const key = deps.layoutKey()
    if (!force && deps.draftsInitializedKey === key) return
    const viewState = flowEditorViewState(deps.props.viewState)
    const hasPendingDraftSnapshot =
      !force && viewState.flowLayoutPending && Array.isArray(deps.props.viewState?.flowDraftNodes)
    // An optional sidecar starts empty while its canonical read is in flight.
    // Wait for that read before treating an empty draft list as authoritative.
    if (!hasPendingDraftSnapshot && !deps.props.layoutValue.trim()) return
    deps.draftNodes = cloneFlowDraftNodes(
      hasPendingDraftSnapshot ? viewState.flowDraftNodes : (stored?.draftNodes ?? [])
    )
    deps.draftsInitializedKey = key
  }

  function storedLayout(): { stored: FlowLayout | undefined; error: string | null } {
    try {
      return {
        stored: deps.props.layoutValue.trim()
          ? parseFlowLayoutDocument(deps.props.layoutValue).layouts[deps.layoutKey()]
          : undefined,
        error: null
      }
    } catch (error) {
      return { stored: undefined, error: flowError(error) }
    }
  }

  function applyStoredLayout(
    stored: FlowLayout | undefined,
    pending: boolean,
    forceDrafts = false
  ) {
    restoreDraftNodes(stored, forceDrafts)
    const merged = mergeFlowLayout(deps.graph(), stored, deps.draftNodes)
    deps.layout = merged.layout
    deps.layoutDirty = pending || merged.repaired
    deps.layoutInitialized = deps.graph().nodes.length > 0
    deps.viewport = { ...merged.layout.viewport }
    if (!stored && deps.graph().nodes.length) void deps.nextTick(() => deps.fitView(false))
  }

  function parseLayout() {
    const sameDocument = deps.layoutDocumentKey === deps.layoutKey()
    deps.layoutDocumentKey = deps.layoutKey()
    const read = storedLayout()
    let stored = read.stored
    deps.layoutError = read.error
    // A shared sidecar can publish while this pane is dragging or saving. Its
    // older snapshot must never replace newer local work waiting to be flushed.
    if (sameDocument && deps.layoutDirty) return
    const restorePending = !sameDocument && deps.props.viewState?.flowLayoutPending === true
    if (restorePending)
      stored =
        readViewStateLayout(deps.props.viewState?.flowLayoutDraft, deps.layoutKey()) ?? stored
    applyStoredLayout(stored, restorePending, sameDocument)
  }
  return {
    parseSource,
    captureFlowLocalState,
    flowLocalStatesEqual,
    setDrafts,
    restoreFlowLocalState,
    recordLocalFlowMutation,
    localGesture,
    storedLayout,
    applyStoredLayout,
    parseLayout
  }
}
