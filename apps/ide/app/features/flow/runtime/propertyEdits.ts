import type { FlowEditingSession } from '../flowTransactions'
import type { Accessor } from '@solidjs/signals'

import type { FlowLayout, FlowLocalState, FlowDraftNode, FlowNode } from '@salpland/editor-flow'
import type { FlowEditorWorkspaceProps } from './createFlowController'
import { applyFormEditToSource, type FormEdit } from '@salpland/editor-json-form'
import { applyFlowDraftEdit } from '../flowDraftEdit'

type FlowPoint = { x: number; y: number }

export type Dependencies = {
  flowSession: FlowEditingSession<
    FlowLocalState,
    Pick<
      FlowLocalState,
      'selectedNodeId' | 'selectedNodeIds' | 'selectedGroupId' | 'selectedEdgeId'
    >
  >
  layout: FlowLayout
  setSelection: (ids: Iterable<string>, primaryId?: string | null | undefined) => void
  selectedGroupId: string | null
  selectedEdgeId: string | null
  markLayoutDirty: () => void
  emitState: () => void
  nextTick: <T>(apply?: (() => T) | undefined) => Promise<T | void>
  fitSelection: (markDirty?: boolean) => void
  optimisticPropertyGeneration: number
  optimisticPropertyGenerations: Map<string, number>
  optimisticPropertyValues: Map<string, unknown>
  parseSource: (source?: string) => Promise<void>
  localGesture: (change: () => void) => void
  setDrafts: (next: FlowDraftNode[]) => void
  draftNodes: FlowDraftNode[]
  props: FlowEditorWorkspaceProps
  draftForNode: (node: FlowNode | undefined) => FlowDraftNode | undefined
  selectedNode: Accessor<FlowNode | undefined>
  captureFlowLocalState: () => FlowLocalState
}
export function createFlowPropertyEdits(deps: Dependencies) {
  function commitSource(
    edit: string | ((source: string) => string | null),
    transactionBefore = deps.captureFlowLocalState(),
    afterCommit?: () => void | Promise<void>
  ) {
    return deps.flowSession.commit(edit, transactionBefore, afterCommit)
  }

  function commitAndSelect(
    edit: string | ((source: string) => string | null),
    nodeId: string,
    options: {
      groupId?: string | null
      position?: FlowPoint
      focus?: boolean
      before?: FlowLocalState
    } = {}
  ) {
    return commitSource(edit, options.before, () => {
      if (options.position)
        deps.layout = {
          ...deps.layout,
          nodes: { ...deps.layout.nodes, [nodeId]: options.position }
        }
      deps.setSelection([nodeId], nodeId)
      deps.selectedGroupId = options.groupId ?? null
      deps.selectedEdgeId = null
      if (options.position) deps.markLayoutDirty()
      deps.emitState()
      if (options.focus !== false && !options.position)
        void deps.nextTick(() => deps.fitSelection())
    })
  }

  async function commitPropertyEdit(
    edit: (source: string) => string | null,
    pointer: string,
    value: unknown
  ) {
    const generation = ++deps.optimisticPropertyGeneration
    deps.optimisticPropertyGenerations.set(pointer, generation)
    deps.optimisticPropertyValues = new Map(deps.optimisticPropertyValues).set(pointer, value)
    try {
      if (await commitSource(edit)) await deps.parseSource()
    } finally {
      // The graph now reflects the committed source, or the failed edit rolls back.
      if (deps.optimisticPropertyGenerations.get(pointer) === generation) {
        deps.optimisticPropertyGenerations.delete(pointer)
        const remaining = new Map(deps.optimisticPropertyValues)
        remaining.delete(pointer)
        deps.optimisticPropertyValues = remaining
      }
    }
  }

  function updateDraft(draft: FlowDraftNode | undefined, nextDraft: FlowDraftNode | null): boolean {
    if (!draft || !nextDraft) return false
    deps.localGesture(() =>
      deps.setDrafts(
        deps.draftNodes.map(candidate => (candidate.id === draft.id ? nextDraft : candidate))
      )
    )
    return true
  }

  function applySourceFormEdit(edit: FormEdit) {
    return (source: string) => applyFormEditToSource(source, edit)
  }

  async function editComponentProperty(pointer: string, value: unknown) {
    if (deps.props.readonly || !deps.props.sourceResource) return
    await commitPropertyEdit(applySourceFormEdit({ kind: 'set', pointer, value }), pointer, value)
  }

  async function applyComponentEdit(edit: FormEdit) {
    if (edit.kind === 'set') return editComponentProperty(edit.pointer, edit.value)
    if (deps.props.readonly || !deps.props.sourceResource) return
    await commitSource(applySourceFormEdit(edit))
  }

  async function applyResponseEdit(edit: FormEdit) {
    if (deps.props.readonly) return
    const draft = deps.draftForNode(deps.selectedNode())
    if (draft) {
      updateDraft(draft, applyFlowDraftEdit(draft, edit))
      return
    }
    if (!deps.props.sourceResource) return
    if (edit.kind === 'set')
      await commitPropertyEdit(applySourceFormEdit(edit), edit.pointer, edit.value)
    else await commitSource(applySourceFormEdit(edit))
  }
  return {
    commitSource,
    commitAndSelect,
    updateDraft,
    editComponentProperty,
    applyComponentEdit,
    applyResponseEdit
  }
}
