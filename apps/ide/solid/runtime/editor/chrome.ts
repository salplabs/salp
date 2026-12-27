import {
  resolveEditorActionEntries,
  type EditorActionGroup
} from '../../../app/workbench/editor/editorActions'
import {
  actionMenuEntries,
  invokeAction,
  keybindParts,
  resolveAction,
  resolveActionValue,
  type ActionContext,
  type IdeActionSearch
} from '../../../app/utils/actions'
import { menuSectionsFromEntries, type IdeMenuSections } from '../../../app/utils/contextMenu'
import type { EditorMenuItem, EditorToolbarGroup } from '../../editor/contracts'

export function createEditorChrome(context: () => ActionContext) {
  // Activating a control in this group's own chrome explicitly targets its
  // editor, including keyboard/assistive activation that sends no mouse events.
  const localContext = (): ActionContext => ({ ...context(), editorFocused: true })
  const menus = new Map<string, () => unknown>()
  const searches = new Map<string, IdeActionSearch>()
  const actions = new Map<string, () => unknown>()
  const menu = (sections: IdeMenuSections, prefix: string, register = true): EditorMenuItem[][] =>
    sections.map((section, index) =>
      section.map((item, offset) => {
        const id = `${prefix}:${index}:${offset}`
        if (register) {
          if (item.onSelect && !item.disabled) menus.set(id, item.onSelect)
          else menus.delete(id)
        }
        return {
          id,
          label: item.label ?? '',
          icon: item.icon,
          disabled: !!item.disabled,
          checked: item.checked,
          badge: item.badge,
          badgeTone: item.badgeColor,
          tone: item.color,
          shortcuts: [...(item.kbds ?? [])],
          quick: item.quick,
          children: item.children ? menu(item.children, id, register) : undefined
        }
      })
    )
  const toolbar = (groups: EditorActionGroup[]): EditorToolbarGroup[] => {
    searches.clear()
    actions.clear()
    return groups
      .map(group => ({
        id: group.id,
        label: group.label,
        placement: group.placement ?? 'start',
        entries: resolveEditorActionEntries(group).map((entry, index) => {
          if ('type' in entry) {
            if (entry.type === 'search') {
              searches.set(entry.id, entry)
              return {
                id: entry.id,
                type: entry.type,
                title: entry.label,
                placeholder: entry.placeholder,
                value: resolveActionValue(entry.value, '')
              }
            }
            return { id: `${group.id}:${index}`, type: entry.type }
          }
          const resolved = resolveAction(entry, localContext())
          actions.set(entry.id, () => invokeAction(entry, localContext()))
          const items = actionMenuEntries(
            [{ id: 'toolbar', actions: [entry] }],
            localContext(),
            'tabBar'
          )
          const submenu =
            items[0]?.type === 'submenu'
              ? menuSectionsFromEntries(items[0].entries, localContext())
              : []
          return {
            id: entry.id,
            type: 'action' as const,
            ...resolved,
            expanded: group.displayMode === 'expanded',
            tone: entry.color,
            badgeTone: resolved.badgeColor,
            shortcuts: resolved.keybind ? keybindParts(resolved.keybind) : [],
            menu: submenu.length ? menu(submenu, `action:${entry.id}`) : undefined
          }
        })
      }))
      .filter(group => group.entries.length)
  }
  return {
    menu,
    toolbar,
    runMenu: (id: string) => menus.get(id)?.(),
    runAction: (id: string) => actions.get(id)?.(),
    search: (id: string, value: string) => searches.get(id)?.onInput(value),
    searchKey: (id: string, event: KeyboardEvent) => searches.get(id)?.onKeydown?.(event)
  }
}
