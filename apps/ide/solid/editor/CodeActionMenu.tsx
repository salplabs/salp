import { createMemo } from 'solid-js'
import { AnchoredMenu, type MenuItem } from '@salpland/ui'
import type { EditorView } from '@codemirror/view'
import {
  closeEditorDialog,
  type EditorActions,
  type EditorPanelAction
} from '../../app/workbench/codemirror/editorPanels'
import { cursorDetail } from './CodeContextMenu'

// LSP kinds are dotted; the most specific prefix names the group, like VS Code's code action menu.
const KINDS: readonly (readonly [prefix: string, label: string, icon: string])[] = [
  ['quickfix', 'Quick Fix', 'wand-sparkles'],
  ['refactor.extract', 'Extract', 'square-dashed-mouse-pointer'],
  ['refactor.inline', 'Inline', 'fold-vertical'],
  ['refactor.rewrite', 'Rewrite', 'pen-line'],
  ['refactor.move', 'Move', 'move-right'],
  ['refactor', 'Refactor', 'pencil-ruler'],
  ['source', 'Source Action', 'file-code']
]
const OTHER = ['', 'More Actions', 'wand-sparkles'] as const

function kindOf(action: EditorPanelAction) {
  const kind = action.kind ?? ''
  return KINDS.find(([prefix]) => kind === prefix || kind.startsWith(`${prefix}.`)) ?? OTHER
}

/** Groups in the order their first action arrives, so the preferred fix leads the menu. */
export function codeActionGroups(actions: readonly EditorPanelAction[]): {
  labels: string[]
  groups: MenuItem[][]
} {
  if (!actions.length)
    return {
      labels: [],
      groups: [[{ id: 'none', label: 'No code actions here', disabled: true }]]
    }
  const labels: string[] = []
  const groups: MenuItem[][] = []
  actions.forEach((action, index) => {
    const [, label, icon] = kindOf(action)
    let at = labels.indexOf(label)
    if (at < 0) {
      at = labels.push(label) - 1
      groups.push([])
    }
    groups[at]!.push({
      id: String(index),
      label: action.title,
      description: action.disabled,
      disabled: !!action.disabled,
      iconName: action.preferred ? 'sparkles' : icon,
      onSelect: () => action.run()
    })
  })
  return { labels, groups }
}

/** The code action menu at the caret: grouped by kind, preferred fix first and focused. */
export function CodeActionMenu(props: { actions: EditorActions; view: EditorView }) {
  const menu = createMemo(() => codeActionGroups(props.actions.actions))
  const at = createMemo(() => {
    const { view, actions } = props
    const pos = actions.anchor ?? view.state.selection.main.head
    const coords = view.coordsAtPos(pos)
    if (!coords) {
      const box = view.dom.getBoundingClientRect()
      return { x: box.left + 8, y: box.top + 8 }
    }
    return {
      x: coords.left + (actions.anchorOffset?.dx ?? 0),
      y: coords.bottom + (actions.anchorOffset?.dy ?? 0)
    }
  })
  return (
    <AnchoredMenu
      ariaLabel="Code actions"
      header={{
        icon: 'lightbulb',
        title: 'Code Actions',
        detail: props.actions.detail ?? cursorDetail(props.view.state)
      }}
      groups={menu().groups}
      groupLabels={menu().labels}
      density="compact"
      at={at()}
      returnFocus={() => props.view.contentDOM}
      onClose={() => closeEditorDialog(props.view)}
    />
  )
}
