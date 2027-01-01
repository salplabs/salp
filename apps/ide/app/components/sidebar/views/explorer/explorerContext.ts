import { createSignal } from '@solidjs/signals'
import { isOperationRetired } from '@salplabs/ide-core/workspace'
import type { SidebarHost, SidebarProjectOperation } from '~/shared/sidebarHost'
import { ancestorPaths } from '~/utils/fileTree'
import type { NotificationSink } from '~/utils/notifications'
import type { useExplorerTree } from './useExplorerTree'

/** Drop nested entries whose ancestor is also part of the selection. */
export function topLevelEntries<T extends { path: string }>(entries: readonly T[]): T[] {
  const paths = new Set(entries.map(entry => entry.path))
  return entries.filter(entry => !ancestorPaths(entry.path).some(ancestor => paths.has(ancestor)))
}

/** What every command of the explorer needs: the project, the tree, and ways to report. */
export function createExplorerContext(options: {
  host: SidebarHost
  tree: ReturnType<typeof useExplorerTree>
  toast: NotificationSink
  /** Select + scroll to a path once it is visible. */
  reveal: (path: string, focus?: boolean) => void
}) {
  const { host, tree, toast, reveal } = options
  const [pending, setPending] = createSignal(false)
  let pendingRequest = 0
  /** Shows the explorer as busy until the returned function is called. */
  function beginPending() {
    const request = ++pendingRequest
    setPending(() => true)
    return () => {
      if (request === pendingRequest) setPending(() => false)
    }
  }

  function reportError(title: string, err: unknown) {
    toast.add({
      title,
      description: err instanceof Error ? err.message : String(err),
      color: 'error',
      icon: 'i-lucide-triangle-alert'
    })
  }

  function reportOperationError(operation: SidebarProjectOperation, title: string, err: unknown) {
    if (operation.isCurrent()) reportError(title, err)
    else if (!isOperationRetired(err)) console.error(`[salp] ${title} in retired project`, err)
  }

  return { host, tree, toast, reveal, pending, beginPending, reportError, reportOperationError }
}

export type ExplorerContext = ReturnType<typeof createExplorerContext>
