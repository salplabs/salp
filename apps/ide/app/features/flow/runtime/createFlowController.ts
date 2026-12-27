import { createEditorPanelLayout } from '~/workbench/panels/createEditorPanelLayout'
import {
  createMemo as computed,
  createEffect,
  onCleanup as onScopeDispose,
  untrack
} from '@solidjs/signals'
import { whenSettled as nextTick } from '~/runtime/settled'
import { createFlowHandle } from './handle'
import type { FlowEditorWorkspaceProps } from './contracts'

import { createFlowState } from './state'
import { createFlowDocuments } from './documents'
import { createFlowPersistence } from './persistence'
import { createFlowEntityCreation } from './entityCreation'
import { flowFields } from './fields'
import { createFlowCanvasProjection } from './canvasProjection'
import { createFlowCommands } from './commands'

import type { EditorPaneHandle } from '~/workbench/editor/editorRegistry'
import {
  computeFlowCanvasGeometry,
  flowDraftFor,
  flowGraphIndex,
  type FlowConnectionContext,
  isFlowResponseNode,
  readViewStateLayout,
  type FlowLocalState,
  buildFlowGraph,
  flowNodeAt,
  type FlowCanvasGeometry,
  type FlowDraftNode,
  type FlowEventPortDefinition,
  type FlowGraph,
  type FlowLayout,
  type FlowNode,
  serializeFlowLayoutDocument
} from '@salpland/editor-flow'
import { normalizeDocumentPath } from '~/workbench/editor/documentIdentity'
import { lastPointerSegmentOf } from '@salpland/json-source'
import { cloneFlowDraftNodes, cloneFlowLayout, extendFlowLayout } from '../flowLayoutReconcile'
import { readLayouts } from '../flowLayoutPersistence'
import {
  closeHeadlessLspDocument,
  syncHeadlessLspDocument,
  type HeadlessLspDocumentState
} from '~/workbench/lsp/headlessLspDocument'
import { FLOW_PANEL_DESCRIPTORS } from '../flowPanels'
import { getFlowClipboard } from '../flowClipboard'
import type { FlowEditorViewState } from '../flowEditorState'
import { FlowEditingSession } from '../flowTransactions'
import type { FlowQuickAddSources } from '../flowQuickAdd'
import { createFlowLibrary } from './library'
import { buildFlowScratchDocument } from '../flowLspScratch'
import { lspScratchUri } from '~/workbench/lsp/lspScratch'
import { createFlowSchemas } from './schemas'
import { createFlowConnections } from './connections'
import { createFlowCanvasEdits } from './canvasEdits'
import {
  buildFlowContextMenu,
  type FlowContextMenuSubject,
  type FlowMenuItem
} from '../flowContextMenu'
import {
  flowEntityStats,
  flowEventGroupChanges,
  flowEventResponseCount,
  flowEventTriggers,
  flowGroupComponentCount,
  flowGroupReferences
} from '../flowInspectorModel'

export type { FlowEditorWorkspaceProps, FlowQuickAddState, FlowContextTarget } from './contracts'

