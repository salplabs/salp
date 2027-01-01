import { COLLAPSED, FRAME, isRight, kindOf, NONE } from '@salplabs/catena/graph'
import { ADDS, COMPONENT, DEFAULTS, EVENT, GROUP, REMOVES, STEPS } from '@salplabs/editor-flow'
import type { MenuItem } from '@salplabs/ui'
import { showMessage } from '~/shell/notifications/showMessage'
import { titleOf } from './flowCards'
import type { FlowPane } from './flowPane'

export type FlowMenuItem = MenuItem

interface FlowMenuTarget {
  readonly node: number
  readonly pin: number
  readonly wire: number
  readonly x: number
  readonly y: number
}

/** What can be done with what is below the pointer. */
export function flowMenu(pane: FlowPane, target: FlowMenuTarget): FlowMenuItem[][] {
  const { node, wire } = target
  const groups = node !== NONE ? cardMenu(pane, target) : wire !== NONE ? wireMenu(pane, wire) : []
  const { document } = pane.flow
  const { version } = document
  return (groups.length ? groups : canvasMenu(pane, target))
    .filter(group => group.length)
    .map(group =>
      group.map(item => ({
        ...item,
        onSelect: () => {
          // Rows and wires can be others by now.
          if (document.version === version) item.onSelect?.()
          else showMessage('flow', 'The file has changed', 'info', 'Open the menu again.')
        }
      }))
    )
}

function canvasMenu(pane: FlowPane, { x, y }: FlowMenuTarget): FlowMenuItem[][] {
  const disabled = !pane.files.canEdit
  return [
    [
      {
        id: 'add',
        label: 'Add…',
        iconName: 'plus',
        shortcuts: ['Space'],
        disabled,
        onSelect: () => pane.adding.add(NONE, x, y)
      },
      {
        id: 'event',
        label: 'New event',
        iconName: 'zap',
        disabled,
        onSelect: () => pane.adding.addNamed('events', null, { x, y })
      },
      {
        id: 'group',
        label: 'New component group',
        iconName: 'folder-plus',
        disabled,
        onSelect: () => pane.adding.addNamed('component_groups', null, { x, y })
      }
    ],
    [
      {
        id: 'paste',
        label: 'Paste',
        iconName: 'clipboard-paste',
        shortcuts: ['Mod', 'V'],
        disabled,
        onSelect: () => pane.clipboard.paste(undefined, { x, y })
      },
      {
        id: 'find',
        label: 'Find a card…',
        iconName: 'search',
        shortcuts: ['Mod', 'F'],
        onSelect: () => pane.search.find()
      },
      {
        id: 'fit',
        label: 'Show everything',
        iconName: 'scan',
        shortcuts: ['Home'],
        onSelect: () => pane.view.fit()
      }
    ],
    [
      {
        id: 'arrange',
        label: 'Arrange all cards',
        iconName: 'layout-dashboard',
        disabled,
        onSelect: () => pane.arranging.arrange()
      },
      {
        id: 'expand',
        label: 'Expand all groups',
        iconName: 'expand',
        disabled,
        onSelect: () => pane.arranging.expandAll()
      }
    ]
  ]
}

function wireMenu(pane: FlowPane, wire: number): FlowMenuItem[][] {
  const { graph } = pane.flow
  const style = graph.wireStyle(wire)
  const disabled = !pane.files.canEdit
  const isChange = style === ADDS || style === REMOVES
  const ends = [graph.wireFrom(wire), graph.wireTo(wire)].map(pin => graph.nodeOfRow(pin >> 1))
  return [
    isChange
      ? [
          {
            id: 'flip',
            label: style === ADDS ? 'Remove the group instead' : 'Add the group instead',
            iconName: 'arrow-left-right',
            disabled,
            onSelect: () => void pane.apply(pane.actions.flip(wire))
          }
        ]
      : [],
    ends.map((end, index) => ({
      id: `end-${index}`,
      label: `Go to ${titleOf(pane.flow, end)}`,
      iconName: index ? 'arrow-right' : 'arrow-left',
      onSelect: () => pane.selection.show(end)
    })),
    [
      {
        id: 'delete',
        label: 'Delete connection',
        iconName: 'trash-2',
        shortcuts: ['Delete'],
        danger: true,
        disabled: disabled || pane.flow.links.entryOfWire(wire) === NONE,
        onSelect: () => pane.disconnect(wire)
      }
    ]
  ]
}

