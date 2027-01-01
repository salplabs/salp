import { createMemo, createSignal } from '@solidjs/signals'
import type { MenuItem } from '@salplabs/ui'
import type { ExplorerHost } from './explorerHost'
import type { SidebarOpenEditor, SidebarProjectOperation } from '~/shell/sidebar/sidebarHost'
import type { IdeMenuSections } from '~/shell/menus/contextMenu'
import type { SavedTabGroup } from '~/workbench/tabs/savedTabGroups'
import type { SavedTabGroups } from '~/workbench/tabs/useSavedTabGroups'

export type OpenEditorRow =
  | (SidebarOpenEditor & { type: 'editor'; key: string; grouped: boolean })
  | { type: 'group'; key: string; label: string; groupId: string }
const editorKey = (editor: SidebarOpenEditor) => `${editor.groupId}:${editor.tabId}`
type MenuItems = (sections: IdeMenuSections, stillValid?: () => boolean) => MenuItem[][]

export function createOpenEditors(
  host: Pick<
    ExplorerHost,
    'openEditors' | 'activateEditor' | 'closeEditors' | 'openFile' | 'revealInExplorer'
  >,
  activation: () => unknown,
  menuItems: MenuItems
) {
  const [focused, setFocused] = createSignal<string | null>(() => (activation(), null))
  const [selection, setSelection] = createSignal<readonly string[]>(() => (activation(), []))
  // Nobody reads the rows until the section opens.
  const rows = createMemo(
    () => {
      const editors = host.openEditors
      const grouped = editors.some(editor => editor.groupId !== editors[0]!.groupId)
      const out: OpenEditorRow[] = []
      let lastGroup: string | null = null
      for (const editor of editors) {
        const { groupId } = editor
        if (grouped && groupId !== lastGroup)
          out.push({
            type: 'group',
            key: `group:${groupId}`,
            label: `Group ${editor.groupIndex + 1}`,
            groupId
          })
        lastGroup = groupId
        out.push({ ...editor, type: 'editor', key: editorKey(editor), grouped })
      }
      return out
    },
    { lazy: true }
  )
  const dirtyCount = createMemo(() =>
    host.openEditors.reduce((count, editor) => count + (editor.dirty ? 1 : 0), 0)
  )
  const editorsOf = (rows: readonly OpenEditorRow[]) => {
    const keys = new Set(rows.map(row => row.key))
    return host.openEditors.filter(
      editor => keys.has(editorKey(editor)) || keys.has(`group:${editor.groupId}`)
    )
  }
  return {
    rows,
    dirtyCount,
    focused,
    setFocused,
    selection,
    setSelection,
    open: (row: OpenEditorRow) => {
      if (row.type === 'editor') host.activateEditor(row.groupId, row.tabId)
    },
    close: (rows: readonly OpenEditorRow[]) => host.closeEditors(editorsOf(rows)),
    any: () => host.openEditors.length > 0,
    closeAll: () => host.closeEditors(host.openEditors),
    menu(row: OpenEditorRow | null, selected: readonly OpenEditorRow[]) {
      if (!row) return []
      const targets = editorsOf(selected.includes(row) ? selected : [row])
      if (!targets.length) return []
      const single = targets.length === 1 ? targets[0]! : null
      const others = host.openEditors.filter(
        editor => !targets.includes(editor) && (!single || editor.groupId === single.groupId)
      )
      const sections: IdeMenuSections = [
        [
          {
            label: single ? 'Close' : `Close ${targets.length} Editors`,
            icon: 'i-lucide-x',
            onSelect: () => host.closeEditors(targets)
          },
          {
            label: 'Close Others',
            icon: 'i-lucide-copy-x',
            disabled: !others.length,
            onSelect: () => host.closeEditors(others)
          },
          {
            label: 'Close All',
            icon: 'i-lucide-x-square',
            onSelect: () => host.closeEditors(host.openEditors)
          }
        ]
      ]
      if (single)
        sections.push([
          {
            label: 'Reveal in Explorer View',
            icon: 'i-lucide-locate-fixed',
            onSelect: () => host.revealInExplorer(single.path)
          },
          {
            label: 'Open to the Side',
            icon: 'i-lucide-columns-2',
            onSelect: () => host.openFile(single.path, { preview: false, side: true })
          }
        ])
      return menuItems(sections)
    }
  }
}

