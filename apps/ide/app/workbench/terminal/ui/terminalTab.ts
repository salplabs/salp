import type { OutputTab } from '~/workbench/output/bottomPanels'

export const terminalTab: OutputTab = {
  id: 'terminal',
  label: 'Terminal',
  icon: 'i-lucide-square-terminal',
  scope: 'desktop',
  load: () => import('./TerminalOutput'),
  activity({ host }) {
    const count = host.terminal.sessions.length
    return { badge: count > 1 ? count : undefined }
  },
  select(terminal) {
    void terminal.ensureSession()
  }
}
