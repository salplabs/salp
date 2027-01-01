import { isSidebarPaneId } from '~/utils/sidebarPanes'
import type { SessionContext } from './types'

export function attachSessionCommands(context: SessionContext) {
  const { session, host, commandBar, workflows, colorMode, safely } = context
  const { shell, library, panelLayout, editor, language, output } = session
  return host.attach(
    {
      resolveWorkflow: (id, choice) => safely(() => workflows.commands.resolveWorkflow(id, choice)),
      runAction: id => safely(() => shell.ideActions.run(id)),
      selectNavigation: id =>
        safely(() => {
          const { sidebarPrimaryItems, sidebarFooterItems, mobileTabItems } = session.navigation
          const item = [
            ...sidebarPrimaryItems(),
            ...sidebarFooterItems(),
            ...mobileTabItems()
          ].find(item => item.id === id)
          if (item && !item.disabled) item.onSelect()
        }),
      openMenu: id => session.worlds.onAppMenuOpen(id),
      openFolder: () => safely(() => shell.withDirtyGuard(() => library.workspace.openFolder())),
      showLibrary: () => panelLayout.showLibrary(),
      openSettings: shell.dialogs.openSettings,
      openCommandPalette: (mode = 'commands') => commandBar.show(mode),
      toggleColorMode: () => {
        colorMode.preference = editor.colorMode === 'dark' ? 'light' : 'dark'
      },
      runBuild: () =>
        safely(() => {
          if (!shell.hasProject() || ['saving', 'building'].includes(output.build.state().phase))
            return
          output.open()
          return output.build.runBuild()
        }),
      stopTesting: () => safely(() => output.build.stopTesting()),
      cancelBuild: () => output.build.cancel(),
      summonAgent: () => safely(async () => (await context.agent.load()).agent.requestSummon()),
      openRecentProject: id => safely(() => library.openRecent(id)),
      toggleSidebarRegion: region => panelLayout.toggleSidebarRegion(region),
      moveSidebarPane: (pane, region) => {
        if (isSidebarPaneId(pane)) shell.panels.movePane(pane, region)
      },
      setBuildProfile: profile => safely(() => shell.selectProfile(profile)),
      toggleOutput: () => output.toggle(),
      selectOutputTab: id => output.selectTab(id),
      setOutputMaximized: output.setMaximized,
      setOutputSize: size => {
        if (!Number.isFinite(size)) return
        output.panel.setSize(size)
        output.panel.expand()
      },
      showProblems: () => panelLayout.showProblems(),
      restartLanguage: () => safely(() => language.restartLanguageServer()),
      showLanguageLog: () => panelLayout.showLanguageServerLog(),
      copyLanguageReport: () => safely(() => language.copyLanguageServerReport()),
      windowControl: action =>
        safely(async () => {
          if (library.workspace.runtimeKind() !== 'tauri') return
          const { getCurrentWindow } = await import('@tauri-apps/api/window')
          const window = getCurrentWindow()
          if (action === 'minimize') await window.minimize()
          else if (action === 'maximize') await window.toggleMaximize()
          else await window.close()
        })
    },
    {
      notifications: context.notifications,
      agent: context.agent,
      windows: context.windows
    }
  )
}
