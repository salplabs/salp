import type { WorkbenchCommands } from '~/shell/host'
import type { Session } from '../createSession'
import type { LatePart } from '~/shared/latePart'
import type { AgentView } from '~/workbench/agent/agentView'
import type { useColorMode } from '~/settings/useColorMode'
import type { useWorkbenchWorkflows } from '~/shell/workflows/workflowBridge'

export function createShellCommands({
  session,
  workflows,
  colorMode,
  safely,
  agent
}: {
  session: Pick<Session, 'shell' | 'library' | 'layout' | 'editor' | 'output' | 'onAppMenuOpen'>
  workflows: ReturnType<typeof useWorkbenchWorkflows>
  colorMode: ReturnType<typeof useColorMode>
  agent: LatePart<AgentView>
  safely(operation: () => unknown): void
}): WorkbenchCommands {
  const { shell, library, layout, editor, output } = session
  // These buttons have no menu or palette entry.
  shell.appActions.registry.registerSource('window', {
    actions: () => [
      {
        id: 'work.toggleColorMode',
        title: 'Toggle Color Mode',
        surfaces: { command: false },
        run: () => {
          colorMode.preference = editor.colorMode === 'dark' ? 'light' : 'dark'
        }
      },
      {
        id: 'work.cancelBuild',
        title: 'Cancel Build',
        surfaces: { command: false },
        run: () => output.build.cancel()
      },
      {
        id: 'work.summonAgent',
        title: 'Summon Agent',
        surfaces: { command: false },
        run: async () => {
          await (await agent.load()).agent.desk.summon()
        }
      }
    ]
  })
  return {
    resolveWorkflow: (id, choice) => safely(() => workflows.commands.resolveWorkflow(id, choice)),
    runAction: id => safely(() => shell.appActions.run(id)),
    selectNavigation: item => {
      if (!item.disabled) safely(item.onSelect)
    },
    openMenu: session.onAppMenuOpen,
    openRecentProject: id => safely(() => library.openRecent(id)),
    toggleSidebarRegion: region => layout.panelLayout.toggleSidebarRegion(region),
    selectOutputTab: id => output.selectTab(id),
    setOutputMaximized: output.setMaximized,
    setOutputSize: size => {
      if (!Number.isFinite(size)) return
      output.panel.setSize(size)
      output.panel.expand()
    },
    windowControl: action =>
      safely(async () => {
        if (library.workspace.runtimeKind() !== 'tauri') return
        const { getCurrentWindow } = await import('@tauri-apps/api/window')
        const window = getCurrentWindow()
        if (action === 'minimize') await window.minimize()
        else if (action === 'maximize') await window.toggleMaximize()
        else await window.close()
      })
  }
}