const ROOT_GROUP_LABEL = 'Root components'

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Compose the application editor: canonical documents, history, LSP and view services. */
export function createFlowController(
  props: FlowEditorWorkspaceProps,
  ctx: { expose(handle: EditorPaneHandle): void }
) {
  const {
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
  } = createFlowDocuments({
    get parseGeneration() {
      return parseGeneration
    },
    set parseGeneration(value) {
      parseGeneration = value
    },
    get props() {
      return props
    },
    get parsedValue() {
      return commandState.snapshot().parsedValue
    },
    set parsedValue(value) {
      commandState.update(_flowDraft => {
        _flowDraft.parsedValue = value
      })
    },
    get parseError() {
      return commandState.snapshot().parseError
    },
    set parseError(value) {
      commandState.update(_flowDraft => {
        _flowDraft.parseError = value
      })
    },
    get draftNodes() {
      return commandState.snapshot().draftNodes
    },
    set draftNodes(value) {
      commandState.update(_flowDraft => {
        _flowDraft.draftNodes = value
      })
    },
    get layout() {
      return commandState.snapshot().layout
    },
    set layout(value) {
      commandState.update(_flowDraft => {
        _flowDraft.layout = value
      })
    },
    get viewport() {
      return commandState.snapshot().viewport
    },
    set viewport(value) {
      commandState.update(_flowDraft => {
        _flowDraft.viewport = value
      })
    },
    get selectedNodeId() {
      return commandState.snapshot().selectedNodeId
    },
    set selectedNodeId(value) {
      commandState.update(_flowDraft => {
        _flowDraft.selectedNodeId = value
      })
    },
    get selectedNodeIds() {
      return commandState.snapshot().selectedNodeIds
    },
    set selectedNodeIds(value) {
      commandState.update(_flowDraft => {
        _flowDraft.selectedNodeIds = value
      })
    },
    get selectedGroupId() {
      return commandState.snapshot().selectedGroupId
    },
    set selectedGroupId(value) {
      commandState.update(_flowDraft => {
        _flowDraft.selectedGroupId = value
      })
    },
    get selectedEdgeId() {
      return commandState.snapshot().selectedEdgeId
    },
    set selectedEdgeId(value) {
      commandState.update(_flowDraft => {
        _flowDraft.selectedEdgeId = value
      })
    },
    get draftsInitializedKey() {
      return draftsInitializedKey
    },
    set draftsInitializedKey(value) {
      draftsInitializedKey = value
    },
    get layoutKey() {
      return layoutKey
    },
    get emitState() {
      return emitState
    },
    get markLayoutDirty() {
      return markLayoutDirty
    },
    get flowSession() {
      return flowSession
    },
    get layoutError() {
      return commandState.snapshot().layoutError
    },
    set layoutError(value) {
      commandState.update(_flowDraft => {
        _flowDraft.layoutError = value
      })
    },
    get graph() {
      return commandGraph
    },
    get layoutDirty() {
      return commandState.snapshot().layoutDirty
    },
    set layoutDirty(value) {
      commandState.update(_flowDraft => {
        _flowDraft.layoutDirty = value
      })
    },
    get layoutInitialized() {
      return commandState.snapshot().layoutInitialized
    },
    set layoutInitialized(value) {
      commandState.update(_flowDraft => {
        _flowDraft.layoutInitialized = value
      })
    },
    get nextTick() {
      return nextTick
    },
    get fitView() {
      return fitView
    },
    get layoutDocumentKey() {
      return layoutDocumentKey
    },
    set layoutDocumentKey(value) {
      layoutDocumentKey = value
    }
  })
  const { persistTransientState, flush, revert, beforeClose } = createFlowPersistence({
    get closing() {
      return commandState.snapshot().closing
    },
    set closing(value) {
      commandState.update(_flowDraft => {
        _flowDraft.closing = value
      })
    },
    get layoutDirty() {
      return commandState.snapshot().layoutDirty
    },
    set layoutDirty(value) {
      commandState.update(_flowDraft => {
        _flowDraft.layoutDirty = value
      })
    },
    get props() {
      return props
    },
    get transientLayoutCommit() {
      return transientLayoutCommit
    },
    set transientLayoutCommit(value) {
      transientLayoutCommit = value
    },
    get layoutRevision() {
      return layoutRevision
    },
    get layoutKey() {
      return layoutKey
    },
    get layout() {
      return commandState.snapshot().layout
    },
    get viewport() {
      return commandState.snapshot().viewport
    },
    get draftNodes() {
      return commandState.snapshot().draftNodes
    },
    set draftNodes(value) {
      commandState.update(_flowDraft => {
        _flowDraft.draftNodes = value
      })
    },
    get layoutRecoveryApproved() {
      return commandState.snapshot().layoutRecoveryApproved
    },
    set layoutRecoveryApproved(value) {
      commandState.update(_flowDraft => {
        _flowDraft.layoutRecoveryApproved = value
      })
    },
    get layoutError() {
      return commandState.snapshot().layoutError
    },
    set layoutError(value) {
      commandState.update(_flowDraft => {
        _flowDraft.layoutError = value
      })
    },
    get emitState() {
      return emitState
    },
    get flowSession() {
      return flowSession
    },
    get layoutDocumentKey() {
      return layoutDocumentKey
    },
    set layoutDocumentKey(value) {
      layoutDocumentKey = value
    },
    get draftsInitializedKey() {
      return draftsInitializedKey
    },
    set draftsInitializedKey(value) {
      draftsInitializedKey = value
    },
    get layoutInitialized() {
      return commandState.snapshot().layoutInitialized
    },
    set layoutInitialized(value) {
      commandState.update(_flowDraft => {
        _flowDraft.layoutInitialized = value
      })
    },
    get setSelection() {
      return setSelection
    },
    get selectedGroupId() {
      return commandState.snapshot().selectedGroupId
    },
    set selectedGroupId(value) {
      commandState.update(_flowDraft => {
        _flowDraft.selectedGroupId = value
      })
    },
    get selectedEdgeId() {
      return commandState.snapshot().selectedEdgeId
    },
    set selectedEdgeId(value) {
      commandState.update(_flowDraft => {
        _flowDraft.selectedEdgeId = value
      })
    },
    get connectionError() {
      return commandState.snapshot().connectionError
    },
    set connectionError(value) {
      commandState.update(_flowDraft => {
        _flowDraft.connectionError = value
      })
    },
    get nextTick() {
      return nextTick
    },
    get parseLayout() {
      return parseLayout
    },
    get parseSource() {
      return parseSource
    },
    get cancelConnection() {
      return cancelConnection
    },
    get externalDocument() {
      return externalDocument
    },
    set externalDocument(value) {
      externalDocument = value
    },
    get scratchDocument() {
      return scratchDocument
    },
    set scratchDocument(value) {
      scratchDocument = value
    }
  })
  const { addComponent, snapPoint, placeSchemaEventResponse, placeLibraryItem } =
    createFlowEntityCreation({
      get groupAt() {
        return groupAt
      },
      get selectedNode() {
        return commandSelectedNode
      },
      get selectedGroupId() {
        return commandState.snapshot().selectedGroupId
      },
      get graphIndex() {
        return commandGraphIndex
      },
      get rootGroup() {
        return commandRootGroup
      },
      get props() {
        return props
      },
      get parsedValue() {
        return commandState.snapshot().parsedValue
      },
      get graph() {
        return commandGraph
      },
      get focusLibraryNode() {
        return focusLibraryNode
      },
      get connectionError() {
        return commandState.snapshot().connectionError
      },
      set connectionError(value) {
        commandState.update(_flowDraft => {
          _flowDraft.connectionError = value
        })
      },
      get geometry() {
        return commandGeometry
      },
      get commitAndSelect() {
        return commitAndSelect
      },
      get library() {
        return library
      },
      get snapToGrid() {
        return commandState.snapshot().snapToGrid
      },
      get captureFlowLocalState() {
        return captureFlowLocalState
      },
      get setDrafts() {
        return setDrafts
      },
      get draftNodes() {
        return commandState.snapshot().draftNodes
      },
      get viewport() {
        return commandState.snapshot().viewport
      },
      get canvasSize() {
        return canvasSize
      },
      get layout() {
        return commandState.snapshot().layout
      },
      set layout(value) {
        commandState.update(_flowDraft => {
          _flowDraft.layout = value
        })
      },
      get setSelection() {
        return setSelection
      },
      get selectedEdgeId() {
        return commandState.snapshot().selectedEdgeId
      },
      set selectedEdgeId(value) {
        commandState.update(_flowDraft => {
          _flowDraft.selectedEdgeId = value
        })
      },
      get markLayoutDirty() {
        return markLayoutDirty
      },
      get emitState() {
        return emitState
      },
      get recordLocalFlowMutation() {
        return recordLocalFlowMutation
      },
      get nextTick() {
        return nextTick
      },
      get fitSelection() {
        return fitSelection
      },
      get addEvent() {
        return addEvent
      }
    })
  const commands = createFlowCommands({
    get selectedNodeIds() {
      return commandState.snapshot().selectedNodeIds
    },
    set selectedNodeIds(value) {
      commandState.update(_flowDraft => {
        _flowDraft.selectedNodeIds = value
      })
    },
    get selectedNodeId() {
      return commandState.snapshot().selectedNodeId
    },
    set selectedNodeId(value) {
      commandState.update(_flowDraft => {
        _flowDraft.selectedNodeId = value
      })
    },
    get disconnectingPortId() {
      return commandState.snapshot().disconnectingPortId
    },
    set disconnectingPortId(value) {
      commandState.update(_flowDraft => {
        _flowDraft.disconnectingPortId = value
      })
    },
    get selectedEdgeId() {
      return commandState.snapshot().selectedEdgeId
    },
    set selectedEdgeId(value) {
      commandState.update(_flowDraft => {
        _flowDraft.selectedEdgeId = value
      })
    },
    get graph() {
      return commandGraph
    },
    get selectedGroupId() {
      return commandState.snapshot().selectedGroupId
    },
    set selectedGroupId(value) {
      commandState.update(_flowDraft => {
        _flowDraft.selectedGroupId = value
      })
    },
    get emitState() {
      return emitState
    },
    get receiverSelectedEdgeId() {
      return commandState.snapshot().receiverSelectedEdgeId
    },
    set receiverSelectedEdgeId(value) {
      commandState.update(_flowDraft => {
        _flowDraft.receiverSelectedEdgeId = value
      })
    },
    get nodeViews() {
      return nodeViews
    },
    get selectedNode() {
      return commandSelectedNode
    },
    get layout() {
      return commandState.snapshot().layout
    },
    set layout(value) {
      commandState.update(_flowDraft => {
        _flowDraft.layout = value
      })
    },
    get markLayoutDirty() {
      return markLayoutDirty
    },
    get nextTick() {
      return nextTick
    },
    get fitSelection() {
      return fitSelection
    },
    get geometry() {
      return commandGeometry
    },
    get viewport() {
      return commandState.snapshot().viewport
    },
    set viewport(value) {
      commandState.update(_flowDraft => {
        _flowDraft.viewport = value
      })
    },
    get canvasSize() {
      return canvasSize
    },
    get hiddenNodeIds() {
      return hiddenNodeIds
    },
    get setViewport() {
      return setViewport
    },
    get canvasCenter() {
      return canvasCenter
    },
    get canvas() {
      return commandState.snapshot().canvas
    },
    get canvasPoint() {
      return canvasPoint
    },
    get captureFlowLocalState() {
      return captureFlowLocalState
    },
    get recordLocalFlowMutation() {
      return recordLocalFlowMutation
    },
    get collapsedNodes() {
      return collapsedNodes
    },
    get localGesture() {
      return localGesture
    },
    get graphIndex() {
      return commandGraphIndex
    },
    get layoutRecoveryApproved() {
      return commandState.snapshot().layoutRecoveryApproved
    },
    set layoutRecoveryApproved(value) {
      commandState.update(_flowDraft => {
        _flowDraft.layoutRecoveryApproved = value
      })
    },
    get layoutError() {
      return commandState.snapshot().layoutError
    },
    set layoutError(value) {
      commandState.update(_flowDraft => {
        _flowDraft.layoutError = value
      })
    },
    get draftNodes() {
      return commandState.snapshot().draftNodes
    },
    get layoutInitialized() {
      return commandState.snapshot().layoutInitialized
    },
    set layoutInitialized(value) {
      commandState.update(_flowDraft => {
        _flowDraft.layoutInitialized = value
      })
    },
    get props() {
      return props
    },
    get alignableSelection() {
      return alignableSelection
    },
    get snapToGrid() {
      return commandState.snapshot().snapToGrid
    },
    set snapToGrid(value) {
      commandState.update(_flowDraft => {
        _flowDraft.snapToGrid = value
      })
    },
    get minimapVisible() {
      return commandState.snapshot().minimapVisible
    },
    set minimapVisible(value) {
      commandState.update(_flowDraft => {
        _flowDraft.minimapVisible = value
      })
    },
    get dragging() {
      return commandState.snapshot().dragging
    },
    set dragging(value) {
      commandState.update(_flowDraft => {
        _flowDraft.dragging = value
      })
    },
    get closeTransientUi() {
      return closeTransientUi
    },
    get suppressNextNodeClick() {
      return commandState.snapshot().suppressNextNodeClick
    },
    set suppressNextNodeClick(value) {
      commandState.update(_flowDraft => {
        _flowDraft.suppressNextNodeClick = value
      })
    },
    get selectGroup() {
      return selectGroup
    },
    get connectingPort() {
      return commandState.snapshot().connectingPort
    },
    set connectingPort(value) {
      commandState.update(_flowDraft => {
        _flowDraft.connectingPort = value
      })
    },
    get selectNode() {
      return selectNode
    },
    get panelLayout() {
      return panelLayout
    },
    get panning() {
      return commandState.snapshot().panning
    },
    set panning(value) {
      commandState.update(_flowDraft => {
        _flowDraft.panning = value
      })
    },
    get hoveredNodeId() {
      return commandState.snapshot().hoveredNodeId
    },
    set hoveredNodeId(value) {
      commandState.update(_flowDraft => {
        _flowDraft.hoveredNodeId = value
      })
    },
    get lastPointer() {
      return commandState.snapshot().lastPointer
    },
    set lastPointer(value) {
      commandState.update(_flowDraft => {
        _flowDraft.lastPointer = value
      })
    },
    get connectionPointer() {
      return commandState.snapshot().connectionPointer
    },
    set connectionPointer(value) {
      commandState.update(_flowDraft => {
        _flowDraft.connectionPointer = value
      })
    },
    get marquee() {
      return commandState.snapshot().marquee
    },
    set marquee(value) {
      commandState.update(_flowDraft => {
        _flowDraft.marquee = value
      })
    },
    get connectionGenerationValue() {
      return connectionGenerationValue
    },
    get connectionStart() {
      return commandState.snapshot().connectionStart
    },
    set connectionStart(value) {
      commandState.update(_flowDraft => {
        _flowDraft.connectionStart = value
      })
    },
    get clearConnectionSnapshot() {
      return clearConnectionSnapshot
    },
    get openQuickAddForConnection() {
      return openQuickAddForConnection
    },
    get toWorld() {
      return toWorld
    },
    get reparentSelected() {
      return reparentSelected
    },
    get setSelection() {
      return setSelection
    },
    get clearSelection() {
      return clearSelection
    },
    get openQuickAdd() {
      return openQuickAdd
    },
    get flowSession() {
      return flowSession
    },
    get optimisticPropertyGeneration() {
      return optimisticPropertyGeneration
    },
    set optimisticPropertyGeneration(value) {
      optimisticPropertyGeneration = value
    },
    get optimisticPropertyGenerations() {
      return optimisticPropertyGenerations
    },
    get optimisticPropertyValues() {
      return commandState.snapshot().optimisticPropertyValues
    },
    set optimisticPropertyValues(value) {
      commandState.update(_flowDraft => {
        _flowDraft.optimisticPropertyValues = value
      })
    },
    get parseSource() {
      return parseSource
    },
    get setDrafts() {
      return setDrafts
    },
    get draftForNode() {
      return draftForNode
    },
    get groupNameDraft() {
      return commandState.snapshot().groupNameDraft
    },
    set groupNameDraft(value) {
      commandState.update(_flowDraft => {
        _flowDraft.groupNameDraft = value
      })
    },
    get groupDialogError() {
      return commandState.snapshot().groupDialogError
    },
    set groupDialogError(value) {
      commandState.update(_flowDraft => {
        _flowDraft.groupDialogError = value
      })
    },
    get groupDialog() {
      return commandState.snapshot().groupDialog
    },
    set groupDialog(value) {
      commandState.update(_flowDraft => {
        _flowDraft.groupDialog = value
      })
    },
    get commitSource() {
      return commitSource
    },
    get groupConnectionEdit() {
      return groupConnectionEdit
    },
    get snapPoint() {
      return snapPoint
    },
    get eventConnectionEdit() {
      return eventConnectionEdit
    },
    get commitAndSelect() {
      return commitAndSelect
    },
    get eventNameDraft() {
      return commandState.snapshot().eventNameDraft
    },
    set eventNameDraft(value) {
      commandState.update(_flowDraft => {
        _flowDraft.eventNameDraft = value
      })
    },
    get eventDialogError() {
      return commandState.snapshot().eventDialogError
    },
    set eventDialogError(value) {
      commandState.update(_flowDraft => {
        _flowDraft.eventDialogError = value
      })
    },
    get eventDialogOpen() {
      return commandState.snapshot().eventDialogOpen
    },
    set eventDialogOpen(value) {
      commandState.update(_flowDraft => {
        _flowDraft.eventDialogOpen = value
      })
    },
    get connectionError() {
      return commandState.snapshot().connectionError
    },
    set connectionError(value) {
      commandState.update(_flowDraft => {
        _flowDraft.connectionError = value
      })
    },
    get deleteSelectedEdge() {
      return deleteSelectedEdge
    },
    get selectedNodes() {
      return commandSelectedNodes
    },
    get restoreFlowLocalState() {
      return restoreFlowLocalState
    },
    get parsedValue() {
      return commandState.snapshot().parsedValue
    },
    get selectedEdge() {
      return commandSelectedEdge
    },
    get canDeleteSelectedEdge() {
      return canDeleteSelectedEdge
    },
    get rootGroup() {
      return commandRootGroup
    },
    get contextTarget() {
      return commandState.snapshot().contextTarget
    },
    set contextTarget(value) {
      commandState.update(_flowDraft => {
        _flowDraft.contextTarget = value
      })
    },
    get quickAdd() {
      return commandState.snapshot().quickAdd
    },
    set quickAdd(value) {
      commandState.update(_flowDraft => {
        _flowDraft.quickAdd = value
      })
    },
    get portOf() {
      return portOf
    },
    get addComponent() {
      return addComponent
    },
    get connectPorts() {
      return connectPorts
    },
    get selectNodeById() {
      return selectNodeById
    },
    get addEvent() {
      return addEvent
    },
    get createGroup() {
      return createGroup
    },
    get placeSchemaEventResponse() {
      return placeSchemaEventResponse
    },
    get library() {
      return library
    },
    get placeLibraryItem() {
      return placeLibraryItem
    }
  })
  const {
    setSelection,
    selectNode,
    selectNodeById,
    selectEdge,
    selectEdgeById,
    selectGroup,
    selectAllNodes,
    clearSelection,
    focusLibraryNode,
    fitView,
    fitSelection,
    zoomBy,
    resetZoom,
    relayout,
    isCollapsed,
    toggleCollapsed,
    expandAll,
    canToggleSelectionCollapsed,
    toggleSelectionCollapsed,
    nudgeSelection,
    alignSelection,
    toggleSnapToGrid,
    toggleMinimap,
    addWindowPointerListeners,
    removeWindowPointerListeners,
    revealInspector,
    groupAt,
    commitSource,
    commitAndSelect,
    addGroup,
    createGroup,
    renameGroup,
    addEvent,
    addNewEvent,
    deleteSelection,
    canDuplicateSelection,
    duplicateSelected,
    canCopySelection,
    copySelection,
    canDeleteSelection,
    pasteClipboard,
    reparentSelected,
    openQuickAdd,
    openQuickAddForConnection
  } = commands

  const commandState = createFlowState(props)
  const {
    initialViewState,
    parsedValue,
    componentEventPorts,
    selectedNodeId,
    optimisticPropertyValues,
    minimapVisible,
    snapToGrid,
    canvasWidth,
    canvasHeight
  } = commandState

  // ── Document, layout and drafts ─────────────────────────────────────────
  // Parsed documents are replaced wholesale; deep reactivity would only add
  // proxy overhead to every graph build.

  let layoutRevision = 0
  let layoutDocumentKey: string | null = null
  let draftsInitializedKey: string | null = null
  let parseGeneration = 0
  let externalDocument: HeadlessLspDocumentState = { workspace: null, uri: null }
  let scratchDocument: HeadlessLspDocumentState = { workspace: null, uri: null }
  const flowSession = new FlowEditingSession<
    FlowLocalState,
    Pick<
      FlowLocalState,
      'selectedNodeId' | 'selectedNodeIds' | 'selectedGroupId' | 'selectedEdgeId'
    >
  >({
    document: () => props.sourceResource,
    layout: () => props.layoutResource,
    layoutSource: (state, source) => {
      let layouts: ReturnType<typeof readLayouts>
      try {
        layouts = readLayouts(source)
      } catch (cause) {
        if (!commandState.snapshot().layoutRecoveryApproved) throw cause
        layouts = {}
      }
      return serializeFlowLayoutDocument({ ...layouts, [layoutKey()]: state.layout })
    },
    prepareSource: source => parseSource(source),
    view: ({ selectedNodeId, selectedNodeIds, selectedGroupId, selectedEdgeId }) => ({
      selectedNodeId,
      selectedNodeIds,
      selectedGroupId,
      selectedEdgeId
    }),
    restoreView: state => {
      commandState.update(_flowDraft => {
        _flowDraft.layoutDirty = false
      })
      parseLayout()
      commandState.update(_flowDraft => {
        _flowDraft.selectedNodeId = state.selectedNodeId
      })
      commandState.update(_flowDraft => {
        _flowDraft.selectedNodeIds = new Set(state.selectedNodeIds)
      })
      commandState.update(_flowDraft => {
        _flowDraft.selectedGroupId = state.selectedGroupId
      })
      commandState.update(_flowDraft => {
        _flowDraft.selectedEdgeId = state.selectedEdgeId
      })
      emitState()
    },
    committed: state => {
      if (flowLocalStatesEqual(state, captureFlowLocalState()))
        commandState.update(_flowDraft => {
          _flowDraft.layoutDirty = false
        })
      commandState.update(_flowDraft => {
        _flowDraft.layoutRecoveryApproved = false
      })
      emitState()
    },
    editable: () => !props.readonly && !commandState.snapshot().closing,
    capture: captureFlowLocalState,
    restore: restoreFlowLocalState,
    settle: () => nextTick(),
    conflict: () => {
      commandState.update(_flowDraft => {
        _flowDraft.connectionError =
          'The document changed while editing. Please try that action again.'
      })
    }
  })

  // Commands read the canonical snapshot, which can be ahead of the published
  // signals. Both sides go through the same owners below, so a revision's graph
  // and geometry are built once and pointer-only changes build neither.
  let documentGraph:
    | {
        parsed: unknown
        ports: Map<string, FlowEventPortDefinition[]>
        drafts: FlowDraftNode[]
        graph: FlowGraph
      }
    | undefined
  const graphFor = (
    parsed: unknown,
    ports: Map<string, FlowEventPortDefinition[]>,
    drafts: FlowDraftNode[]
  ) => {
    if (
      !documentGraph ||
      documentGraph.parsed !== parsed ||
      documentGraph.ports !== ports ||
      documentGraph.drafts !== drafts
    )
      documentGraph = {
        parsed,
        ports,
        drafts,
        graph: buildFlowGraph(parsed, { componentEventPorts: ports, draftNodes: drafts })
      }
    return documentGraph.graph
  }
  let canvasGeometry: FlowCanvasGeometry | undefined
  const geometryFor = (graph: FlowGraph, layout: FlowLayout, floating: ReadonlySet<string>) =>
    (canvasGeometry = computeFlowCanvasGeometry(graph, layout, {
      floating,
      previous: canvasGeometry
    }))
  const commandGraph = () => {
    const { parsedValue, componentEventPorts, draftNodes } = commandState.snapshot()
    return graphFor(parsedValue, componentEventPorts, draftNodes)
  }
  const commandGraphIndex = () => flowGraphIndex(commandGraph())
  const commandGeometry = () =>
    geometryFor(commandGraph(), commandState.snapshot().layout, untrack(floatingComponentIds))
  const commandSelectedNode = () => {
    const id = commandState.snapshot().selectedNodeId
    return id ? flowNodeAt(commandGraph(), id) : undefined
  }
  const commandSelectedEdge = () =>
    commandGraph().edges.find(edge => edge.id === commandState.snapshot().selectedEdgeId)
  const commandSelectedNodes = () =>
    [...commandState.snapshot().selectedNodeIds].flatMap(
      id => commandGraphIndex().nodes.get(id) ?? []
    )
  const commandRootGroup = () => commandGraph().groups[0]
  const graph = computed<FlowGraph>(() =>
    graphFor(
      commandState.parsedValue(),
      commandState.componentEventPorts(),
      commandState.draftNodes()
    )
  )
  const graphIndex = computed(() => flowGraphIndex(graph()))
  const NO_FLOATING: ReadonlySet<string> = new Set()
  /** A component dragged out of its card follows the pointer until it is dropped on a group. */
  const floatingComponentIds = computed<ReadonlySet<string>>(() => {
    const drag = commandState.dragging()
    const node = drag?.moved ? graphIndex().nodes.get(drag.nodeId) : undefined
    return node?.kind === 'component' ? new Set([node.id]) : NO_FLOATING
  })
  const geometry = computed(() =>
    geometryFor(graph(), commandState.layout(), floatingComponentIds())
  )
  // Persisted Flow sidecars use lowercase keys independently of resource identity.
  const layoutKey = () => normalizeDocumentPath(props.filePath).toLowerCase()

  // ── Selection and interaction state ─────────────────────────────────────

  const optimisticPropertyGenerations = new Map<string, number>()
  let optimisticPropertyGeneration = 0

  const panelLayout = createEditorPanelLayout(
    () => FLOW_PANEL_DESCRIPTORS,
    props.viewState?.panelLayout && typeof props.viewState.panelLayout === 'object'
      ? initialViewState.panelLayout
      : undefined,
    { onChange: () => emitState(), cache: props.panelCache }
  )

  const selectedNode = computed(() => {
    const id = commandState.selectedNodeId()
    return id ? flowNodeAt(graph(), id) : undefined
  })
  const selectedEdge = computed(() =>
    commandState.selectedEdgeId()
      ? graph().edges.find(edge => edge.id === commandState.selectedEdgeId())
      : undefined
  )
  const selectedNodes = computed(() =>
    [...commandState.selectedNodeIds()].flatMap(id => graphIndex().nodes.get(id) ?? [])
  )
  const groupChoices = computed(() => graph().groups.filter(group => !group.visualOnly))
  const sourceOnlyNodeCount = computed(
    () => graph().nodes.filter(node => node.kind === 'raw').length
  )
  const hasFlowContent = computed(
    () =>
      graph().nodes.some(node => node.kind !== 'group') ||
      graph().groups.some(group => !group.visualOnly && group.label !== ROOT_GROUP_LABEL)
  )
  const zoomPercent = computed(() => `${Math.round(commandState.viewport().scale * 100)}%`)
  const selectionSummary = computed(() =>
    commandState.selectedNodeIds().size > 1
      ? `${commandState.selectedNodeIds().size} nodes selected`
      : selectedNode()?.kind === 'event'
        ? (selectedNode()?.summary ?? '')
        : (selectedNode()?.label ?? '')
  )

  function draftForNode(node: FlowNode | undefined): FlowDraftNode | undefined {
    return flowDraftFor(node, commandState.snapshot().draftNodes)
  }

  function connectionContext(): FlowConnectionContext {
    return {
      graph: commandGraph(),
      drafts: commandState.snapshot().draftNodes,
      document: commandState.snapshot().parsedValue
    }
  }

  function portOf(nodeId: string, portId: string) {
    const entry = commandGraphIndex().ports.get(portId)
    return entry?.node.id === nodeId ? entry : undefined
  }

  // ── Library and schemas ─────────────────────────────────────────────────
  // Drafts and library probes are answered by the server from a hidden copy
  // of the entity; see flowLspScratch.ts.
  const scratch = computed(() =>
    buildFlowScratchDocument(
      commandState.parsedValue(),
      graph().rootPointer,
      commandState.draftNodes()
    )
  )
  const scratchUri = computed(() => (props.lspUri ? lspScratchUri(props.lspUri) : null))
  function syncScratchDocument() {
    if (commandState.snapshot().closing) return
    scratchDocument = syncHeadlessLspDocument(
      scratchDocument,
      props.lspWorkspace,
      scratchUri(),
      props.filePath,
      scratch().text
    )
  }
  createEffect(
    () => ({
      workspace: props.lspWorkspace,
      uri: scratchUri(),
      source: scratch().text,
      filePath: props.filePath
    }),
    input => {
      if (!commandState.snapshot().closing)
        scratchDocument = syncHeadlessLspDocument(
          scratchDocument,
          input.workspace,
          input.uri,
          input.filePath,
          input.source
        )
    }
  )

  const schemas = createFlowSchemas({
    props,
    graph,
    parsedValue,
    selectedNode,
    selectedNodeId,
    componentEventPorts,
    setComponentEventPorts: ports =>
      commandState.update(_flowDraft => {
        _flowDraft.componentEventPorts = ports
      }),
    optimisticValues: optimisticPropertyValues,
    scratch,
    scratchUri,
    syncScratch: syncScratchDocument
  })
  const library = createFlowLibrary(
    {
      initialViewState,
      graph,
      componentSchemaNames: schemas.componentSchemaNames,
      componentCatalogProperties: schemas.componentCatalogProperties,
      componentCatalogDynamicProperties: schemas.componentCatalogDynamicProperties,
      eventResponseCatalog: schemas.eventResponseCatalog,
      filterCatalog: schemas.filterCatalog,
      builtInEvents: schemas.builtInEvents,
      onChange: () => emitState()
    },
    commandState
  )
  const connections = createFlowConnections(
    {
      props,
      queryGraph: commandGraph,
      queryGraphIndex: commandGraphIndex,
      querySelectedEdge: commandSelectedEdge,
      graphIndex,
      selectedEdge,
      connectionContext,
      portOf,
      draftForNode,
      commitSource,
      captureFlowLocalState,
      localGesture,
      setDrafts,
      setSelection,
      markLayoutDirty,
      emitState,
      selectEdge,
      selectNode,
      beginPointerMode: () => {
        closeTransientUi()
        removeWindowPointerListeners()
        // A port is a separate interaction mode. Clear any node/canvas gesture
        // that may have started from a preceding pointer event.
        commandState.update(_flowDraft => {
          _flowDraft.dragging = null
        })
        commandState.update(_flowDraft => {
          _flowDraft.panning = null
        })
        commandState.update(_flowDraft => {
          _flowDraft.marquee = null
        })
      },
      trackPointer: addWindowPointerListeners,
      untrackPointer: removeWindowPointerListeners
    },
    commandState
  )
  const {
    canDeleteSelectedEdge,
    clearConnectionSnapshot,
    connectionGenerationValue,
    cancelConnection,
    connectPorts,
    eventConnectionEdit,
    groupConnectionEdit,
    changeSelectedEdgeOperation,
    deleteSelectedEdge
  } = connections

  // ── Visibility, geometry and canvas views ───────────────────────────────
  const canvasProjection = createFlowCanvasProjection({
    get layout() {
      return commandState.layout
    },
    get graph() {
      return graph
    },
    get selectedNodeIds() {
      return commandState.selectedNodeIds
    },
    get graphIndex() {
      return graphIndex
    },
    get connectingPort() {
      return commandState.connectingPort
    },
    get portOf() {
      return (nodeId: string, portId: string) => {
        const entry = graphIndex().ports.get(portId)
        return entry?.node.id === nodeId ? entry : undefined
      }
    },
    get connectionContext() {
      return () => ({ graph: graph(), drafts: commandState.draftNodes(), document: parsedValue() })
    },
    get geometry() {
      return geometry
    },
    get selectedNodeId() {
      return commandState.selectedNodeId
    },
    get hoveredNodeId() {
      return commandState.hoveredNodeId
    },
    get selectedEdgeId() {
      return commandState.selectedEdgeId
    },
    get canvasWidth() {
      return canvasWidth
    },
    get canvasHeight() {
      return canvasHeight
    },
    get viewport() {
      return commandState.viewport
    },
    get selectedGroupId() {
      return commandState.selectedGroupId
    },
    get canvas() {
      return commandState.canvas
    },
    get marquee() {
      return commandState.marquee
    },
    get connectionPointer() {
      return commandState.connectionPointer
    }
  })
  const {
    collapsedNodes,
    hiddenNodeIds,
    nodeViews,
    edgeViews,
    toWorld,
    canvasPoint,
    canvasSize,
    canvasCenter
  } = canvasProjection
  const componentDropGroupId = computed(() => {
    const drag = commandState.dragging()
    const pointer = commandState.lastPointer()
    if (!floatingComponentIds().size || !drag || !pointer) return null
    const node = graphIndex().nodes.get(drag.nodeId)
    return groupAt(toWorld(pointer), group => group.id === node?.groupId)?.id ?? null
  })
  const canvasEdits = createFlowCanvasEdits({
    props,
    queryGraph: commandGraph,
    geometry,
    commitSource,
    editComponentProperty: commands.editComponentProperty,
    draftForNode,
    updateDraft: commands.updateDraft,
    selectGroup,
    canvasSize,
    viewport: () => commandState.snapshot().viewport,
    setViewport,
    openQuickAdd: (screen, context) => commands.openQuickAdd(screen, context),
    openQuickAddForConnection: (pending, screen) =>
      commands.openQuickAddForConnection(pending, screen),
    selectedNodeId: () => commandState.snapshot().selectedNodeId,
    selectNodeById,
    hiddenNodeIds: () => hiddenNodeIds()
  })

  // ── Parsing and layout reconciliation ───────────────────────────────────

  /** Apply a layout-only gesture as one undoable local transaction. */

  createEffect(
    () => ({ source: props.modelValue, parser: props.parseJsonc ?? null }),
    input => void parseSource(input.source, input.parser)
  )
  createEffect(
    () => ({
      workspace: props.lspWorkspace,
      uri: props.lspUri,
      source: props.modelValue,
      filePath: props.filePath
    }),
    input => {
      externalDocument = syncHeadlessLspDocument(
        externalDocument,
        input.workspace,
        input.uri,
        input.filePath,
        input.source
      )
    }
  )
  createEffect(
    () => [props.layoutValue, props.filePath],
    () => untrack(parseLayout)
  )
  createEffect(
    graph,
    next =>
      untrack(() => {
        if (
          commandState.snapshot().selectedEdgeId &&
          !next.edges.some(edge => edge.id === commandState.snapshot().selectedEdgeId)
        )
          commandState.update(_flowDraft => {
            _flowDraft.selectedEdgeId = null
          })
        const index = flowGraphIndex(next)
        const validSelection = new Set(
          [...commandState.snapshot().selectedNodeIds].filter(id => index.nodes.has(id))
        )
        if (validSelection.size !== commandState.snapshot().selectedNodeIds.size)
          commandState.update(_flowDraft => {
            _flowDraft.selectedNodeIds = validSelection
          })
        if (
          commandState.snapshot().selectedNodeId &&
          !validSelection.has(commandState.snapshot().selectedNodeId!)
        )
          commandState.update(_flowDraft => {
            _flowDraft.selectedNodeId = [...validSelection][0] ?? null
          })
        if (
          commandState.snapshot().hoveredNodeId &&
          !index.nodes.has(commandState.snapshot().hoveredNodeId!)
        )
          commandState.update(_flowDraft => {
            _flowDraft.hoveredNodeId = null
          })
        if (!commandState.snapshot().layoutInitialized) {
          let { stored } = storedLayout()
          const pending = props.viewState?.flowLayoutPending === true
          if (pending)
            stored = readViewStateLayout(props.viewState?.flowLayoutDraft, layoutKey()) ?? stored
          applyStoredLayout(stored, pending)
          return
        }
        const extended = extendFlowLayout(
          next,
          commandState.snapshot().layout,
          commandState.snapshot().viewport,
          canvasSize()
        )
        if (extended) {
          commandState.update(_flowDraft => {
            _flowDraft.layout = extended
          })
          markLayoutDirty()
        }
      }),
    { defer: true }
  )
  createEffect(
    selectedNode,
    node => {
      commandState.update(_flowDraft => {
        _flowDraft.selectedGroupId = node?.groupId ?? (node?.kind === 'group' ? node.id : null)
      })
    },
    { defer: true }
  )

  // ── Pane state ──────────────────────────────────────────────────────────
  function emitState() {
    const state: FlowEditorViewState = {
      selectedNodeId: commandState.snapshot().selectedNodeId,
      selectedNodeIds: [...commandState.snapshot().selectedNodeIds],
      viewport: { ...commandState.snapshot().viewport },
      panelLayout: panelLayout.snapshot(),
      librarySections: { ...commandState.snapshot().librarySections },
      componentCategorySections: { ...commandState.snapshot().componentCategorySections },
      flowComponentFavorites: [...commandState.snapshot().componentFavorites],
      flowRecentComponents: [...commandState.snapshot().recentComponents],
      flowComponentFilter: commandState.snapshot().componentLibraryFilter,
      flowLibraryQuery: commandState.snapshot().query,
      flowMinimapVisible: commandState.snapshot().minimapVisible,
      flowSnapToGrid: commandState.snapshot().snapToGrid,
      flowDraftNodes: cloneFlowDraftNodes(commandState.snapshot().draftNodes),
      flowLayoutPending: commandState.snapshot().layoutDirty,
      flowLayoutDraft: {
        key: layoutKey(),
        layout: cloneFlowLayout(
          { ...commandState.snapshot().layout, viewport: { ...commandState.snapshot().viewport } },
          commandState.snapshot().draftNodes
        )
      }
    }
    props.onStateChange?.(state)
  }

  let pendingStateFrame: number | null = null
  function scheduleStateEmit() {
    if (pendingStateFrame !== null) return
    if (typeof window === 'undefined' || typeof window.requestAnimationFrame !== 'function') {
      emitState()
      return
    }
    pendingStateFrame = window.requestAnimationFrame(() => {
      pendingStateFrame = null
      emitState()
    })
  }

  /**
   * Mark the sidecar (layout, viewport, drafts) as needing persistence.
   * Pointer pan/drag fires far faster than the host can persist pane state,
   * so state snapshots are coalesced to one per frame.
   */
  function markLayoutDirty() {
    commandState.update(_flowDraft => {
      _flowDraft.layoutDirty = true
    })
    layoutRevision += 1
    scheduleStateEmit()
  }

  function setViewport(next: { x: number; y: number; scale: number }) {
    if (
      next.x === commandState.snapshot().viewport.x &&
      next.y === commandState.snapshot().viewport.y &&
      next.scale === commandState.snapshot().viewport.scale
    )
      return
    commandState.update(_flowDraft => {
      _flowDraft.viewport = next
    })
    markLayoutDirty()
  }

  // ── Selection ───────────────────────────────────────────────────────────

  // ── Viewport ────────────────────────────────────────────────────────────

  // ── Layout gestures ─────────────────────────────────────────────────────

  /** Card ids that alignment can move (groups move their children instead). */
  const alignableSelection = computed(() =>
    selectedNodes()
      .filter(node => node.kind !== 'group')
      .map(node => node.id)
  )

  // ── Pointer interaction ─────────────────────────────────────────────────

  /** Double-click reveals the inspector for the node. */

  // ── Source commits ──────────────────────────────────────────────────────

  /** Commit a source edit, then select the node it creates once the graph reflects it. */

  // ── Property editing ────────────────────────────────────────────────────

  /** Apply a visual-editor gesture from the component inspector. */

  /** Apply a visual-editor gesture to the selected response, filter or draft. */

  // ── Creating components, groups, events and responses ───────────────────

  /** Create a component group, optionally wiring a dropped add/remove connection to it. */

  /** Create a detached draft response or filter; returns its node id. */

  /** Library, quick-add and drag placements share one code path. */

  // ── Node operations ─────────────────────────────────────────────────────

  // ── Quick add, drag & drop, context menu ────────────────────────────────
  const quickAddSources = computed<FlowQuickAddSources>(() => ({
    components: library.componentLibrary(),
    builtInEvents: schemas.builtInEvents(),
    events: graph().nodes.filter(node => node.kind === 'event'),
    groups: groupChoices()
      .filter(group => group.label !== ROOT_GROUP_LABEL)
      .map(group => ({ id: group.id, name: lastPointerSegmentOf(group.pointer) })),
    responses: schemas.eventResponseCatalog().filter(entry => entry.name !== 'filters'),
    filters: schemas.filterCatalog()
  }))

  function onCanvasContextMenu(event: MouseEvent) {
    const element = event.target as HTMLElement
    const screen = canvasPoint(event)
    const world = toWorld(screen)
    const nodeId = element.closest('[data-flow-node-id]')?.getAttribute('data-flow-node-id')
    const groupId = element.closest('[data-flow-group-id]')?.getAttribute('data-flow-group-id')
    const edgeId = element.closest('[data-flow-edge-id]')?.getAttribute('data-flow-edge-id')
    closeTransientUi()
    if (nodeId) {
      if (!commandState.snapshot().selectedNodeIds.has(nodeId)) selectNodeById(nodeId)
      commandState.update(_flowDraft => {
        _flowDraft.contextTarget = { kind: 'node', nodeId, world, screen }
      })
    } else if (edgeId) {
      selectEdgeById(edgeId)
      commandState.update(_flowDraft => {
        _flowDraft.contextTarget = { kind: 'edge', edgeId, world, screen }
      })
    } else if (groupId) {
      const group = commandGraphIndex().groups.get(groupId)
      if (group) selectGroup(group)
      commandState.update(_flowDraft => {
        _flowDraft.contextTarget = { kind: 'group', groupId, world, screen }
      })
    } else {
      commandState.update(_flowDraft => {
        _flowDraft.contextTarget = { kind: 'canvas', world, screen }
      })
    }
  }

  const contextMenuItems = computed<FlowMenuItem[][]>(() => {
    const target = commandState.contextTarget()
    if (!target) return []
    const subject: FlowContextMenuSubject =
      target.kind === 'canvas'
        ? { kind: 'canvas' }
        : target.kind === 'edge'
          ? { kind: 'edge', edge: graph().edges.find(edge => edge.id === target.edgeId) }
          : {
              kind: 'node',
              node: flowNodeAt(graph(), target.kind === 'node' ? target.nodeId : target.groupId),
              group: graphIndex().groups.get(
                target.kind === 'node' ? target.nodeId : target.groupId
              )
            }
    const node = subject.kind === 'node' ? subject.node : undefined
    const group = subject.kind === 'node' ? subject.group : undefined
    const collapsible = Boolean(
      group || (node && (node.kind === 'event' || isFlowResponseNode(node)))
    )
    return buildFlowContextMenu(
      subject,
      {
        editable: props.readonly !== true,
        snapToGrid: commandState.snapToGrid(),
        hasClipboard: Boolean(getFlowClipboard()),
        selectionSize: commandState.selectedNodeIds().size,
        alignableCount: alignableSelection().length,
        canDuplicate: canDuplicateSelection(),
        canCopy: canCopySelection(),
        canDelete: canDeleteSelection(),
        canDeleteEdge: canDeleteSelectedEdge(),
        collapsed: group ? isCollapsed(group) : node ? isCollapsed(node) : false,
        collapsible
      },
      {
        quickAdd: () => openQuickAdd(target.screen),
        addEvent: addNewEvent,
        addGroup,
        paste: () => void pasteClipboard(),
        selectAll: selectAllNodes,
        fitView: () => fitView(),
        relayout,
        expandAll,
        toggleSnap: toggleSnapToGrid,
        inspect: revealInspector,
        focus: () => fitSelection(),
        renameGroup,
        renameEvent: revealInspector,
        duplicate: () => void duplicateSelected(),
        copy: () => {
          copySelection()
        },
        toggleCollapsed: () => {
          if (group) toggleCollapsed(group)
          else if (node) toggleCollapsed(node)
        },
        align: alignSelection,
        deleteSelection: () => void deleteSelection(),
        changeEdgeOperation: operation => void changeSelectedEdgeOperation(operation),
        deleteEdge: () => void deleteSelectedEdge()
      }
    )
  })

  // ── Inspector details ───────────────────────────────────────────────────
  const selectedKindId = (kind: FlowNode['kind']) => {
    const node = selectedNode()
    return node?.kind === kind ? node.id : null
  }
  const eventTriggeredBy = computed(() =>
    selectedKindId('event') ? flowEventTriggers(graph(), selectedKindId('event')!) : []
  )
  const eventResponseCount = computed(() =>
    selectedKindId('event') ? flowEventResponseCount(graph(), selectedKindId('event')!) : 0
  )
  const eventGroupChanges = computed(() =>
    selectedKindId('event') ? flowEventGroupChanges(graph(), selectedKindId('event')!) : []
  )
  const groupReferencedBy = computed(() =>
    selectedKindId('group') ? flowGroupReferences(graph(), selectedKindId('group')!) : []
  )
  const selectedGroupComponentCount = computed(() =>
    selectedKindId('group') ? flowGroupComponentCount(graph(), selectedKindId('group')!) : 0
  )
  const entityStats = computed(() => flowEntityStats(graph(), commandState.draftNodes().length))

  // ── Keyboard ────────────────────────────────────────────────────────────
  function closeTransientUi() {
    commandState.update(_flowDraft => {
      _flowDraft.contextTarget = null
    })
    if (commandState.snapshot().quickAdd)
      commandState.update(_flowDraft => {
        _flowDraft.quickAdd = null
      })
  }

  function onCanvasKeydown(event: KeyboardEvent) {
    const target = event.target as HTMLElement | null
    if (target?.matches('input, textarea, select, [contenteditable="true"]')) return
    if (event.key === ' ' && !event.metaKey && !event.ctrlKey && !event.altKey && !props.readonly) {
      // Space on a focused port/button activates it; on the canvas it opens quick add.
      if (target && target !== commandState.snapshot().canvas && target.closest('button')) return
      event.preventDefault()
      openQuickAdd()
      return
    }
    if (event.key !== 'Escape') return
    event.preventDefault()
    const hadTransientState = Boolean(
      commandState.snapshot().disconnectingPortId ||
      commandState.snapshot().connectingPort ||
      commandState.snapshot().selectedEdgeId ||
      commandState.snapshot().connectionError ||
      commandState.snapshot().quickAdd ||
      commandState.snapshot().contextTarget
    )
    if (hadTransientState) {
      cancelConnection()
      closeTransientUi()
      commandState.update(_flowDraft => {
        _flowDraft.selectedEdgeId = null
      })
      commandState.update(_flowDraft => {
        _flowDraft.disconnectingPortId = null
      })
      commandState.update(_flowDraft => {
        _flowDraft.connectionError = null
      })
      return
    }
    clearSelection()
  }

  function nextSearchMatch(direction = 1) {
    const matches = library.searchMatches()
    if (!matches.length) return
    const index = commandState.snapshot().searchIndex
    commandState.update(_flowDraft => {
      _flowDraft.searchIndex =
        index < 0
          ? direction < 0
            ? matches.length - 1
            : 0
          : (index + direction + matches.length) % matches.length
    })
    const node = matches[commandState.snapshot().searchIndex]
    if (node) focusLibraryNode(node)
  }

  function focusLibrarySearch(select = false) {
    commandState.update(_flowDraft => {
      _flowDraft.librarySections = { ...commandState.snapshot().librarySections, components: true }
    })
    panelLayout.setOpen('library', true)
    panelLayout.setCollapsed('library', false)
    panelLayout.setActiveMobileTab('library')
    emitState()
    void nextTick(() => {
      const input = commandState.snapshot().librarySearchContainer?.querySelector('input')
      input?.focus()
      if (select) input?.select()
    })
  }

  function onLibrarySearchKeydown(event: KeyboardEvent) {
    if (event.key === 'Enter') {
      event.preventDefault()
      nextSearchMatch(event.shiftKey ? -1 : 1)
    } else if (event.key === 'Escape' && commandState.snapshot().query) {
      event.preventDefault()
      commandState.update(_flowDraft => {
        _flowDraft.query = ''
      })
    }
  }

  // ── Persistence, history and lifecycle ──────────────────────────────────
  let transientLayoutCommit: Promise<boolean> | null = null

  const undo = () => flowSession.undo()
  const redo = () => flowSession.redo()

  onScopeDispose(() =>
    untrack(() => {
      // Teardown is cancellation, never a canvas drop. Calling onPointerUp here
      // could disconnect a singular event output while the pane is closing.
      cancelConnection()
      removeWindowPointerListeners()
      if (pendingStateFrame !== null && typeof window !== 'undefined') {
        window.cancelAnimationFrame(pendingStateFrame)
        pendingStateFrame = null
      }
      if (!commandState.snapshot().closing) {
        void persistTransientState().catch(error => {
          commandState.update(_flowDraft => {
            _flowDraft.layoutError = errorMessage(error)
          })
        })
      }
      commandState.update(_flowDraft => {
        _flowDraft.closing = true
      })
      externalDocument = closeHeadlessLspDocument(externalDocument)
      scratchDocument = closeHeadlessLspDocument(scratchDocument)
    })
  )

  const canPasteClipboard = () => props.readonly !== true && Boolean(getFlowClipboard())

  ctx.expose(
    createFlowHandle({
      panelLayout,
      props,
      focusLibrarySearch,
      selectAllNodes,
      fitView,
      fitSelection,
      relayout,
      expandAll,
      toggleSelectionCollapsed,
      nextSearchMatch,
      zoomBy,
      resetZoom,
      minimapVisible,
      snapToGrid,
      toggleMinimap,
      toggleSnapToGrid,
      openQuickAdd,
      alignSelection,
      nudgeSelection,
      navigateSelection: canvasEdits.navigate,
      addGroup,
      addNewEvent,
      deleteSelection,
      duplicateSelected,
      copySelection,
      pasteClipboard,
      alignableSelection,
      canDeleteSelection,
      canToggleSelectionCollapsed,
      canDuplicateSelection,
      canCopySelection,
      canPasteClipboard,
      beforeClose,
      flush,
      persistTransientState,
      undo,
      redo,
      flowSession,
      revert,
      get canvas() {
        return commandState.snapshot().canvas
      }
    })
  )

  const workspace = {
    commandState,
    ...flowFields(commandState, [
      'parseError',
      'layoutError',
      'draftNodes',
      'selectedNodeId',
      'selectedNodeIds',
      'selectedGroupId',
      'selectedEdgeId',
      'canvas',
      'canvasWidth',
      'canvasHeight',
      'viewport',
      'marquee',
      'minimapVisible',
      'snapToGrid',
      'connectionError',
      'quickAdd',
      'contextTarget',
      'groupDialog',
      'groupNameDraft',
      'groupDialogError',
      'eventDialogOpen',
      'eventNameDraft',
      'eventDialogError'
    ]),
    ...flowFields(commands, [
      'selectNode',
      'selectNodeById',
      'selectEdgeById',
      'selectGroup',
      'focusLibraryNode',
      'clearSelection',
      'onCanvasPointerDown',
      'onCanvasPointerTrack',
      'onCanvasWheel',
      'onCanvasDoubleClick',
      'libraryDragOver',
      'dropLibraryItem',
      'onGroupPointerDown',
      'onNodePointerDown',
      'onNodeClick',
      'onNodeDoubleClick',
      'onNodeHover',
      'zoomBy',
      'resetZoom',
      'fitView',
      'fitSelection',
      'navigateFromMinimap',
      'relayout',
      'resetLayout',
      'expandAll',
      'toggleGroupCollapsed',
      'toggleSelectionCollapsed',
      'canToggleSelectionCollapsed',
      'toggleMinimap',
      'toggleSnapToGrid',
      'alignSelection',
      'onGroupChange',
      'editComponentProperty',
      'applyComponentEdit',
      'applyResponseEdit',
      'renameSelectedEvent',
      'renameGroup',
      'addGroup',
      'addNewEvent',
      'addEvent',
      'deleteSelection',
      'duplicateSelected',
      'canDuplicateSelection',
      'canDeleteSelection',
      'copySelection',
      'canCopySelection',
      'openQuickAdd',
      'closeQuickAdd',
      'runQuickAdd',
      'closeGroupDialog',
      'submitGroupDialog',
      'closeEventDialog',
      'submitEventDialog'
    ]),
    ...flowFields(canvasProjection, [
      'zoomTier',
      'renderedNodeViews',
      'renderedEdgeViews',
      'visibleNodeCount',
      'groupViews',
      'marqueeStyle',
      'minimapItems',
      'connectingColor',
      'connectingDescription',
      'connectionPreviewPath'
    ]),
    ...flowFields(connections, [
      'selectedGroupEdge',
      'connectingPort',
      'disconnectingPortId',
      'disconnectingEdges',
      'canDeleteSelectedEdge',
      'edgeRemovalLabel',
      'disconnectReceivingEdge',
      'onPortClick',
      'onPortKeydown',
      'startConnection',
      'completeConnection',
      'cancelConnection',
      'changeSelectedEdgeWeight',
      'changeSelectedEdgeOperation'
    ]),
    get documentKey() {
      return props.documentKey
    },
    get filePath() {
      return props.filePath
    },
    get readonly() {
      return props.readonly
    },
    get onOpenSource() {
      return props.onOpenSource
    },
    get sourceResource() {
      return props.sourceResource
    },
    get layoutResource() {
      return props.layoutResource
    },
    graph,
    sourceOnlyNodeCount,
    hasFlowContent,
    selectedNode,
    selectedNodes,
    selectedEdge,
    selectionSummary,
    alignableSelection,
    panelLayout,
    zoomPercent,
    edgeCount: computed(() => edgeViews().length),
    onCanvasKeydown,
    onCanvasContextMenu,
    ...library,
    nextSearchMatch,
    onLibrarySearchKeydown,
    placeLibraryItem,
    ...schemas,
    groupChoices,
    eventTriggeredBy,
    eventResponseCount,
    eventGroupChanges,
    groupReferencedBy,
    selectedGroupComponentCount,
    entityStats,
    addComponent,
    quickAddSources,
    contextMenuItems,
    componentDropGroupId,
    floatingComponentId: computed(() => [...floatingComponentIds()][0] ?? null),
    focusIds: computed(() => {
      const chain = canvasProjection.focusChain()
      return chain ? [...chain].filter(id => !id.startsWith('chain:')) : null
    }),
    ...canvasEdits
  }
  return workspace
}
