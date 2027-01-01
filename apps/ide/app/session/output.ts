import { outputTabs } from './workbench/outputTabs'
import { createEffect, createMemo, runWithOwner, untrack } from '@solidjs/signals'
import { openExternalUri } from '@salplabs/ide-runtime/browser/shell'
import { useIdePanelHost } from '~/workbench/output/panelHost'
import type { ProjectFiles } from '~/files/useProjectFiles'
import type { SidebarRequests } from '~/shell/sidebar/useSidebarRequests'
import type { ProjectConfig } from '~/project/useProjectConfig'
import type { useIdeFileOpeners } from '~/files/useIdeFileOpeners'
import { scriptDebugging } from '#host/debugger'
import { debuggerPath } from '~/workbench/debugger/scriptModules'
import { StaleProjectOperation } from '~/project/projectOperation'
import type { BottomPanelDescriptor } from '~/workbench/output/bottomPanels'
import type { NotificationSink } from '~/shell/notifications/notifications'
import type { ProjectServices } from './project'
import type { createPanelLayout } from './layout'
import type { Build, Builds, BuildTargets } from './build'
import type { createFileCommands } from './files'

type PanelLayout = ReturnType<typeof createPanelLayout>
type OpenProblem = ReturnType<typeof createFileCommands>['openProblem']

export function createDebugger(options: {
  project: ProjectServices
  projectFiles: ProjectFiles
  bottomPanel: PanelLayout['bottomPanel']
  files: ReturnType<typeof createFileCommands>
  builds: Builds
}) {
  const {
    project: { workspace, lifetime },
    projectFiles,
    bottomPanel,
    files: { openProblem },
    builds: {
      build,
      profile: { ensureDevelopmentProfile }
    }
  } = options
  const scriptDebugger = scriptDebugging?.provide(
    createMemo(() => workspace.runtimeKind() === 'tauri'),
    workspace.project,
    async (path, line, column) => {
      const operation = lifetime.capture()
      if (!operation) throw new StaleProjectOperation()
      const files = await operation.run(() => projectFiles.list(operation.project))
      const matches = files.includes(path)
        ? [path]
        : files.filter(file => debuggerPath(file) === debuggerPath(path))
      if (matches.length !== 1)
        throw new Error(
          matches.length
            ? `${path} matches ${matches.length} project files; cannot tell which one Minecraft is running.`
            : `${path} is not part of this project.`
        )
      await operation.run(() => openProblem(matches[0]!, line, column))
      return matches[0]!
    },
    {
      project: () =>
        workspace.project()?.origin === 'native'
          ? {
              rootPath: workspace.project()!.locationKey,
              mode: workspace.buildMode(),
              // Minecraft runs the scripts from the output of this profile.
              profile: workspace.buildProfile()
            }
          : null,
      revealOutput: async path => {
        const operation = lifetime.capture()
        if (!operation) return
        const absolute = /^(?:\/|[a-zA-Z]:[\\/])/.test(path)
          ? path
          : `${operation.project.locationKey}/${path}`
        const native = await operation.run(() => import('@salplabs/ide-runtime/desktop'))
        await operation.run(() => native.revealNativePath(absolute))
      },
      build: async () => {
        const operation = lifetime.capture()
        if (!operation) throw new StaleProjectOperation()
        await ensureDevelopmentProfile()
        await operation.run(() => build.runBuild())
        if (build.state().phase !== 'success')
          throw new Error('Development build failed. Check the Build panel before debugging.')
      }
    }
  )
  /** Makes the panel high enough to show the stack, variables and console side by side. */
  function showDebugger() {
    bottomPanel.selectTab('debugger')
    if (bottomPanel.size() < 300) bottomPanel.setSize(300)
  }
  createEffect(
    () => scriptDebugger?.status(),
    (status, previous) => {
      if (status === 'paused' && previous !== 'paused') untrack(showDebugger)
    },
    { defer: true }
  )
  createEffect(
    () => build.state().phase,
    (phase, previous) => {
      if (phase === 'success' && previous !== 'success')
        untrack(() => scriptDebugger?.onBuildSucceeded())
    },
    { defer: true }
  )
  return { scriptDebugger, showDebugger }
}

type PanelOptions = Parameters<typeof useIdePanelHost>[0]

