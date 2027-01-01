import type { ActionContext, IdeActionGroup } from '~/shell/actions/actions'
import { menuSectionsFromActions } from '~/shell/menus/contextMenu'
import type { EditorMenuGroup } from '~/workbench/codeEditor/types'

export function editorMenuSections(groups: EditorMenuGroup[], context: ActionContext) {
  const sections: IdeActionGroup[] = []
  const more: IdeActionGroup = { id: 'editor-more', actions: [] }
  for (const { id, actions, submenu } of groups) {
    const group = { id, actions: actions.filter(action => action.quick || !action.disabled) }
    if (!group.actions.length) continue
    if (submenu) more.actions.push({ id, ...submenu, submenu: [group] })
    else sections.push(group)
  }
  sections.push(more)
  return menuSectionsFromActions(sections, context)
}
