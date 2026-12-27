import type { Accessor } from '@solidjs/signals'

import type { FlowLocalState, FlowDraftNode, FlowLayout } from '@salpland/editor-flow'
import { cloneFlowLayout } from '../flowLayoutReconcile'
import { commitFlowLayout, revertFlowLayout } from '../flowLayoutPersistence'
import {
  closeHeadlessLspDocument,
  type HeadlessLspDocumentState
} from '~/workbench/lsp/headlessLspDocument'
import type { FlowEditingSession } from '../flowTransactions'
import { flowError } from './errors'
import type { FlowEditorWorkspaceProps } from './createFlowController'

export type Dependencies = {
  closing: boolean
  layoutDirty: boolean
  props: FlowEditorWorkspaceProps
  transientLayoutCommit: Promise<boolean> | null
  layoutRevision: number
  layoutKey: Accessor<string>
  layout: FlowLayout
  viewport: { x: number; y: number; scale: number }
  draftNodes: FlowDraftNode[]
  layoutRecoveryApproved: boolean
  layoutError: string | null
  emitState: () => void
  flowSession: FlowEditingSession<
    FlowLocalState,
    Pick<
      FlowLocalState,
      'selectedNodeId' | 'selectedNodeIds' | 'selectedGroupId' | 'selectedEdgeId'
    >
  >
  layoutDocumentKey: string | null
  draftsInitializedKey: string | null
  layoutInitialized: boolean
  setSelection: (ids: Iterable<string>, primaryId?: string | null | undefined) => void
  selectedGroupId: string | null
  selectedEdgeId: string | null
  connectionError: string | null
  nextTick: <T>(apply?: (() => T) | undefined) => Promise<T | void>
  parseLayout: () => void
  parseSource: (source?: string) => Promise<void>
  cancelConnection: () => void
  externalDocument: HeadlessLspDocumentState
  scratchDocument: HeadlessLspDocumentState
}
export function createFlowPersistence(deps: Dependencies) {
  async function persistTransientState(): Promise<boolean> {
    // An explicit close (including Don't Save) invalidates the pane before its
    // owner is disposed. Never recreate or flush the sidecar from a late unmount job.
    if (deps.closing) return true
    if (!deps.layoutDirty) return true
    if (!deps.props.layoutResource || deps.props.readonly) return false
    if (deps.transientLayoutCommit) return deps.transientLayoutCommit
    const resource = deps.props.layoutResource
    deps.transientLayoutCommit = (async () => {
      const revision = deps.layoutRevision
      try {
        const committed = await commitFlowLayout(
          resource,
          deps.layoutKey(),
          cloneFlowLayout({ ...deps.layout, viewport: { ...deps.viewport } }, deps.draftNodes),
          { allowRecovery: deps.layoutRecoveryApproved }
        )
        if (!committed) {
          deps.layoutError = resource.editError.value ?? 'Could not update the Flow layout sidecar.'
          return false
        }
        deps.layoutError = null
        deps.layoutRecoveryApproved = false
        if (deps.layoutRevision === revision) deps.layoutDirty = false
        deps.emitState()
        return true
      } catch (error) {
        deps.layoutError = flowError(error)
        return false
      }
    })().finally(() => {
      deps.transientLayoutCommit = null
    })
    return deps.transientLayoutCommit
  }

  async function flush() {
    if (deps.closing || deps.props.readonly || !deps.props.layoutResource) return
    await deps.flowSession.flush()
    while (deps.layoutDirty) {
      // A failed flush must abort save/close. Resolving here would allow the
      // workbench to close a clean source document and lose detached drafts.
      if (!(await persistTransientState()))
        throw new Error(deps.layoutError ?? 'Could not save the Flow layout.')
    }
  }

  async function revert(): Promise<boolean> {
    if (deps.props.readonly || !deps.props.sourceResource) return false
    return deps.flowSession.serialize(async () => {
      if (deps.closing) return false
      if (deps.transientLayoutCommit) await deps.transientLayoutCommit
      try {
        if (!(await deps.props.sourceResource!.revert())) return false
        if (
          deps.props.layoutResource &&
          !(await revertFlowLayout(deps.props.layoutResource, deps.layoutKey()))
        ) {
          deps.layoutError = 'Could not revert the Flow layout sidecar.'
          return false
        }
        deps.layoutDirty = false
        deps.layoutRecoveryApproved = false
        deps.layoutDocumentKey = null
        deps.draftsInitializedKey = null
        deps.layoutInitialized = false
        deps.draftNodes = []
        deps.setSelection([], null)
        deps.selectedGroupId = null
        deps.selectedEdgeId = null
        deps.connectionError = null
        // Clear the host's pending snapshot before parsing saved sidecar state.
        deps.emitState()
        await deps.nextTick()
        deps.parseLayout()
        await deps.parseSource()
        deps.emitState()
        return true
      } catch (error) {
        deps.connectionError = flowError(error)
        return false
      }
    })
  }

  function beforeClose() {
    deps.closing = true
    deps.cancelConnection()
    deps.externalDocument = closeHeadlessLspDocument(deps.externalDocument)
    deps.scratchDocument = closeHeadlessLspDocument(deps.scratchDocument)
  }
  return { persistTransientState, flush, revert, beforeClose }
}
