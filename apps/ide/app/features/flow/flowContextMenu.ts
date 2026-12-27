import type { FlowEdge, FlowGroup, FlowNode } from '@salpland/editor-flow'
import type { FlowAlignMode } from '@salpland/editor-flow'

export type FlowMenuItem = {
  label: string
  icon?: string
  kbds?: string[]
  color?: 'error'
  disabled?: boolean
  onSelect: () => void
}

/** What the context menu was opened on, resolved by the canvas. */
export type FlowContextMenuSubject =
  | { kind: 'canvas' }
  | { kind: 'edge'; edge: FlowEdge | undefined }
  | { kind: 'node'; node: FlowNode | undefined; group: FlowGroup | undefined }

export type FlowContextMenuState = {
  editable: boolean
  snapToGrid: boolean
  hasClipboard: boolean
  selectionSize: number
  alignableCount: number
  canDuplicate: boolean
  canCopy: boolean
  canDelete: boolean
  canDeleteEdge: boolean
  /** Whether the subject's group or response branch is collapsed. */
  collapsed: boolean
  /** Whether the subject node has a collapsible branch. */
  collapsible: boolean
}

export type FlowContextMenuActions = {
  quickAdd: () => void
  addEvent: () => void
  addGroup: () => void
  paste: () => void
  selectAll: () => void
  fitView: () => void
  relayout: () => void
  expandAll: () => void
  toggleSnap: () => void
  inspect: () => void
  focus: () => void
  renameGroup: (groupId: string) => void
  renameEvent: () => void
  duplicate: () => void
  copy: () => void
  toggleCollapsed: () => void
  align: (mode: FlowAlignMode) => void
  deleteSelection: () => void
  changeEdgeOperation: (operation: 'add' | 'remove') => void
  deleteEdge: () => void
}

const ROOT_GROUP_LABEL = 'Root components'

/** Grouped context-menu entries; empty groups are dropped. */
export function buildFlowContextMenu(
  subject: FlowContextMenuSubject,
  state: FlowContextMenuState,
  actions: FlowContextMenuActions
): FlowMenuItem[][] {
  const readonly = !state.editable
  if (subject.kind === 'canvas') {
    return [
      [
        {
          label: 'Add node…',
          icon: 'i-lucide-plus',
          kbds: ['space'],
          disabled: readonly,
          onSelect: actions.quickAdd
        },
        {
          label: 'Add event…',
          icon: 'i-lucide-zap',
          disabled: readonly,
          onSelect: actions.addEvent
        },
        {
          label: 'Add component group…',
          icon: 'i-lucide-folder-plus',
          disabled: readonly,
          onSelect: actions.addGroup
        }
      ],
      [
        {
          label: 'Paste',
          icon: 'i-lucide-clipboard-paste',
          kbds: ['meta', 'v'],
          disabled: readonly || !state.hasClipboard,
          onSelect: actions.paste
        },
        {
          label: 'Select all',
          icon: 'i-lucide-box-select',
          kbds: ['meta', 'a'],
          onSelect: actions.selectAll
        }
      ],
      [
        { label: 'Fit graph to view', icon: 'i-lucide-focus', onSelect: actions.fitView },
        {
          label: 'Re-layout graph',
          icon: 'i-lucide-layout-dashboard',
          disabled: readonly,
          onSelect: actions.relayout
        },
        { label: 'Expand all clusters', icon: 'i-lucide-expand', onSelect: actions.expandAll },
        {
          label: state.snapToGrid ? 'Disable snap to grid' : 'Enable snap to grid',
          icon: 'i-lucide-magnet',
          onSelect: actions.toggleSnap
        }
      ]
    ]
  }
  if (subject.kind === 'edge') {
    const edge = subject.edge
    const operation =
      edge?.kind === 'reference' && (edge.label === 'add' || edge.label === 'remove')
        ? edge.label
        : null
    return [
      [
        ...(operation
          ? [
              {
                label: operation === 'add' ? 'Change to remove' : 'Change to add',
                icon: 'i-lucide-arrow-left-right',
                disabled: readonly,
                onSelect: () => actions.changeEdgeOperation(operation === 'add' ? 'remove' : 'add')
              }
            ]
          : []),
        {
          label: 'Delete connection',
          icon: 'i-lucide-trash-2',
          color: 'error' as const,
          kbds: ['delete'],
          disabled: readonly || !state.canDeleteEdge,
          onSelect: actions.deleteEdge
        }
      ]
    ]
  }
  const { node, group } = subject
  const multiple = state.selectionSize > 1
  const editableGroup = group && !group.visualOnly && group.label !== ROOT_GROUP_LABEL
  const sections: FlowMenuItem[][] = [
    [
      ...(node && node.kind !== 'group'
        ? [{ label: 'Inspect', icon: 'i-lucide-sliders-horizontal', onSelect: actions.inspect }]
        : []),
      {
        label: multiple ? 'Focus selection' : 'Focus',
        icon: 'i-lucide-maximize-2',
        kbds: ['f'],
        onSelect: actions.focus
      }
    ],
    [
      ...(editableGroup
        ? [
            {
              label: 'Rename group…',
              icon: 'i-lucide-pencil',
              disabled: readonly,
              onSelect: () => actions.renameGroup(group.id)
            }
          ]
        : []),
      ...(node?.kind === 'event'
        ? [
            {
              label: 'Rename event…',
              icon: 'i-lucide-pencil',
              disabled: readonly,
              onSelect: actions.renameEvent
            }
          ]
        : []),
      {
        label: 'Duplicate',
        icon: 'i-lucide-copy',
        kbds: ['meta', 'd'],
        disabled: !state.canDuplicate,
        onSelect: actions.duplicate
      },
      {
        label: 'Copy',
        icon: 'i-lucide-copy-plus',
        kbds: ['meta', 'c'],
        disabled: !state.canCopy,
        onSelect: actions.copy
      },
      ...(state.collapsible
        ? [
            {
              label: `${state.collapsed ? 'Expand' : 'Collapse'} ${group ? 'group' : 'branch'}`,
              icon: state.collapsed ? 'i-lucide-unfold-vertical' : 'i-lucide-fold-vertical',
              onSelect: actions.toggleCollapsed
            }
          ]
        : [])
    ]
  ]
  if (multiple && state.alignableCount > 1) {
    const distribute = readonly || state.alignableCount < 3
    sections.push([
      {
        label: 'Align left',
        icon: 'i-lucide-align-start-vertical',
        disabled: readonly,
        onSelect: () => actions.align('left')
      },
      {
        label: 'Align top',
        icon: 'i-lucide-align-start-horizontal',
        disabled: readonly,
        onSelect: () => actions.align('top')
      },
      {
        label: 'Distribute horizontally',
        icon: 'i-lucide-align-horizontal-distribute-center',
        disabled: distribute,
        onSelect: () => actions.align('distribute-horizontal')
      },
      {
        label: 'Distribute vertically',
        icon: 'i-lucide-align-vertical-distribute-center',
        disabled: distribute,
        onSelect: () => actions.align('distribute-vertical')
      }
    ])
  }
  sections.push([
    {
      label: multiple ? `Delete ${state.selectionSize} nodes` : 'Delete',
      icon: 'i-lucide-trash-2',
      color: 'error',
      kbds: ['delete'],
      disabled: !state.canDelete,
      onSelect: actions.deleteSelection
    }
  ])
  return sections.filter(section => section.length)
}
