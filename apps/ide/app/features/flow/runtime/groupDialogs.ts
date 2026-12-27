import type { FlowEditorWorkspaceProps } from './createFlowController'
import type { Accessor } from '@solidjs/signals'

import {
  type FlowGraph,
  type FlowLayout,
  type FlowNode,
  type FlowGraphIndex,
  type FlowLocalState,
  type FlowGroup,
  renameFlowLayoutPointer
} from '@salpland/editor-flow'
import {
  appendJsoncObjectProperty,
  appendJsoncRootProperty,
  escapePointerSegment,
  lastPointerSegmentOf
} from '@salpland/json-source'
import { renameFlowComponentGroup } from '../flowSourceEdit'
import type { FlowPendingPort } from './connections'

type FlowPoint = { x: number; y: number }
type PendingPort = FlowPendingPort
const ROOT_GROUP_LABEL = 'Root components'

export type Dependencies = {
  props: FlowEditorWorkspaceProps
  groupNameDraft: string
  groupDialogError: string | null
  groupDialog: {
    mode: 'create' | 'rename'
    targetId?: string | undefined
    connect?: FlowPendingPort | undefined
  } | null
  graph: Accessor<FlowGraph>
  commitSource: (
    edit: string | ((source: string) => string | null),
    transactionBefore?: FlowLocalState,
    afterCommit?: (() => void | Promise<void>) | undefined
  ) => Promise<boolean>
  layout: FlowLayout
  markLayoutDirty: () => void
  setSelection: (ids: Iterable<string>, primaryId?: string | null | undefined) => void
  selectedGroupId: string | null
  emitState: () => void
  nextTick: <T>(apply?: (() => T) | undefined) => Promise<T | void>
  fitSelection: (markDirty?: boolean) => void
  groupConnectionEdit: (
    pending: FlowPendingPort,
    groupName: string
  ) => ((source: string) => string | null) | null
  snapPoint: (point: FlowPoint) => FlowPoint
  selectedNode: Accessor<FlowNode | undefined>
  graphIndex: Accessor<FlowGraphIndex>
  selectGroup: (group: FlowGroup) => void
}
export function createFlowGroupDialogs(deps: Dependencies) {
  function addGroup() {
    if (deps.props.readonly) return
    deps.groupNameDraft = 'new_group'
    deps.groupDialogError = null
    deps.groupDialog = { mode: 'create' }
  }

  function closeGroupDialog() {
    deps.groupDialog = null
    deps.groupNameDraft = ''
    deps.groupDialogError = null
  }

  function groupNameExists(name: string, exceptId?: string) {
    return deps
      .graph()
      .groups.some(
        group =>
          !group.visualOnly &&
          group.label !== ROOT_GROUP_LABEL &&
          group.label.replace(/^Group · /, '') === name &&
          group.id !== exceptId
      )
  }

  function createGroupEdit(name: string) {
    const root = deps.graph().rootPointer
    return (source: string) =>
      appendJsoncObjectProperty(source, `${root}/component_groups`, name, {}) ??
      appendJsoncObjectProperty(source, root, 'component_groups', { [name]: {} }) ??
      appendJsoncRootProperty(source, 'component_groups', { [name]: {} })
  }

  async function submitGroupDialog() {
    const dialog = deps.groupDialog
    const name = deps.groupNameDraft.trim()
    if (!dialog || !name || !deps.props.sourceResource || deps.props.readonly) return
    if (groupNameExists(name, dialog.targetId)) {
      deps.groupDialogError = `A component group named ${name} already exists.`
      return
    }
    const groupsPointer = `${deps.graph().rootPointer}/component_groups`
    if (dialog.mode === 'create') {
      const committed = await createGroup(name, dialog.connect)
      if (committed) closeGroupDialog()
      else deps.groupDialogError = 'The component group could not be saved.'
      return
    }
    const target = deps.graph().groups.find(group => group.id === dialog.targetId)
    if (!target) return
    if (lastPointerSegmentOf(target.pointer) === name) {
      closeGroupDialog()
      return
    }
    const references = deps
      .graph()
      .edges.filter(edge => edge.kind === 'reference' && edge.to === target.id)
      .map(edge => edge.sourcePointer)
      .filter((pointer): pointer is string => Boolean(pointer))
    const next = renameFlowComponentGroup(
      deps.props.sourceResource.snapshot().source,
      target.pointer,
      name,
      references
    )
    const nextPointer = `${groupsPointer}/${escapePointerSegment(name)}`
    const committed =
      next &&
      (await deps.commitSource(next, undefined, () => {
        deps.layout = renameFlowLayoutPointer(deps.layout, target.pointer, nextPointer)
        deps.markLayoutDirty()
        const id = `group:${nextPointer}`
        deps.setSelection([id], id)
        deps.selectedGroupId = id
        closeGroupDialog()
        deps.emitState()
        void deps.nextTick(() => deps.fitSelection())
      }))
    if (!committed) deps.groupDialogError = 'The component group could not be saved.'
  }

  async function createGroup(
    name: string,
    connect?: PendingPort,
    world?: FlowPoint
  ): Promise<boolean> {
    if (!deps.props.sourceResource || deps.props.readonly || groupNameExists(name)) return false
    const pointer = `${deps.graph().rootPointer}/component_groups/${escapePointerSegment(name)}`
    const id = `group:${pointer}`
    const groupEdit = createGroupEdit(name)
    const wire = connect ? deps.groupConnectionEdit(connect, name) : null
    const committed = await deps.commitSource(
      source => {
        const created = groupEdit(source)
        return created && wire ? wire(created) : created
      },
      undefined,
      () => {
        if (world) {
          const position = deps.snapPoint(world)
          deps.layout = {
            ...deps.layout,
            nodes: { ...deps.layout.nodes, [id]: position },
            groups: { ...deps.layout.groups, [id]: position }
          }
          deps.markLayoutDirty()
        }
        deps.setSelection([id], id)
        deps.selectedGroupId = id
        deps.emitState()
        if (!world) void deps.nextTick(() => deps.fitSelection())
      }
    )
    return committed
  }

  function renameSelectedGroup() {
    const node = deps.selectedNode()
    if (
      !node ||
      node.kind !== 'group' ||
      node.label === ROOT_GROUP_LABEL ||
      !deps.props.sourceResource ||
      deps.props.readonly
    )
      return
    deps.groupNameDraft = node.label.replace(/^Group · /, '')
    deps.groupDialogError = null
    deps.groupDialog = { mode: 'rename', targetId: node.id }
  }

  function renameGroup(groupId: string) {
    const group = deps.graphIndex().groups.get(groupId)
    if (!group) return
    deps.selectGroup(group)
    renameSelectedGroup()
  }
  return {
    addGroup,
    closeGroupDialog,
    submitGroupDialog,
    createGroup,
    renameGroup
  }
}
