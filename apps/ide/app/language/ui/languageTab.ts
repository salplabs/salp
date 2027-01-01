import type { OutputTab } from '~/workbench/output/bottomPanels'

export const languageTab: OutputTab = {
  id: 'language',
  label: 'Language Server',
  icon: 'i-lucide-message-square-code',
  scope: 'project',
  load: () => import('./LanguageOutput'),
  activity({ host }) {
    const { status } = host.language
    return {
      status:
        status === 'error'
          ? 'error'
          : status === 'connecting' || status === 'recovering'
            ? 'busy'
            : null
    }
  }
}
