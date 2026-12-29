import { createSignal } from '@solidjs/signals'
import type { UiExtensionHost } from '@salpland/ide-extension-api'
import type { CommandBar } from './commandBar'
import type {
  WorkbenchCommands,
  WorkbenchHostController,
  WorkbenchSessionServices,
  WorkbenchState
} from './hostContracts'

export type * from './hostContracts'

/** The title bar shows its search field before a session can search. */
const NO_ITEMS = { length: 0, at: () => undefined, entry: () => undefined }
const IDLE_COMMAND_BAR: CommandBar = {
  open: () => false,
  mode: () => 'commands',
  query: () => '',
  scope: () => 'commands',
  loading: () => false,
  error: () => null,
  hasProject: () => false,
  items: () => NO_ITEMS,
  fileSource: () => 'project',
  featureTypes: () => [],
  fileIcon: () => ({ icon: 'i-lucide-file' }),
  show() {},
  close() {},
  setQuery() {},
  setFileSource() {},
  setFeatureType() {},
  select() {},
  afterClose() {}
}

/** What the shell shows before there is a session. */
export function initialWorkbenchState(): WorkbenchState {
  return {
    ready: false,
    restore: { phase: 'idle', project: null },
    hasEditor: false,
    hasProject: false,
    project: null,
    recentProjects: [],
    agent: { running: false },
    shortcuts: { quickOpen: [], build: [] },
    dirtyCount: 0,
    runtimeKind: 'browser',
    platform: 'other',
    colorMode: 'dark',
    windowStyle: {},
    navigation: {
      railSide: 'left',
      activePanel: 'library',
      primary: [],
      footer: [],
      mobile: [],
      regions: { left: null, right: null },
      activePane: null,
      mobilePane: null,
      collapsed: false,
      mobileViewport: false
    },
    sidebar: null,
    workflows: [],
    explorer: null,
    panels: null,
    outputContent: null,
    editor: null,
    commandBar: IDLE_COMMAND_BAR,
    menus: [],
    library: { visible: true, loading: true, error: null },
    output: { open: false, activeTab: null, tabs: [], size: 208, maximized: false },
    status: {
      path: null,
      language: null,
      cursor: null,
      problems: { errors: 0, warnings: 0, infos: 0 },
      languageStatus: 'idle',
      languageError: null,
      indexing: null,
      branch: null,
      gitChanges: 0,
      hints: []
    },
    build: {
      elapsedMs: 0,
      busy: false,
      phase: 'idle',
      mode: 'debug',
      profile: 'dev',
      tested: null,
      watching: false,
      exports: false,
      exported: null,
      progress: null,
      error: null,
      finishedAt: null
    },
    connectMinecraft: null,
    canLeaveWorld: false,
    pendingChord: null,
    notices: null
  }
}

export function createWorkbenchHost(): WorkbenchHostController {
  const initial = initialWorkbenchState()
  const [source, setSource] = createSignal(initial, { ownedWrite: true })
  const [detached, setDetached] = createSignal(false, { ownedWrite: true })
  const state = Object.defineProperties(
    {},
    Object.fromEntries(
      (Object.keys(initial) as (keyof WorkbenchState)[]).map(key => [
        key,
        {
          enumerable: true,
          get: key === 'ready' ? () => !detached() && source().ready : () => source()[key]
        }
      ])
    )
  ) as WorkbenchState
  let activeCommands: WorkbenchCommands | null = null
  let activeServices: WorkbenchSessionServices = {}
  let uiExtensions: UiExtensionHost | null = null
  const call = <K extends keyof WorkbenchCommands>(
    key: K,
    ...args: Parameters<WorkbenchCommands[K]>
  ) => {
    const operation = activeCommands?.[key] as
      | ((...values: Parameters<WorkbenchCommands[K]>) => ReturnType<WorkbenchCommands[K]>)
      | undefined
    return operation?.(...args) as ReturnType<WorkbenchCommands[K]>
  }
  return {
    state,
    getUiExtensions: () => uiExtensions,
    configureUiExtensions: runtime => {
      uiExtensions = runtime
    },
    getEditorServices: () => activeServices.editor ?? null,
    getWindows: () => activeServices.windows ?? null,
    getAgentServices: () => activeServices.agent ?? null,
    getNotifications: () => activeServices.notifications ?? null,
    commands: {
      resolveWorkflow: (id, choice) => call('resolveWorkflow', id, choice),
      runAction: id => call('runAction', id),
      selectNavigation: id => call('selectNavigation', id),
      openMenu: id => call('openMenu', id),
      openFolder: () => call('openFolder'),
      showLibrary: () => call('showLibrary'),
      openSettings: () => call('openSettings'),
      openCommandPalette: mode => call('openCommandPalette', mode),
      toggleColorMode: () => call('toggleColorMode'),
      runBuild: () => call('runBuild'),
      stopTesting: () => call('stopTesting'),
      cancelBuild: () => call('cancelBuild'),
      summonAgent: () => call('summonAgent'),
      openRecentProject: id => call('openRecentProject', id),
      toggleSidebarRegion: region => call('toggleSidebarRegion', region),
      moveSidebarPane: (pane, region) => call('moveSidebarPane', pane, region),
      setBuildProfile: profile => call('setBuildProfile', profile),
      toggleOutput: () => call('toggleOutput'),
      selectOutputTab: id => call('selectOutputTab', id),
      setOutputMaximized: maximized => call('setOutputMaximized', maximized),
      setOutputSize: size => call('setOutputSize', size),
      setSidebarCollapsed: collapsed => call('setSidebarCollapsed', collapsed),
      showProblems: () => call('showProblems'),
      restartLanguage: () => call('restartLanguage'),
      showLanguageLog: () => call('showLanguageLog'),
      copyLanguageReport: () => call('copyLanguageReport'),
      windowControl: action => call('windowControl', action)
    },
    show: next => void setSource(() => next),
    attach(commands, services) {
      activeCommands = commands
      activeServices = services ?? {}
      setDetached(false)
      return () => {
        if (activeCommands !== commands) return
        activeCommands = null
        activeServices = {}
        setDetached(true)
      }
    }
  }
}
