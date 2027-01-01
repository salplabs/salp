import type { OutputTab } from '~/workbench/output/bottomPanels'

export const debuggerTab: OutputTab = {
  id: 'debugger',
  label: 'Debugger',
  icon: 'i-lucide-bug',
  scope: 'desktop',
  load: () => import('./DebuggerOutput'),
  activity({ debugger: session }) {
    const status = session?.status() ?? 'idle'
    return {
      status:
        status === 'paused'
          ? 'warning'
          : status === 'running'
            ? 'success'
            : status === 'idle'
              ? null
              : 'busy'
    }
  }
}
