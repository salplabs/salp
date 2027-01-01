import type { OutputTab } from '~/workbench/output/bottomPanels'

export const buildTab: OutputTab = {
  id: 'compiler',
  label: 'Build',
  icon: 'i-lucide-hammer',
  scope: 'always',
  load: () => import('./BuildOutput'),
  activity({ host }) {
    const { phase } = host.build.state
    return {
      status:
        phase === 'building' || phase === 'saving'
          ? 'busy'
          : phase === 'error' || phase === 'success'
            ? phase
            : null
    }
  }
}
