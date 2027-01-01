import { createEffect, createMemo, runWithOwner, untrack } from '@solidjs/signals'
import { openExternalUri } from '@salplabs/ide-runtime/browser/shell'
import { useIdePanelHost } from '~/composables/useIdePanelHost'
import type { useIdePreviewServices } from '~/composables/useIdePreviewServices'
import type { useIdeSidebarHost } from '~/composables/useIdeSidebarHost'
import type { useIdeProjectCommands } from '~/composables/useIdeProjectCommands'
import type { useIdeFileOpeners } from '~/composables/useIdeFileOpeners'
import { scriptDebugging } from '#host/debugger'
import { debuggerPath } from '~/workbench/debugger/scriptModules'
import { captureProjectOperation, StaleProjectOperation } from '~/utils/projectOperation'
import { whenSettled } from '~/runtime/settled'
import type { BottomPanelDescriptor } from '~/utils/bottomPanels'
import type { NotificationSink } from '~/utils/notifications'
import type { Project } from './project'
import type { createPanelLayout } from './layout'
import type { createBuild, createBuildTargets } from './build'
import type { createFileCommands } from './files'

type PanelLayout = ReturnType<typeof createPanelLayout>
type OpenProblem = ReturnType<typeof createFileCommands>['openProblem']

export function createDebugger(options: {
  project: Project
  previewServices: ReturnType<typeof useIdePreviewServices>
  bottomPanel: PanelLayout['bottomPanel']
  openProblem: OpenProblem
  ensureDevelopmentProfile(): Promise<unknown>
  build(): ReturnType<typeof createBuild>['build']
}) {
  const {
    project: { workspace, documents },
    previewServices,
    bottomPanel,
    openProblem,
    ensureDevelopmentProfile
  } = options
  const scriptDebugger = scriptDebugging?.provide(
    createMemo(() => workspace.runtimeKind() === 'tauri'),
    workspace.project,
    async (path, line, column) => {
      const operation = captureProjectOperation(workspace.currentProject, documents)
      if (!operation) throw new StaleProjectOperation()
      const files = await operation.run(() =>
        previewServices.listProjectFilesCached(operation.project)
      )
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
        const operation = captureProjectOperation(workspace.currentProject, documents)
        if (!operation) return
        const absolute = /^(?:\/|[a-zA-Z]:[\\/])/.test(path)
          ? path
          : `${operation.project.locationKey}/${path}`
        const native = await operation.run(() => import('@salplabs/ide-runtime/desktop'))
        await operation.run(() => native.revealNativePath(absolute))
      },
      build: async () => {
        const owner = captureProjectOperation(workspace.currentProject, documents)
        if (!owner) throw new StaleProjectOperation()
        await ensureDevelopmentProfile()
        // Changing the profile replaces the build session, so only check that the project is still
        // the same.
        owner.assertAuthoredCurrent()
        const operation = captureProjectOperation(workspace.currentProject, documents)!
        const build = options.build()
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
  function watchBuild(build: ReturnType<typeof createBuild>['build']) {
    createEffect(
      () => build.state().phase,
      (phase, previous) => {
        if (phase === 'success' && previous !== 'success')
          untrack(() => scriptDebugger?.onBuildSucceeded())
      },
      { defer: true }
    )
  }
  return { scriptDebugger, showDebugger, watchBuild }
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
    workspace: Project['workspace']
    targets: ReturnType<typeof createBuildTargets>
    build: PanelOptions['build']
    projectCommands: ReturnType<typeof useIdeProjectCommands>
    fileOpeners: ReturnType<typeof useIdeFileOpeners>
    openProblem: OpenProblem
    sidebarHostApi: ReturnType<typeof useIdeSidebarHost>
    panelLayout: PanelLayout
    scriptDebugger: ReturnType<typeof createDebugger>['scriptDebugger']
  }
) {
  const {
    workspace,
    targets,
    projectCommands,
    fileOpeners,
    sidebarHostApi,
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
  const { bdsServer, buildMethod, selectProfile, userBuild } = targets
  const { openExplorerFile, openDiagnostic } = fileOpeners
  const sidebarHost = sidebarHostApi.host
  function manageServerWorlds() {
    sidebarHost.showPane('worlds')
    void whenSettled(() => sidebarHostApi.requestFocus('worlds', 'server'))
  }
  async function openMinecraftEula() {
    await openExternalUri('https://www.minecraft.net/eula')
  }
  /** Opens the macOS setting that allows the dedicated server relay to use the local network. */
  async function openLocalNetworkSettings() {
    await openExternalUri(
      'x-apple.systempreferences:com.apple.preference.security?Privacy_LocalNetwork'
    )
  }
  function selectBottomTab(id: string) {
    bottomPanel.selectTab(id)
    if (id === 'terminal') {
      void terminal.ensureSession()
    }
  }
  /** The tabs of the bottom panel with their counts and status. */
  const panelTabs = createMemo<BottomPanelDescriptor[]>(() => {
    const { errors, warnings, infos } = projectDiagnostics.counts()
    const phase = build.state().phase
    const sessions = terminal.sessions().length
    const lsp = languageService.status()
    return bottomPanel.available().map((tab): BottomPanelDescriptor => {
      switch (tab.id) {
        case 'compiler':
          return {
            ...tab,
            status:
              phase === 'building' || phase === 'saving'
                ? 'busy'
                : phase === 'error'
                  ? 'error'
                  : phase === 'success'
                    ? 'success'
                    : null
          }
        case 'problems':
          return {
            ...tab,
            badge: errors + warnings + infos,
            badgeColor: errors ? 'error' : warnings ? 'warning' : 'neutral'
          }
        case 'terminal':
          return { ...tab, badge: sessions > 1 ? sessions : undefined }
        case 'language':
          return {
            ...tab,
            status:
              lsp === 'error'
                ? 'error'
                : lsp === 'connecting' || lsp === 'recovering'
                  ? 'busy'
                  : null
          }
        case 'server': {
          const server = bdsServer.status()?.state
          return {
            ...tab,
            status:
              server === 'running'
                ? 'success'
                : server === 'failed'
                  ? 'error'
                  : server === 'installing' || server === 'starting' || server === 'stopping'
                    ? 'busy'
                    : null
          }
        }
        case 'debugger': {
          const debug = scriptDebugger?.status() ?? 'idle'
          return {
            ...tab,
            status:
              debug === 'paused'
                ? 'warning'
                : debug === 'running'
                  ? 'success'
                  : debug === 'idle'
                    ? null
                    : 'busy'
          }
        }
        default:
          return tab
      }
    })
  })
  const panelHost = useIdePanelHost({
    projectOpen: workspace.hasProject,
    terminalAvailable: createMemo(
      () => workspace.runtimeKind() === 'tauri' && workspace.project()?.origin === 'native'
    ),
    dirtyCount,
    buildProfile: workspace.buildProfile,
    buildProfiles: projectCommands.buildProfiles,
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
    resolveFileIcon: projectCommands.resolveProjectFileIcon,
    openFile: (path, line, column) =>
      line == null
        ? openExplorerFile(path, { preview: false })
        : openProblem(path, line, column ?? 1),
    revealInExplorer: path => sidebarHost.revealInExplorer(path),
    applyLintFix: options.applyLintFix,
    openDiagnostic,
    restartLanguageServer,
    copyLanguageServerReport,
    runBuild: () => {
      openConsole()
      void buildMethod.build()
    }
  })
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

export function reportBuilds(
  build: ReturnType<typeof createBuild>['build'],
  toast: NotificationSink
) {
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
