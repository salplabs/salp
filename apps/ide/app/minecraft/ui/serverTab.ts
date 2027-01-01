import type { OutputTab } from '~/workbench/output/bottomPanels'

export const serverTab: OutputTab = {
  id: 'server',
  label: 'Server',
  icon: 'i-lucide-server',
  scope: 'native',
  load: () => import('./ServerOutput'),
  activity({ host }) {
    const state = host.server.status?.state
    return {
      status:
        state === 'running'
          ? 'success'
          : state === 'failed'
            ? 'error'
            : state === 'installing' || state === 'starting' || state === 'stopping'
              ? 'busy'
              : null
    }
  }
}
