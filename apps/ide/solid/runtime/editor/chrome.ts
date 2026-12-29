import { createMemo, mapArray } from '@solidjs/signals'

import {
  resolveEditorActionEntries,
  type EditorActionGroup
} from '../../../app/workbench/editor/editorActions'
import {
  actionIsAvailable,
  actionMenuEntries,
  invokeAction,
  keybindParts,
  resolveActionBadge,
  resolveActionValue,
  resolveKeybind,
  trackKeybinds,
  type ActionContext,
  type IdeActionEntry
} from '../../../app/utils/actions'
import { menuSectionsFromEntries, type IdeMenuSections } from '../../../app/utils/contextMenu'
import type { EditorMenuItem, EditorToolbarEntry, EditorToolbarGroup } from '../../editor/contracts'
import { live } from '../live'

/** Menus for display. Their items are plain data, and an item's `id` runs it. */
export function createEditorMenus() {
  const selects = new Map<string, () => unknown>()
  const items = (sections: IdeMenuSections, prefix: string, register = true): EditorMenuItem[][] =>
    sections.map((section, index) =>
      section.map((item, offset) => {
        const id = `${prefix}:${index}:${offset}`
        if (register) {
          if (item.onSelect && !item.disabled) selects.set(id, item.onSelect)
          else selects.delete(id)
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
          children: item.children ? items(item.children, id, register) : undefined
        }
      })
    )
  return { items, run: (id: string) => selects.get(id)?.() }
}

/** The action bar of an editor. Each button follows only what it shows itself. */
export function createEditorToolbar(
  source: () => EditorActionGroup[],
  menus: ReturnType<typeof createEditorMenus>,
  context: () => ActionContext
) {
  // Activating a control in this group's own chrome explicitly targets its
  // editor, including keyboard/assistive activation that sends no mouse events.
  const local = createMemo((): ActionContext => ({ ...context(), editorFocused: true }))

  const liveEntry = (row: () => { id: string; entry: IdeActionEntry; expanded: boolean }) => {
    const entry = () => row().entry
    const action = () => {
      const value = entry()
      return 'type' in value ? undefined : value
    }
    const search = () => {
      const value = entry()
      return 'type' in value && value.type === 'search' ? value : undefined
    }
    const submenu = () => {
      const value = action()
      if (!value?.submenu) return undefined
      const [item] = actionMenuEntries([{ id: 'toolbar', actions: [value] }], local(), 'tabBar')
      return item?.type === 'submenu' && item.entries.length ? item.entries : undefined
    }
    const hasMenu = createMemo(() => !!submenu())
    const menu = () =>
      menus.items(menuSectionsFromEntries(submenu() ?? [], local()), `action:${row().id}`)
    return live<EditorToolbarEntry>({
      id: () => row().id,
      type: () => {
        const value = entry()
        return 'type' in value ? value.type : 'action'
      },
      title: () => search()?.label ?? resolveActionValue(action()?.title, ''),
      icon: () => resolveActionValue(action()?.icon, undefined),
      disabled: () => !!action() && !actionIsAvailable(action()!, local()),
      active: () => resolveActionValue<boolean | undefined>(action()?.active, undefined),
      control: () => action()?.control ?? 'button',
      pressed: () => resolveActionValue<boolean | undefined>(action()?.pressed, undefined),
      badge: () => action() && resolveActionBadge(action()!),
      badgeTone: () => resolveActionValue(action()?.badgeColor, action()?.color),
      tone: () => action()?.color,
      shortcuts: () => {
        trackKeybinds()
        const keybind = action() && resolveKeybind(action()!)
        return keybind ? keybindParts(keybind) : []
      },
      expanded: () => row().expanded,
      placeholder: () => search()?.placeholder,
      value: () => resolveActionValue(search()?.value, ''),
      menu: () => (hasMenu() ? menu : undefined)
    })
  }
  const rows = createMemo(() =>
    source()
      .map(group => ({
        group,
        entries: resolveEditorActionEntries(group).map((entry, index) => ({
          id: 'id' in entry ? entry.id : `${group.id}:${index}`,
          entry,
          expanded: group.displayMode === 'expanded'
        }))
      }))
      .filter(({ entries }) => entries.length)
  )
  const groups = mapArray(
    rows,
    row =>
      live<EditorToolbarGroup>({
        id: () => row().group.id,
        label: () => row().group.label,
        placement: () => row().group.placement ?? 'start',
        entries: mapArray(() => row().entries, liveEntry, { keyed: entry => entry.id })
      }),
    { keyed: row => row.group.id }
  )
  const find = (id: string) => {
    for (const { entries } of rows()) for (const row of entries) if (row.id === id) return row.entry
    return undefined
  }
  const findSearch = (id: string) => {
    const entry = find(id)
    return entry && 'type' in entry && entry.type === 'search' ? entry : undefined
  }
  return {
    groups,
    run: (id: string) => {
      const entry = find(id)
      return entry && !('type' in entry)
        ? invokeAction(entry, { ...context(), editorFocused: true })
        : undefined
    },
    search: (id: string, value: string) => findSearch(id)?.onInput(value),
    searchKey: (id: string, event: KeyboardEvent) => findSearch(id)?.onKeydown?.(event)
  }
}
