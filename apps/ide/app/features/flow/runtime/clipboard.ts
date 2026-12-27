import type { Accessor } from '@solidjs/signals'

import type { FlowEditorWorkspaceProps } from './createFlowController'
import {
  type FlowLayout,
  type FlowGraphIndex,
  type FlowEdge,
  type FlowGraph,
  type FlowGroup,
  flowAncestors,
  flowDraftFor,
  flowLayoutNodePosition,
  flowValueAt,
  type FlowLocalState,
  type FlowDraftNode,
  type FlowNode,
  renameFlowLayoutPointer
} from '@salpland/editor-flow'
import { duplicateJsoncNode, removeJsoncNode, removeJsoncProperty } from '@salpland/json-source'
import { componentNameFromPointer, reparentFlowComponent } from '../flowSourceEdit'
import {
  createFlowClipboardPayload,
  createFlowGroupClipboardPayload,
  getFlowClipboard,
  pasteFlowClipboard,
  setFlowClipboard
} from '../flowClipboard'
import { removeFlowDraftPropertyItem } from '../flowDraftEdit'
import { flowNodesInRemovalOrder } from '@salpland/editor-flow'
import { newFlowDraftId } from './connections'

type FlowPoint = { x: number; y: number }
const ROOT_GROUP_LABEL = 'Root components'

