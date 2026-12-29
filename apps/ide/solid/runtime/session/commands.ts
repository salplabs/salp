import { isSidebarPaneId } from '~/utils/sidebarPanes'
import type { SessionContext } from './types'

export function attachSessionCommands(context: SessionContext) {
  const {
    page,
    host,
    commandBridge,
    explorerBridge,
    workflows,
    colorMode,
    sidebarBridge,
    activeSidebarPane,
    panels,
    editorBridge,
    outputBridge,
    safely
  } = context
  const { shell, library, sidebar, editor, status, output, command } = page
  return host.attach(
    {
      runNoticeAction: action => safely(() => context.notices.run(action)),
      ...commandBridge.commands,
      ...explorerBridge.commands,
      resolveWorkflow: (id, choice) => safely(() => workflows.commands.resolveWorkflow(id, choice)),
      runAction: id => safely(() => shell.ideActions.run(id)),
      selectNavigation: id =>
        safely(() => {
          const { primaryItems, footerItems, mobileItems } = page.sidebar
          const item = [...primaryItems, ...footerItems, ...mobileItems].find(
            item => item.id === id
          )
          if (item && !item.disabled) item.onSelect()
        }),
      openMenu: id => shell.onAppMenuOpen(id),
      openFolder: () => safely(() => shell.withDirtyGuard(() => library.workspace.openFolder())),
      showLibrary: () => shell.showLibrary(),
      openSettings: () => {
        shell.settingsOpen = true
      },
      openCommandPalette: (mode = 'commands') => {
        command.mode = mode
        command.open = true
      },
      toggleColorMode: () => {
        colorMode.preference = editor.colorMode === 'dark' ? 'light' : 'dark'
      },
      runBuild: () =>
        safely(() => {
          if (!shell.hasProject || ['saving', 'building'].includes(output.build.state[0]().phase))
            return
          output.open()
          return output.build.runBuild()
        }),
      stopTesting: () => safely(() => output.build.stopTesting()),
      cancelBuild: () => output.build.cancel(),
      summonAgent: () => shell.agent.requestSummon(),
      openRecentProject: id => safely(() => library.openRecent(id)),
      toggleSidebarRegion: region => sidebar.toggleRegion(region),
      moveSidebarPane: (pane, region) => {
        if (isSidebarPaneId(pane)) shell.panels.movePane(pane, region)
      },
      setBuildProfile: profile => safely(() => shell.selectProfile(profile)),
      toggleOutput: () => output.toggle(),
      selectOutputTab: id => output.selectTab(id),
      setOutputMaximized: maximized => {
        output.maximized = maximized
      },
      setOutputSize: size => {
        if (!Number.isFinite(size)) return
        output.panel.setSize(Math.min(480, Math.max(120, size)))
        output.panel.expand()
      },
      setSidebarCollapsed: collapsed => {
        const pane = activeSidebarPane()
        if (pane) sidebar.updateCollapsed(pane, collapsed)
      },
      showProblems: () => status.showProblems(),
      restartLanguage: () => safely(() => status.restartLanguage()),
      showLanguageLog: () => status.showLanguageLog(),
      copyLanguageReport: () => safely(() => status.copyLanguageReport()),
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
    sidebarBridge.services,
    {
      notifications: context.notifications,
      agent: context.agent,
      windows: context.windows,
      panels: panels.commands,
      editor: editorBridge.services,
      output: outputBridge.commands
    }
  )
}
