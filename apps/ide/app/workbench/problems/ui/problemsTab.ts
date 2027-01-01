import type { OutputTab } from '~/workbench/output/bottomPanels'

export const problemsTab: OutputTab = {
  id: 'problems',
  label: 'Problems',
  icon: 'i-lucide-circle-alert',
  scope: 'project',
  load: () => import('./ProblemsOutput'),
  activity({ counts }) {
    const { errors, warnings, infos } = counts()
    return {
      badge: errors + warnings + infos,
      badgeColor: errors ? 'error' : warnings ? 'warning' : 'neutral'
    }
  }
}
