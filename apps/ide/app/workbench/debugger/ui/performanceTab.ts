import type { OutputTab } from '~/workbench/output/bottomPanels'

export const performanceTab: OutputTab = {
  id: 'performance',
  label: 'Performance',
  icon: 'i-lucide-activity',
  scope: 'desktop',
  load: () => import('./PerformanceOutput')
}
