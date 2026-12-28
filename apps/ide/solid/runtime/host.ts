import type { UiExtensionHost } from '@salpland/ide-extension-api'
import type { SidebarServices } from '../sidebar/contracts'
import type {
  WorkbenchCommands,
  WorkbenchHostController,
  WorkbenchSessionServices,
  WorkbenchShellSnapshot
} from './hostContracts'

export type * from './hostContracts'

export function initialWorkbenchSnapshot(): WorkbenchShellSnapshot {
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
    commandBar: {
      open: false,
      mode: 'commands',
      query: '',
      scope: 'commands',
      loading: false,
      hasProject: false,
      items: [],
      fileIcons: {}
    },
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
  let snapshot = initialWorkbenchSnapshot()
  let activeCommands: WorkbenchCommands | null = null
  let activeSidebarServices: SidebarServices | null = null
  let activeServices: WorkbenchSessionServices = {}
  let uiExtensions: UiExtensionHost | null = null
  const listeners = new Set<(changed?: Partial<WorkbenchShellSnapshot>) => void>()
  const notify = (changed?: Partial<WorkbenchShellSnapshot>) => {
    for (const listener of [...listeners]) listener(changed)
  }
  const publish = (next: WorkbenchShellSnapshot) => {
    if (snapshot === next) return
    snapshot = next
    notify()
  }
  const update = (changed: Partial<WorkbenchShellSnapshot>) => {
    snapshot = { ...snapshot, ...changed }
    notify(changed)
  }
  const call = <K extends keyof WorkbenchCommands>(
    key: K,
    ...args: Parameters<WorkbenchCommands[K]>
  ) => {
    const operation = activeCommands?.[key] as
      | ((...values: Parameters<WorkbenchCommands[K]>) => ReturnType<WorkbenchCommands[K]>)
      | undefined
    if (operation) return operation(...args)
    return (
      ['prepareExplorerMenu', 'prepareOpenEditorsMenu', 'prepareSavedExplorerGroupMenu'].includes(
        key
      )
        ? []
        : key === 'beginExplorerDrag'
          ? null
          : undefined
    ) as ReturnType<WorkbenchCommands[K]>
  }
  return {
    getSnapshot: () => snapshot,
    getUiExtensions: () => uiExtensions,
    configureUiExtensions: runtime => {
      uiExtensions = runtime
    },
    getSidebarServices: () => activeSidebarServices,
    getPanelCommands: () => activeServices.panels ?? null,
    getOutputCommands: () => activeServices.output ?? null,
    getEditorServices: () => activeServices.editor ?? null,
    getWindowServices: () => activeServices.windows ?? null,
    getAgentServices: () => activeServices.agent ?? null,
    getNotificationServices: () => activeServices.notifications ?? null,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    commands: {
      runNoticeAction: action => call('runNoticeAction', action),
      resolveWorkflow: (id, choice) => call('resolveWorkflow', id, choice),
      setExplorerFilter: (...args) => call('setExplorerFilter', ...args),
      openExplorerEntry: (...args) => call('openExplorerEntry', ...args),
      renameExplorerEntry: (...args) => call('renameExplorerEntry', ...args),
      expandExplorerEntry: (...args) => call('expandExplorerEntry', ...args),
      revealExplorerEntry: (...args) => call('revealExplorerEntry', ...args),
      collapseExplorerEntry: (...args) => call('collapseExplorerEntry', ...args),
      createExplorerEntry: (...args) => call('createExplorerEntry', ...args),
      setExplorerCreateTarget: (...args) => call('setExplorerCreateTarget', ...args),
      setExplorerClipboardRows: (...args) => call('setExplorerClipboardRows', ...args),
      refreshExplorer: (...args) => call('refreshExplorer', ...args),
      collapseExplorer: (...args) => call('collapseExplorer', ...args),
      setExplorerInput: (...args) => call('setExplorerInput', ...args),
      commitExplorerInput: (...args) => call('commitExplorerInput', ...args),
      cancelExplorerInput: (...args) => call('cancelExplorerInput', ...args),
      setExplorerDeleteOpen: (...args) => call('setExplorerDeleteOpen', ...args),
      setExplorerDeleteConnected: (...args) => call('setExplorerDeleteConnected', ...args),
      chooseExplorerFeatureGroup: (...args) => call('chooseExplorerFeatureGroup', ...args),
      closeExplorerFeatureGroup: (...args) => call('closeExplorerFeatureGroup', ...args),
      confirmExplorerDelete: (...args) => call('confirmExplorerDelete', ...args),
      closeVanillaImport: (...args) => call('closeVanillaImport', ...args),
      requestVanillaPacks: (...args) => call('requestVanillaPacks', ...args),
      retryVanillaImport: (...args) => call('retryVanillaImport', ...args),
      selectVanillaImport: (...args) => call('selectVanillaImport', ...args),
      backVanillaImport: (...args) => call('backVanillaImport', ...args),
      setVanillaImportOverwrite: (...args) => call('setVanillaImportOverwrite', ...args),
      confirmVanillaImport: (...args) => call('confirmVanillaImport', ...args),
      closeFeatureDuplicate: (...args) => call('closeFeatureDuplicate', ...args),
      confirmFeatureDuplicate: (...args) => call('confirmFeatureDuplicate', ...args),
      setExplorerTrashOpen: (...args) => call('setExplorerTrashOpen', ...args),
      refreshExplorerTrash: (...args) => call('refreshExplorerTrash', ...args),
      restoreExplorerTrash: (...args) => call('restoreExplorerTrash', ...args),
      purgeExplorerTrash: (...args) => call('purgeExplorerTrash', ...args),
      emptyExplorerTrash: (...args) => call('emptyExplorerTrash', ...args),
      explorerKeydown: (...args) => call('explorerKeydown', ...args),
      prepareExplorerMenu: (...args) => call('prepareExplorerMenu', ...args),
      runExplorerMenuItem: (...args) => call('runExplorerMenuItem', ...args),
      requestExplorerFileIcon: (...args) => call('requestExplorerFileIcon', ...args),
      beginExplorerDrag: (...args) => call('beginExplorerDrag', ...args),
      endExplorerDrag: (...args) => call('endExplorerDrag', ...args),
      moveExplorerEntries: (...args) => call('moveExplorerEntries', ...args),
      importExplorerFiles: (...args) => call('importExplorerFiles', ...args),
      openExplorerEditor: (...args) => call('openExplorerEditor', ...args),
      closeExplorerEditors: (...args) => call('closeExplorerEditors', ...args),
      prepareOpenEditorsMenu: (...args) => call('prepareOpenEditorsMenu', ...args),
      openSavedExplorerGroup: (...args) => call('openSavedExplorerGroup', ...args),
      prepareSavedExplorerGroupMenu: (...args) => call('prepareSavedExplorerGroupMenu', ...args),
      setSavedExplorerRenameOpen: (...args) => call('setSavedExplorerRenameOpen', ...args),
      renameSavedExplorerGroup: (...args) => call('renameSavedExplorerGroup', ...args),
      refreshSavedExplorerGroups: (...args) => call('refreshSavedExplorerGroups', ...args),
      runAction: id => call('runAction', id),
      selectNavigation: id => call('selectNavigation', id),
      runMenuItem: id => call('runMenuItem', id),
      openMenu: id => call('openMenu', id),
      openFolder: () => call('openFolder'),
      showLibrary: () => call('showLibrary'),
      openSettings: () => call('openSettings'),
      setCommandQuery: query => call('setCommandQuery', query),
      setCommandOpen: open => call('setCommandOpen', open),
      setCommandFileSource: source => call('setCommandFileSource', source),
      setCommandFeatureType: (kind, selected) => call('setCommandFeatureType', kind, selected),
      selectCommandItem: id => call('selectCommandItem', id),
      commandBarAfterClose: () => call('commandBarAfterClose'),
      requestCommandFileIcon: path => call('requestCommandFileIcon', path),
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
    publish,
    update,
    attach(commands, sidebarServices, services) {
      activeCommands = commands
      activeSidebarServices = sidebarServices ?? null
      activeServices = services ?? {}
      return () => {
        if (activeCommands !== commands) return
        activeCommands = null
        activeSidebarServices = null
        activeServices = {}
        publish({ ...snapshot, ready: false })
      }
    }
  }
}