export function createSavedGroups(
  saved: SavedTabGroups,
  host: Pick<ExplorerHost, 'captureProjectOperation'>,
  activation: () => unknown,
  menuItems: MenuItems,
  report: (cause: unknown, title: string) => void
) {
  const { list, loading, error } = saved
  const [focused, setFocused] = createSignal<string | null>(() => (activation(), null))
  const [selection, setSelection] = createSignal<readonly string[]>(() => (activation(), []))
  const exists = (group: SavedTabGroup) => saved.listNow().includes(group)
  type Request = { group: SavedTabGroup; owner: SidebarProjectOperation }
  let running: Request | null = null
  const [busyWith, setBusy] = createSignal<Request | null>(() => (activation(), null))
  const [renameRequest, setRenaming] = createSignal<Request | null>(() => (activation(), null))
  const listed = (request: Request | null) =>
    request && list().includes(request.group) ? request.group : null
  const busy = createMemo(() => listed(busyWith()))
  const renaming = createMemo(() => listed(renameRequest()))
  const valid = (request: Request | null) =>
    !!request && request.owner.isCurrent() && exists(request.group)

  /** One at a time, as each one writes the list. */
  async function run(group: SavedTabGroup, operation: () => unknown, title: string) {
    const owner = host.captureProjectOperation()
    if (!owner || valid(running) || loading() || !exists(group)) return
    const request = (running = { group, owner })
    setBusy(request)
    const current = () => running === request && owner.isCurrent()
    try {
      const done = await operation()
      if (!done && current() && error()) report(error(), title)
    } catch (cause) {
      if (current()) report(cause, title)
    } finally {
      if (running === request) {
        running = null
        setBusy(null)
      }
    }
  }
  const open = (group: SavedTabGroup) =>
    run(group, () => saved.open(group.id), 'Could not open saved group')
  return {
    list,
    loading,
    error,
    hasPending: saved.hasPending,
    updating: (group: SavedTabGroup) => busy() === group || saved.isSyncing(group.id),
    focused,
    setFocused,
    selection,
    setSelection,
    renaming,
    open,
    reload: () => void saved.reload().catch(cause => report(cause, 'Could not read saved groups')),
    cancelRename: () => setRenaming(null),
    rename(name: string) {
      const request = renameRequest()
      setRenaming(null)
      if (request && valid(request))
        void run(
          request.group,
          () => saved.rename(request.group.id, name),
          'Could not rename saved group'
        )
    },
    menu(group: SavedTabGroup | null) {
      if (!group || !exists(group)) return []
      const disabled = valid(running) || loading()
      return menuItems(
        [
          [
            {
              label: 'Open Group',
              icon: 'i-lucide-panel-top',
              disabled,
              onSelect: () => open(group)
            },
            {
              label: 'Rename Saved Group',
              icon: 'i-lucide-pencil',
              disabled,
              onSelect: () => {
                const owner = host.captureProjectOperation()
                if (owner) setRenaming({ group, owner })
              }
            },
            {
              label: 'Save Tab Group',
              icon: 'i-lucide-bookmark-plus',
              disabled: disabled || saved.syncMode() !== 'manual' || saved.isSyncing(group.id),
              onSelect: () =>
                run(group, () => saved.syncSaved(group.id), 'Could not save tab group')
            }
          ],
          [
            {
              label: 'Remove Saved Group',
              icon: 'i-lucide-bookmark-minus',
              disabled,
              onSelect: () =>
                run(group, () => saved.remove(group.id), 'Could not remove saved group')
            }
          ]
        ],
        () => exists(group)
      )
    }
  }
}