export function createOutputPanel(
  options: Pick<
    PanelOptions,
    | 'dirtyCount'
    | 'terminal'
    | 'languageService'
    | 'projectDiagnostics'
    | 'contentLog'
    | 'openServerSettings'
    | 'applyLintFix'
    | 'restartLanguageServer'
    | 'copyLanguageServerReport'
  > & {
    workspace: ProjectServices['workspace']
    builds: Builds
    targets: BuildTargets
    build: PanelOptions['build']
    config: ProjectConfig
    fileOpeners: ReturnType<typeof useIdeFileOpeners>
    openProblem: OpenProblem
    sidebarRequests: SidebarRequests
    panelLayout: PanelLayout
    scriptDebugger: ReturnType<typeof createDebugger>['scriptDebugger']
  }
) {
  const {
    workspace,
    targets,
    config,
    fileOpeners,
    sidebarRequests,
    panelLayout,
    dirtyCount,
    build,
    terminal,
    languageService,
    projectDiagnostics,
    contentLog,
    openServerSettings,
    openProblem,
    scriptDebugger,
    restartLanguageServer,
    copyLanguageServerReport
  } = options
  const { bottomPanel, openConsole, toggleConsole, panelMaximized, setPanelMaximized } = panelLayout
  const { bdsServer } = options.builds.server
  const { selectProfile } = options.builds.profile
  const { buildMethod, userBuild } = targets
  const { openExplorerFile, openDiagnostic } = fileOpeners
  const manageServerWorlds = () => sidebarRequests.showPane('worlds', 'server')
  async function openMinecraftEula() {
    await openExternalUri('https://www.minecraft.net/eula')
  }
  /** Opens the macOS setting that allows the dedicated server relay to use the local network. */
  async function openLocalNetworkSettings() {
    await openExternalUri(
      'x-apple.systempreferences:com.apple.preference.security?Privacy_LocalNetwork'
    )
  }
  const panelHost = useIdePanelHost({
    projectOpen: workspace.hasProject,
    terminalAvailable: createMemo(
      () => workspace.runtimeKind() === 'tauri' && workspace.project()?.origin === 'native'
    ),
    dirtyCount,
    buildProfile: workspace.buildProfile,
    buildProfiles: config.buildProfiles,
    buildDownloads: buildMethod.exports,
    setBuildProfile: name => selectProfile(name),
    build,
    terminal,
    languageService,
    projectDiagnostics,
    contentLog,
    server: bdsServer,
    openEula: openMinecraftEula,
    openLocalNetworkSettings,
    openServerSettings,
    manageServerWorlds,
    resolveFileIcon: config.resolveProjectFileIcon,
    openFile: (path, line, column) =>
      line == null
        ? openExplorerFile(path, { preview: false })
        : openProblem(path, line, column ?? 1),
    revealInExplorer: sidebarRequests.revealInExplorer,
    applyLintFix: options.applyLintFix,
    openDiagnostic,
    restartLanguageServer,
    copyLanguageServerReport,
    runBuild: () => {
      openConsole()
      void buildMethod.build()
    }
  })
  const sources = {
    host: panelHost,
    counts: projectDiagnostics.counts,
    debugger: scriptDebugger ?? null
  }
  const panelTabs = createMemo<BottomPanelDescriptor[]>(() =>
    bottomPanel.available().map(({ id, label, icon, available, activity }) => ({
      id,
      label,
      icon,
      available,
      ...activity?.(sources)
    }))
  )
  function selectBottomTab(id: string) {
    bottomPanel.selectTab(id)
    outputTabs.find(tab => tab.id === id)?.select?.(terminal)
  }
  return {
    host: panelHost,
    debugger: scriptDebugger ?? null,
    tabs: panelTabs,
    maximized: panelMaximized,
    setMaximized: (value: boolean) => runWithOwner(null, () => setPanelMaximized(value)),
    panel: bottomPanel,
    build: userBuild,
    selectTab: selectBottomTab,
    toggle: toggleConsole,
    open: openConsole
  }
}

export function reportBuilds(build: Build['build'], toast: NotificationSink) {
  createEffect(
    () => build.state().phase,
    phase => {
      untrack(() => {
        if (phase === 'success') {
          toast.add({
            title: 'Build succeeded',
            color: 'success',
            icon: 'i-lucide-check'
          })
        } else if (phase === 'error') {
          toast.add({
            title: 'Build failed',
            description: build.state().error ?? undefined,
            color: 'error',
            icon: 'i-lucide-alert-triangle'
          })
        }
      })
    },
    { defer: true }
  )
}
