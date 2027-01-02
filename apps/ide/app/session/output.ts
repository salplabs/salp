import type { FileWorkspace } from './fileWorkspace'
import { createDiagnostics } from '~/language/projectDiagnostics'
import type { useLanguageService } from '~/language/useLanguageService'
import type { useToast } from '~/shell/notifications/useToast'
import type { useAppPrefs } from '~/settings/useAppPrefs'
import { useTerminalSessions } from '~/workbench/terminal/useTerminalSessions'
import { outputTabs } from './workbench/outputTabs'
import { createEffect, createMemo, runWithOwner, untrack } from '@solidjs/signals'
import { openExternalUri } from '@salplabs/ide-runtime/browser/shell'
import { usePanelHost } from '~/workbench/output/panelHost'
import { scriptDebugging } from '#host/debugger'
import { debuggerPath } from '~/workbench/debugger/scriptModules'
import { StaleProjectOperation } from '~/project/projectOperation'
import type { BottomPanelDescriptor } from '~/workbench/output/bottomPanels'
import type { NotificationSink } from '~/shell/notifications/notifications'
import type { ProjectScope, ProjectServices } from './project'
import type { Layout } from './layout'
import { createBuildTargets, type Build, type Builds } from '~/builds/projectBuild'

function createDebugger(
  { workspace, lifetime }: Pick<ProjectServices, 'workspace' | 'lifetime'>,
  { projectFiles, files: { openProblem } }: Pick<FileWorkspace, 'projectFiles' | 'files'>,
  { build, profile: { ensureDevelopmentProfile } }: Pick<Builds, 'build' | 'profile'>,
  bottomPanel: Layout['panelLayout']['bottomPanel']
) {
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

export type ProjectTools = ReturnType<typeof createProjectTools>

/** Builds, the debugger and diagnostics share a build session and its output panel. */
export function createProjectTools(
  project: ProjectScope & Pick<ProjectServices, 'native' | 'config'>,
  layout: Pick<Layout, 'requests' | 'panelLayout' | 'dialogs'>,
  access: Pick<
    FileWorkspace,
    'files' | 'fileOpeners' | 'projectFiles' | 'projectDocuments' | 'mutations'
  >,
  builds: Builds,
  options: {
    languageService: ReturnType<typeof useLanguageService>
    restartLanguageServer(): Promise<void>
    startupSettled(): boolean
    appPrefs: ReturnType<typeof useAppPrefs>
    toast: ReturnType<typeof useToast>
  }
) {
  const { workspace, native, config, documents } = project
  const {
    panelLayout,
    requests: sidebarRequests,
    dialogs: { openServerSettings }
  } = layout
  const { files, fileOpeners, projectDocuments } = access
  const { openProblem } = files
  const {
    build,
    server: { bdsServer },
    profile: { selectProfile }
  } = builds
  const { languageService, startupSettled, appPrefs, toast } = options
  const { bottomPanel, openConsole, toggleConsole, panelMaximized, setPanelMaximized } = panelLayout
  const debugging = createDebugger(project, access, builds, bottomPanel)
  const { scriptDebugger } = debugging
  const diagnostics = createDiagnostics(project, {
    build,
    languageService,
    files,
    create: path =>
      access.mutations.applyExplorerMutation({ kind: 'create', path, content: '', mode: 'ensure' }),
    listShown: access.projectFiles.listShown,
    restartLanguageServer: options.restartLanguageServer,
    contentLogEnabled: () =>
      startupSettled() || (bottomPanel.open() && bottomPanel.activeTab() === 'problems'),
    showProblems: panelLayout.showProblems,
    showLanguageServerLog: panelLayout.showLanguageServerLog,
    toast
  })
  const { projectDiagnostics, contentLog, lint, restartLanguageServer, copyLanguageServerReport } =
    diagnostics
  const targets = createBuildTargets(project, builds, panelLayout, {
    appPrefs,
    scriptDebugger,
    toast,
    markBuild: contentLog.markBuild,
    saveAll: projectDocuments.closing.saveAll
  })
  reportBuilds(build, toast)
  const terminal = useTerminalSessions(workspace)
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
  const panelHost = usePanelHost({
    projectOpen: workspace.hasProject,
    terminalAvailable: native,
    dirtyCount: documents.dirtyCount,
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
    applyLintFix: lint.applyLintFix,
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
  const output = {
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
  return { debugging, diagnostics, targets, output }
}

function reportBuilds(build: Build['build'], toast: NotificationSink) {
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