export type Dependencies = {
  selectedEdgeId: string | null
  deleteSelectedEdge: () => Promise<void>
  selectedNodes: Accessor<FlowNode[]>
  props: FlowEditorWorkspaceProps
  captureFlowLocalState: () => FlowLocalState
  draftNodes: FlowDraftNode[]
  setDrafts: (next: FlowDraftNode[]) => void
  layout: FlowLayout
  markLayoutDirty: () => void
  setSelection: (ids: Iterable<string>, primaryId?: string | null | undefined) => void
  emitState: () => void
  recordLocalFlowMutation: (before: FlowLocalState) => boolean
  commitSource: (
    edit: string | ((source: string) => string | null),
    transactionBefore?: FlowLocalState,
    afterCommit?: (() => void | Promise<void>) | undefined
  ) => Promise<boolean>
  restoreFlowLocalState: (state: FlowLocalState) => void
  selectedNodeIds: Set<string>
  selectedNode: Accessor<FlowNode | undefined>
  draftForNode: (node: FlowNode | undefined) => FlowDraftNode | undefined
  localGesture: (change: () => void) => void
  nextTick: <T>(apply?: (() => T) | undefined) => Promise<T | void>
  fitSelection: (markDirty?: boolean) => void
  graphIndex: Accessor<FlowGraphIndex>
  parsedValue: unknown
  selectedEdge: Accessor<FlowEdge | undefined>
  canDeleteSelectedEdge: Accessor<boolean>
  graph: Accessor<FlowGraph>
  connectionError: string | null
  commitAndSelect: (
    edit: string | ((source: string) => string | null),
    nodeId: string,
    options?: {
      groupId?: string | null | undefined
      position?: FlowPoint | undefined
      focus?: boolean | undefined
      before?: FlowLocalState | undefined
    }
  ) => Promise<boolean>
  rootGroup: Accessor<FlowGroup | undefined>
  selectedGroupId: string | null
}
export function createFlowClipboard(deps: Dependencies) {
  async function deleteSelection() {
    if (deps.selectedEdgeId) await deps.deleteSelectedEdge()
    else await removeSelected()
  }

  async function removeSelected() {
    const nodes = flowNodesInRemovalOrder(
      deps
        .selectedNodes()
        .filter(node => !(node.kind === 'group' && node.label === ROOT_GROUP_LABEL))
    )
    if (!nodes.length || deps.props.readonly) return
    const before = deps.captureFlowLocalState()
    const draftIds = new Set(
      nodes
        .map(node =>
          node.pointer.startsWith('draft:') && !node.pointer.includes('/')
            ? node.pointer.slice('draft:'.length)
            : ''
        )
        .filter(Boolean)
    )
    let drafts = deps.draftNodes
    for (const node of nodes) {
      const owner = flowDraftFor(node, drafts)
      if (!owner || node.pointer === `draft:${owner.id}` || draftIds.has(owner.id)) continue
      const nextOwner = removeFlowDraftPropertyItem(owner, node.pointer)
      if (nextOwner) drafts = drafts.map(draft => (draft.id === owner.id ? nextOwner : draft))
    }
    if (nodes.some(node => node.pointer.startsWith('draft:'))) {
      const removedIds = new Set(nodes.map(node => node.id))
      deps.setDrafts(drafts.filter(draft => !draftIds.has(draft.id)))
      deps.layout = {
        ...deps.layout,
        nodes: Object.fromEntries(
          Object.entries(deps.layout.nodes).filter(([id]) => !removedIds.has(id))
        )
      }
      deps.markLayoutDirty()
    }
    const sourceNodes = nodes.filter(node => !node.pointer.startsWith('draft:'))
    if (!sourceNodes.length || !deps.props.sourceResource) {
      deps.setSelection([], null)
      deps.emitState()
      deps.recordLocalFlowMutation(before)
      return
    }
    let next = deps.props.sourceResource.snapshot().source
    for (const node of sourceNodes)
      next = removeJsoncProperty(next, node.pointer) ?? removeJsoncNode(next, node.pointer) ?? next
    if (next === deps.props.sourceResource.snapshot().source) {
      if (draftIds.size) deps.recordLocalFlowMutation(before)
      return
    }
    deps.setSelection([], null)
    if (!(await deps.commitSource(next, before))) deps.restoreFlowLocalState(before)
  }

  function canDuplicateSelection(): boolean {
    if (deps.props.readonly || deps.selectedNodeIds.size !== 1) return false
    const node = deps.selectedNode()
    if (!node || !node.pointer || (node.kind === 'group' && node.label === ROOT_GROUP_LABEL))
      return false
    // Component keys are schema identifiers, not user-defined names. Copying
    // into another group is valid; inventing "minecraft:health_copy" is not.
    return (
      Boolean(deps.draftForNode(node)) ||
      node.kind === 'event' ||
      node.kind === 'group' ||
      node.kind === 'permutation'
    )
  }

  async function duplicateSelected() {
    const node = deps.selectedNode()
    if (!node || !canDuplicateSelection() || !deps.props.sourceResource) return
    const draft = deps.draftForNode(node)
    if (draft) {
      const id = newFlowDraftId()
      const duplicateId = `response:draft:${id}`
      const position = flowLayoutNodePosition(deps.layout, node)
      deps.localGesture(() => {
        deps.setDrafts([...deps.draftNodes, { ...draft, id, label: node.label, value: node.value }])
        deps.layout = {
          ...deps.layout,
          nodes: { ...deps.layout.nodes, [duplicateId]: { x: position.x + 30, y: position.y + 30 } }
        }
        deps.setSelection([duplicateId], duplicateId)
      })
      return
    }
    const duplicated = duplicateJsoncNode(deps.props.sourceResource.snapshot().source, node.pointer)
    if (!duplicated) return
    const nextId = duplicated.pointer ? `${node.kind}:${duplicated.pointer}` : null
    await deps.commitSource(duplicated.source, undefined, () => {
      deps.setSelection(nextId ? [nextId] : [], nextId)
      deps.emitState()
      void deps.nextTick(() => deps.fitSelection())
    })
  }

  function clipboardPayloadFor(node: FlowNode | undefined) {
    if (!node) return null
    if (node.kind === 'group') {
      const group = deps.graphIndex().groups.get(node.id)
      return group
        ? createFlowGroupClipboardPayload(group, flowValueAt(deps.parsedValue, group.pointer))
        : null
    }
    return createFlowClipboardPayload(node)
  }

  function canCopySelection(): boolean {
    return deps.selectedNodeIds.size === 1 && Boolean(clipboardPayloadFor(deps.selectedNode()))
  }

  function copySelection(): boolean {
    if (deps.selectedNodeIds.size !== 1) return false
    const payload = clipboardPayloadFor(deps.selectedNode())
    if (!payload) return false
    setFlowClipboard(payload)
    return true
  }

  function canDeleteSelection(): boolean {
    if (deps.props.readonly) return false
    if (deps.selectedEdge()) return deps.canDeleteSelectedEdge()
    return deps
      .selectedNodes()
      .some(node => !(node.kind === 'group' && node.label === ROOT_GROUP_LABEL))
  }

  function pasteTargetFor(payload: ReturnType<typeof getFlowClipboard>) {
    if (!payload || payload.kind === 'group' || payload.nodeKind === 'event')
      return { kind: 'root' } as const
    const selected = deps.selectedNode()
    if (payload.nodeKind === 'component') {
      const groupId =
        selected?.kind === 'group'
          ? selected.id
          : selected?.kind === 'component'
            ? selected.groupId
            : undefined
      const group = groupId ? deps.graphIndex().groups.get(groupId) : undefined
      return group && !group.visualOnly
        ? ({ kind: 'group', pointer: group.pointer } as const)
        : ({ kind: 'root' } as const)
    }
    const ancestor = [selected, ...(selected ? flowAncestors(deps.graph(), selected.id) : [])].find(
      node => node?.kind === 'event' || node?.kind === 'sequence' || node?.kind === 'randomize'
    )
    return ancestor
      ? { kind: ancestor.kind as 'event' | 'sequence' | 'randomize', pointer: ancestor.pointer }
      : ({ kind: 'root' } as const)
  }

  async function pasteClipboard(): Promise<boolean> {
    if (deps.props.readonly || !deps.props.sourceResource) return false
    const payload = getFlowClipboard()
    if (!payload) return false
    const target = pasteTargetFor(payload)
    if (payload.nodeKind === 'response' && target.kind === 'root') {
      deps.connectionError = 'Select an event or response sequence before pasting this response.'
      return false
    }
    const result = pasteFlowClipboard(
      deps.props.sourceResource.snapshot().source,
      deps.graph().rootPointer,
      payload,
      target
    )
    if (!result) {
      deps.connectionError = 'Could not paste this Flow item into the selected target.'
      return false
    }
    const nodeKind = payload.kind === 'group' ? 'group' : payload.nodeKind
    return deps.commitAndSelect(result.source, `${nodeKind}:${result.pointer}`, {
      groupId:
        nodeKind === 'component' && target.kind === 'group' ? `group:${target.pointer}` : null
    })
  }

  async function reparentSelected(groupId: string, dragBefore?: FlowLocalState): Promise<boolean> {
    const transactionBefore = dragBefore ?? deps.captureFlowLocalState()
    const destination = deps.graphIndex().groups.get(groupId)
    const nodes = deps.selectedNodes().filter(node => node.kind === 'component')
    if (
      !nodes.length ||
      !destination ||
      destination.visualOnly ||
      !deps.props.sourceResource ||
      deps.props.readonly
    )
      return false
    const destinationValue = flowValueAt(deps.parsedValue, destination.pointer)
    const destinationNames = new Set(
      destinationValue && typeof destinationValue === 'object' && !Array.isArray(destinationValue)
        ? Object.keys(destinationValue)
        : []
    )
    for (const node of nodes) {
      if (node.groupId === destination.id) continue
      const name = node.summary ?? componentNameFromPointer(node.pointer)
      if (destinationNames.has(name)) {
        deps.connectionError = `${name} would occur more than once in ${destination.label}.`
        return false
      }
      destinationNames.add(name)
    }
    const sourceBefore = deps.props.sourceResource.snapshot().source
    let source = sourceBefore
    const movedPointers = new Map<string, string>()
    for (const node of nodes) {
      if (!node.groupId || node.groupId === destination.id) continue
      const moved = reparentFlowComponent(
        source,
        node.pointer,
        destination.pointer,
        destination.id === deps.rootGroup()?.id,
        deps.graph().rootPointer,
        node.summary ?? componentNameFromPointer(node.pointer),
        node.value
      )
      if (!moved) {
        deps.connectionError = `Could not move ${node.summary ?? node.label} into ${destination.label}.`
        return false
      }
      source = moved.source
      movedPointers.set(node.pointer, moved.pointer)
    }
    if (source === sourceBefore) return false
    return deps.commitSource(source, transactionBefore, () => {
      if (dragBefore) {
        for (const [previous, next] of movedPointers)
          deps.layout = renameFlowLayoutPointer(deps.layout, previous, next)
        deps.markLayoutDirty()
      }
      deps.setSelection(
        nodes.map(node => `component:${movedPointers.get(node.pointer) ?? node.pointer}`)
      )
      deps.selectedGroupId = destination.id
      deps.emitState()
    })
  }

  function onGroupChange(value: string | undefined) {
    if (value) void reparentSelected(value)
  }
  return {
    deleteSelection,
    canDuplicateSelection,
    duplicateSelected,
    canCopySelection,
    copySelection,
    canDeleteSelection,
    pasteClipboard,
    reparentSelected,
    onGroupChange
  }
}
