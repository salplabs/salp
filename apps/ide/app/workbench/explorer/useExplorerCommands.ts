import { writeClipboardText } from '@salplabs/ui'
import { targetDirectoryFor, type ExplorerClipboardStore } from './explorerClipboard'
import type { FileTreeEntry } from './fileTree'
import { hasAltModifier, isMacPlatform, normalizeKeyboardShortcut } from '~/shell/actions/keyboard'
import type { ExplorerHost } from './explorerHost'
import type { NotificationSink } from '~/shell/notifications/notifications'
import type { useExplorerTree } from './useExplorerTree'
import { createProgress } from './explorerProgress'
import { importFiles } from './explorerImport'
import { createExplorerMenu } from './explorerMenu'
import { useExplorerDelete } from './useExplorerDelete'
import { useExplorerNaming } from './useExplorerNaming'
import { useExplorerTransfers } from './useExplorerTransfers'
import { useExplorerTrash } from './useExplorerTrash'

/** What the explorer does with files. Each topic has its module, and this connects them. */
export function useExplorerCommands(options: {
  host: ExplorerHost
  tree: ReturnType<typeof useExplorerTree>
  toast: NotificationSink
  reveal(path: string, focus?: boolean): void
  clipboardStore: ExplorerClipboardStore
}) {
  const { host, tree, toast, reveal, clipboardStore } = options
  const context = { host, tree, reveal, ...createProgress(toast) }
  const { reportError } = context
  const naming = useExplorerNaming(context)
  const deletion = useExplorerDelete(context)
  const trash = useExplorerTrash(context)
  const { cancelCut, ...transfers } = useExplorerTransfers(context, {
    clipboardStore,
    startRename: naming.startRename
  })
  const { requestDelete } = deletion
  const { setClipboard, paste } = transfers

  function absolutePath(path: string): string {
    const root = host.projectPath
    if (!root) return path
    const separator = root.includes('\\') && !root.includes('/') ? '\\' : '/'
    return path
      ? `${root.replace(/[\\/]$/, '')}${separator}${path.replaceAll('/', separator)}`
      : root
  }

  async function copyPaths(entries: readonly FileTreeEntry[], relative: boolean) {
    const text = entries.map(entry => (relative ? entry.path : absolutePath(entry.path))).join('\n')
    try {
      await writeClipboardText(text)
      toast.add({
        title: relative ? 'Relative path copied' : 'Path copied',
        description: text,
        color: 'success',
        icon: 'i-lucide-clipboard-check'
      })
    } catch (err) {
      reportError('Could not copy to clipboard', err)
    }
  }

  const contextMenu = createExplorerMenu(context, {
    ...naming,
    ...deletion,
    ...transfers,
    copyPaths
  })

  /** Explorer keyboard shortcuts on the focused/selected rows; the tree owns open and rename keys. */
  function onKeydown(
    event: KeyboardEvent,
    focused: FileTreeEntry | null,
    selection: readonly FileTreeEntry[]
  ) {
    const primary = event.metaKey || event.ctrlKey
    const alt = hasAltModifier(event)
    const composed = alt && isMacPlatform() && !/^[a-z]$/i.test(event.key)
    const key = (composed ? normalizeKeyboardShortcut(event, true).key : event.key).toLowerCase()
    const subjects = selection.length > 0 ? selection : focused ? [focused] : []
    if ((event.key === 'Delete' || (primary && event.key === 'Backspace')) && subjects.length > 0) {
      event.preventDefault()
      void requestDelete(subjects)
    } else if (primary && alt && key === 'c' && subjects.length > 0) {
      event.preventDefault()
      void copyPaths(subjects, event.shiftKey)
    } else if (primary && !alt && key === 'c' && subjects.length > 0) {
      event.preventDefault()
      setClipboard(subjects, 'copy')
    } else if (primary && !alt && key === 'x' && subjects.length > 0) {
      event.preventDefault()
      setClipboard(subjects, 'cut')
    } else if (primary && !alt && key === 'v') {
      event.preventDefault()
      void paste(focused)
    } else if (alt && event.shiftKey && key === 'f' && focused) {
      event.preventDefault()
      host.findInFolder(targetDirectoryFor(focused.path, focused.kind))
    } else if (event.key === 'Escape') {
      cancelCut()
    }
  }

  return {
    pending: context.pending,
    ...naming,
    ...deletion,
    ...trash,
    ...transfers,
    importFiles: (files: readonly File[], toDirectory: string) =>
      importFiles(context, files, toDirectory),
    contextMenu,
    onKeydown
  }
}
