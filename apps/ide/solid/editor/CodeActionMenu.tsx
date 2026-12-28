import { createMemo } from 'solid-js'
import { AnchoredMenu, type MenuItem } from '@salpland/ui'
import { mainRange } from '@salpland/code-editor/document'
import type {
  EditorActions,
  EditorPanelAction,
  EditorPanels
} from '../../app/workbench/codeEditor/panels'
import { cursorDetail } from '../../app/workbench/codeEditor/cursorDetail'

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
export function CodeActionMenu(props: { actions: EditorActions; panels: EditorPanels }) {
  const menu = createMemo(() => codeActionGroups(props.actions.actions))
  const at = createMemo(() => {
    const { actions } = props
    const { view } = props.panels
    const coords = view.boxOf(actions.anchor ?? mainRange(view.model.selection).head)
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
        detail: props.actions.detail ?? cursorDetail(props.panels.view.model)
      }}
      groups={menu().groups}
      groupLabels={menu().labels}
      density="compact"
      at={at()}
      returnFocus={() => props.panels.view.content}
      onClose={() => props.panels.closeDialog()}
    />
  )
}
