import { createSignal } from '@solidjs/signals'
import { isOperationRetired } from '@salplabs/ide-core/workspace'
import type { ExplorerHost } from './explorerHost'
import type { SidebarProjectOperation } from '~/shell/sidebar/sidebarHost'
import type { NotificationSink } from '~/shell/notifications/notifications'
import type { useExplorerTree } from './useExplorerTree'

type Tree = ReturnType<typeof useExplorerTree>
export type ExplorerWrite<
  HostKeys extends keyof ExplorerHost,
  TreeKeys extends keyof Tree
> = ReturnType<typeof createProgress> & {
  host: Pick<ExplorerHost, 'captureProjectOperation' | 'applyMutation' | HostKeys>
  tree: Pick<Tree, 'refreshDirectories' | TreeKeys>
  reveal(path: string, focus?: boolean): void
}

export function createProgress(toast: NotificationSink) {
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

  return { toast, pending, beginPending, reportError, reportOperationError }
}
