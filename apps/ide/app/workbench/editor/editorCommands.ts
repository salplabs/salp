import { createSignal } from '@solidjs/signals'
import { whenSettled } from '~/shared/settled'
import type { EditorDocuments } from './useWorkspace'
import { sameDocumentPath } from './documentIdentity'
import type { MountedGroup } from './groupInput'
import type { EditorTabCommand } from './tabCommands'

export type EditorCommands = ReturnType<typeof createEditorCommands>['commands']

/** Commands follow the focused group across view mounts and project switches. */
export function createEditorCommands(docs: EditorDocuments) {
  const { focusedGroupId } = docs
  const [hasGroups, setHasGroups] = createSignal(false, { ownedWrite: true })
  const mounted = new Map<string, MountedGroup>()
  function bindGroup(id: string, group: MountedGroup) {
    mounted.set(id, group)
    if (mounted.size === 1) setHasGroups(true)
    return () => {
      if (mounted.get(id) !== group) return
      mounted.delete(id)
      if (!mounted.size) setHasGroups(false)
    }
  }
  const focusedGroupNow = () => mounted.get(docs.groupStore.getFocusedGroupId())
  function focusedGroup() {
    // Track the signal, so that views update on a focus change. The store already has the new focus
    // when a command runs.
    void focusedGroupId()
    return focusedGroupNow()
  }

  const focusedEditorNow = () => focusedGroup()?.handleNow()

  /** The group with the focus if its file can change. */
  function editableGroup() {
    const group = focusedGroup()
    return group?.isReadonly() ? undefined : group
  }

  function canFormat() {
    return editableGroup()?.handle()?.canFormat?.() ?? false
  }

  async function revealPath(
    path: string,
    line?: number,
    column?: number,
    tabId?: string,
    isCurrent?: () => boolean
  ) {
    if (!mounted.size || isCurrent?.() === false) return
    const tab = tabId ? docs.groupStore.getTab(tabId) : undefined
    const group =
      tab && sameDocumentPath(tab.path, path)
        ? docs.groupStore.listGroups().find(group => group.tabIds.includes(tab.id))
        : undefined
    if (group && tab) docs.setActiveTab(group.id, tab.id)
    else if (!docs.showFile(path) && docs.getResource(path)) docs.open({ path, preview: false })
    const target = docs.groupStore.getActiveTab()
    // A new split can still be mounting. A replacement view must not inherit a pending reveal.
    const view = focusedGroupNow()
    const ownsReveal = () =>
      !!target &&
      docs.groupStore.getActiveTab() === target &&
      (!view || focusedGroupNow() === view) &&
      isCurrent?.() !== false
    await whenSettled()
    if (ownsReveal()) focusedGroupNow()?.revealPosition(line, column, ownsReveal)
  }

  const commands = {
    openTabMenu: () => focusedGroup()?.openTabMenu() ?? false,
    canOpenTabMenu: () => focusedGroup()?.canOpenTabMenu() ?? false,
    runTabCommand: (command: EditorTabCommand) => focusedGroup()?.runTabCommand(command) ?? false,
    canRunTabCommand: (command: EditorTabCommand) =>
      focusedGroup()?.canRunTabCommand(command) ?? false,
    canFormat,
    canCopySelection: () => focusedGroup()?.handle()?.canCopySelection?.() ?? false,
    canCutSelection: () => editableGroup()?.handle()?.canCutSelection?.() ?? false,
    canPasteClipboard: () => editableGroup()?.handle()?.canPasteClipboard?.() ?? false,
    copySelection: () => focusedEditorNow()?.copySelection?.(),
    cutSelection: () => editableGroup()?.handleNow()?.cutSelection?.(),
    pasteClipboard: () => editableGroup()?.handleNow()?.pasteClipboard?.(),
    focusEditor: () => focusedGroup()?.focusEditor(),
    revealPath,
    getActionGroups: () => focusedGroup()?.toolbar() ?? [],
    canUndo: () => focusedGroup()?.history.canUndo ?? false,
    canRedo: () => focusedGroup()?.history.canRedo ?? false,
    selectAll: () => focusedEditorNow()?.selectAll?.(),
    getHistoryController: () => focusedGroup()?.history,
    getFooterHints: () => focusedGroup()?.footerHints() ?? []
  }

  return { commands, bindGroup, hasGroups }
}
