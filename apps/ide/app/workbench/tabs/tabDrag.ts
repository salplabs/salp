import { createMemo } from '@solidjs/signals'
import { announce } from '@salplabs/ui'
import { salpDrag, type SalpDragPayload } from '~/workbench/editor/drag'
import { salpDropHover } from '~/workbench/editor/dnd'
import type { EditorTab } from './editorTabs'
import type { TabLabels } from './tabLabels'
import type { EditorGroupActions, EditorGroupInput } from '~/workbench/editor/groupInput'

export function createTabDrag(
  props: EditorGroupInput,
  labels: TabLabels,
  actions: EditorGroupActions
) {
  const { groupTabs, tabGroup, tabLabel, tabPath } = labels
  let tabGroupDropTarget: HTMLElement | null = null
  let list: HTMLElement | null = null
  let line: HTMLElement | null = null

  function setTabInsertIndex(index: number | null) {
    if (!line || !list) {
      return
    }
    if (index == null || groupTabs().length === 0) {
      line.style.opacity = '0'
      return
    }
    const tabs = list.querySelectorAll<HTMLElement>('.salp-editor-tab')
    const listRect = list.getBoundingClientRect()
    let x: number
    if (index >= tabs.length) {
      const last = tabs[tabs.length - 1]
      x = last ? last.getBoundingClientRect().right - listRect.left : 0
    } else {
      const tab = tabs[index]
      x = tab ? tab.getBoundingClientRect().left - listRect.left : 0
    }
    line.style.opacity = '1'
    line.style.transform = `translateX(${Math.max(0, x - 1)}px)`
  }

  /** Moves a tab one position to the left or right. */
  function moveTabBy(tab: EditorTab, delta: -1 | 1) {
    const tabs = groupTabs()
    const index = tabs.findIndex(entry => entry.id === tab.id)
    const neighbour = tabs[index + delta]
    if (index < 0 || !neighbour) return false
    actions.moveTab({
      tabId: tab.id,
      toGroupId: props.group.id,
      targetTabGroupId: tabGroup(neighbour)?.id ?? null,
      index: delta < 0 ? index - 1 : index + 2
    })
    announce(`${tabLabel(tab)}, tab ${index + 1 + delta} of ${tabs.length}`)
    return true
  }

  /** Starts a drag once the pointer moves. Dropping a preview tab pins it. */
  function startTabDrag(event: PointerEvent, tab: EditorTab) {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
      return
    salpDrag.start(
      event,
      { kind: 'tab', tabId: tab.id, path: tabPath(tab) },
      {
        source: event.currentTarget as HTMLElement,
        onEnd: dropped => {
          if (!dropped) return
          const dragged = groupTabs().find(entry => entry.id === tab.id)
          if (dragged?.preview) actions.pin(dragged.id)
        }
      }
    )
  }

  /** Where a drop on this group's pane would open the tab or file. */
  const dropMode = createMemo(() => {
    const hover = salpDropHover()
    if (!hover || hover.groupId !== props.group.id) {
      return null
    }
    return hover.mode
  })

  /** The label and position of the highlighted drop area. */
  const dropHint = createMemo(() => {
    switch (dropMode()) {
      case 'before':
        return { label: 'Split Left', icon: 'i-lucide-panel-left', areaClass: 'left-1.5 right-1/2' }
      case 'after':
        return {
          label: 'Split Right',
          icon: 'i-lucide-panel-right',
          areaClass: 'left-1/2 right-1.5'
        }
      case 'open':
        return { label: 'Open Here', icon: 'i-lucide-app-window', areaClass: 'left-1.5 right-1.5' }
      default:
        return null
    }
  })

  function clearTabGroupDrop() {
    tabGroupDropTarget?.classList.remove('salp-editor-tab--group-drop', 'salp-file-tab--group-drop')
    tabGroupDropTarget = null
  }

  function clearTabInsert() {
    setTabInsertIndex(null)
    clearTabGroupDrop()
  }

  type StripHint =
    | { kind: 'insert'; index: number; tabGroupId: string | null }
    | { kind: 'group'; targetTabId: string; el: HTMLElement }
    | { kind: 'open' }

  /**
   * Dropping a tab on the middle half of an ungrouped tab creates a tab group. Everywhere else it
   * is inserted beside the target tab and joins that tab's group, if it has one.
   */
  function stripHint(
    payload: SalpDragPayload,
    point: { x: number; el: Element }
  ): StripHint | undefined {
    if (payload.kind === 'explorer')
      return payload.entryKind === 'file' ? { kind: 'open' } : undefined
    const tabs = groupTabs()
    const el = point.el.closest<HTMLElement>('[data-tab-id]')
    const index = el ? tabs.findIndex(tab => tab.id === el.dataset.tabId) : -1
    const target = tabs[index]
    if (!el || !target) return { kind: 'insert', index: tabs.length, tabGroupId: null }
    const rect = el.getBoundingClientRect()
    const ratio = (point.x - rect.left) / Math.max(rect.width, 1)
    const group = tabGroup(target)
    if (!group && target.id !== payload.tabId && ratio > 0.25 && ratio < 0.75)
      return { kind: 'group', targetTabId: target.id, el }
    return { kind: 'insert', index: ratio < 0.5 ? index : index + 1, tabGroupId: group?.id ?? null }
  }

  function showStripHint(hint: StripHint) {
    clearTabGroupDrop()
    if (hint.kind !== 'group') {
      setTabInsertIndex(hint.kind === 'insert' ? hint.index : null)
      return
    }
    setTabInsertIndex(null)
    tabGroupDropTarget = hint.el
    hint.el.classList.add('salp-editor-tab--group-drop', 'salp-file-tab--group-drop')
  }

  /** Accepts tabs, to reorder or group them, and Explorer files, to open them. */
  function bindTabStrip(el: HTMLElement) {
    return salpDrag.bindTarget(el, {
      over: (payload, point) => {
        const hint = stripHint(payload, point)
        if (hint) showStripHint(hint)
        return hint
      },
      leave: clearTabInsert,
      drop: (payload, hint: StripHint) => {
        clearTabInsert()
        if (payload.kind === 'explorer') {
          actions.focus()
          actions.openPath({ path: payload.path, preview: false, targetGroupId: props.group.id })
        } else if (hint.kind === 'group')
          actions.groupTab({ tabId: payload.tabId, targetTabId: hint.targetTabId })
        else if (hint.kind === 'insert')
          actions.moveTab({
            tabId: payload.tabId,
            toGroupId: props.group.id,
            targetTabGroupId: hint.tabGroupId,
            index: hint.index
          })
      }
    })
  }

  return {
    bindTabStrip(tabs: HTMLElement, insertLine: HTMLElement) {
      list = tabs
      line = insertLine
      const unbind = bindTabStrip(tabs.closest<HTMLElement>('[data-salp-tab-strip]') ?? tabs)
      return () => {
        unbind()
        list = line = null
      }
    },
    tabList: () => list,
    moveTabBy,
    startTabDrag,
    dropHint
  }
}
