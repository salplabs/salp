import {
  resolveAction,
  invokeAction,
  actionIsAvailable,
  actionMenuEntries,
  resolveActionValue,
  type ActionContext,
  type IdeActionColor,
  type IdeAction,
  type MenuEntry
} from '../actions/actions'
import { displayKeybindParts } from '../actions/keybinds'

/** The small common subset used by dropdown and context menus. */
export type IdeMenuItem = {
  /** The action the item runs or opens, so a surface can pick its own items. */
  actionId?: string
  label?: string
  description?: string
  icon?: string
  color?: IdeActionColor
  type?: 'label' | 'separator' | 'link' | 'checkbox'
  disabled?: boolean
  checked?: boolean
  badge?: string
  badgeColor?: IdeActionColor
  kbds?: string[]
  /** Shown in the icon bar of menus that have one. */
  quick?: boolean
  children?: IdeMenuItem[][]
  onSelect?: () => void | Promise<void>
}

export type IdeMenuSections = IdeMenuItem[][]

type ContextMenuActionOptions = {
  mac?: boolean
  onAction?: (action: IdeAction) => void | Promise<void>
}

export function actionMenuItem(
  action: IdeAction,
  context: ActionContext,
  options: ContextMenuActionOptions = {}
): IdeMenuItem {
  const {
    title,
    icon,
    disabled,
    pressed,
    badge,
    badgeColor,
    keybind: bind
  } = resolveAction(action, context)

  return {
    actionId: action.id,
    label: title,
    description: resolveActionValue(action.description, undefined),
    icon,
    color: action.color,
    disabled,
    ...(pressed === undefined ? {} : { type: 'checkbox' as const, checked: pressed }),
    badge,
    badgeColor,
    kbds: bind ? displayKeybindParts(bind, options.mac) : undefined,
    quick: action.quick,
    onSelect: action.run
      ? async () => {
          if (!actionIsAvailable(action, context)) return
          if (options.onAction) {
            await options.onAction(action)
          } else {
            await invokeAction(action, context)
          }
        }
      : undefined
  }
}

function entryItem(
  entry: MenuEntry,
  context: ActionContext,
  options: ContextMenuActionOptions
): IdeMenuItem {
  if (entry.type === 'action') {
    return actionMenuItem(entry.action, context, options)
  }
  if (entry.type === 'separator') {
    return { type: 'separator' }
  }
  return {
    actionId: entry.actionId,
    label: entry.label,
    icon: entry.icon,
    color: entry.color,
    badge: entry.badge,
    badgeColor: entry.badgeColor,
    description: entry.description,
    disabled: entry.disabled,
    children: menuSectionsFromEntries(entry.entries, context, options)
  }
}

/** Convert the normalized action menu entries to presentation menu sections. */
export function menuSectionsFromEntries(
  entries: MenuEntry[],
  context: ActionContext,
  options: ContextMenuActionOptions = {}
): IdeMenuSections {
  const sections: IdeMenuSections = [[]]
  for (const entry of entries) {
    if (entry.type === 'separator') {
      if (sections.at(-1)?.length) sections.push([])
      continue
    }
    sections.at(-1)!.push(entryItem(entry, context, options))
  }
  return sections.filter(section => section.length > 0)
}

export function menuSectionsFromActions(
  groups: import('../actions/actions').IdeActionGroup[],
  context: ActionContext,
  surface: import('../actions/actions').IdeActionSurface = 'contextMenu',
  options: ContextMenuActionOptions = {}
): IdeMenuSections {
  return menuSectionsFromEntries(actionMenuEntries(groups, context, surface), context, options)
}