function cardMenu(pane: FlowPane, { node, pin, x, y }: FlowMenuTarget): FlowMenuItem[][] {
  const { flow, actions } = pane
  const { graph } = flow
  const kind = kindOf(graph.look[node * 2]!)
  const { selectedRow } = pane.view.scene
  const first = graph.firstRow[node]!
  const row = selectedRow === NONE ? first : selectedRow
  const { length: count } = flow.selected()
  const disabled = !pane.files.canEdit
  const isFrame = graph.hasFlag(node, FRAME)
  const hasName = kind === EVENT || kind === GROUP
  const edit: FlowMenuItem[] = []
  if (hasName)
    edit.push({
      id: 'rename',
      label: 'Rename',
      iconName: 'pencil',
      shortcuts: ['F2'],
      disabled,
      onSelect: () => pane.editing.edit(first)
    })
  if (row !== first && actions.valueOf(row))
    edit.push({
      id: 'value',
      label: 'Edit value',
      iconName: 'pencil',
      shortcuts: ['Enter'],
      disabled,
      onSelect: () => pane.editing.edit(row)
    })
  if (kind !== DEFAULTS)
    edit.push({
      id: 'form',
      label: kind === COMPONENT && row === first ? 'Edit all properties…' : 'Edit details…',
      iconName: 'sliders-horizontal',
      onSelect: () => pane.editing.edit(row, true)
    })
  // Groups and events have lists of their own for what is new.
  if (kind === COMPONENT)
    edit.push({
      id: 'inside',
      label: 'Add a setting…',
      iconName: 'list-plus',
      shortcuts: ['Mod', 'Enter'],
      disabled,
      onSelect: () => pane.adding.addInside()
    })
  const add: FlowMenuItem[] = []
  if (actions.blockRow(row) !== NONE)
    add.push({
      id: 'response',
      label: 'Add response…',
      iconName: 'plus',
      disabled,
      onSelect: () => pane.adding.addToBlock(row, { x, y })
    })
  if (kind === STEPS)
    add.push({
      id: 'step',
      label: 'Add step',
      iconName: 'list-plus',
      disabled,
      onSelect: () => pane.adding.addStep(node)
    })
  if (isFrame) {
    add.push({
      id: 'component',
      label: 'Add component…',
      iconName: 'plus',
      shortcuts: ['Mod', 'Enter'],
      disabled,
      onSelect: () => pane.adding.addToFrame(node, { x, y })
    })
    add.push({
      id: 'collapse',
      label: graph.hasFlag(node, COLLAPSED) ? 'Expand' : 'Collapse',
      iconName: graph.hasFlag(node, COLLAPSED) ? 'unfold-vertical' : 'fold-vertical',
      disabled,
      onSelect: () => pane.arranging.toggleCollapsed([node])
    })
  }
  if (pin !== NONE && graph.firstWire[pin] !== NONE)
    add.push({
      id: 'break',
      label: 'Delete connections here',
      iconName: 'unlink',
      shortcuts: ['Alt', 'Click'],
      disabled: disabled || (isRight(pin) && kind === STEPS && row === first),
      onSelect: () => pane.disconnectPin(pin)
    })
  const isTooFew = count < 2
  return [
    [
      {
        id: 'copy',
        label: 'Copy',
        iconName: 'copy',
        shortcuts: ['Mod', 'C'],
        quick: true,
        onSelect: () => void pane.clipboard.copy()
      },
      {
        id: 'duplicate',
        label: 'Duplicate',
        iconName: 'copy-plus',
        shortcuts: ['Mod', 'D'],
        quick: true,
        disabled,
        onSelect: () => pane.clipboard.duplicate()
      },
      {
        id: 'focus',
        label: 'Focus',
        iconName: 'focus',
        shortcuts: ['F'],
        quick: true,
        onSelect: () => pane.view.fit(true)
      }
    ],
    count > 1 ? [] : edit,
    count > 1 ? [] : add,
    count > 1
      ? (
          [
            ['left', 'Align left edges', 'align-start-vertical'],
            ['top', 'Align top edges', 'align-start-horizontal'],
            [
              'distribute-horizontal',
              'Distribute horizontally',
              'align-horizontal-distribute-center'
            ],
            ['distribute-vertical', 'Distribute vertically', 'align-vertical-distribute-center']
          ] as const
        ).map(([id, label, iconName]) => ({
          id,
          label,
          iconName,
          disabled: disabled || isTooFew || (id.startsWith('distribute') && count < 3),
          onSelect: () => pane.arranging.align(id)
        }))
      : [],
    kind === DEFAULTS && count === 1
      ? []
      : [
          {
            id: 'delete',
            label: count > 1 ? `Delete ${count} cards` : row === first ? 'Delete' : 'Delete row',
            iconName: 'trash-2',
            shortcuts: ['Delete'],
            danger: true,
            disabled,
            onSelect: () => pane.editing.deleteSelection()
          }
        ]
  ]
}
