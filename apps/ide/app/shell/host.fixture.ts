import { createSignal } from '@solidjs/signals'
import type { CommandBar } from './commandBar/commandBar'
import type { WorkbenchCommands, WorkbenchState } from './host'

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

export function initialWorkbenchState(): WorkbenchState {
  return {
    restore: { phase: 'idle', project: null },
    hasEditor: false,
    hasProject: false,
    project: null,
    recentProjects: [],
    shortcuts: { quickOpen: [], build: [], newFile: [] },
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
      mobilePane: null,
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
    libraryVisible: true,
    output: { open: false, activeTab: null, tabs: [], size: 208, maximized: false },
    status: {
      cursor: null,
      problems: { errors: 0, warnings: 0, infos: 0 },
      languageStatus: 'idle',
      languageBusy: false,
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
      profile: 'dev',
      tested: null,
      watching: false,
      exports: false,
      exported: null,
      progress: null,
      finishedAt: null
    },
    connectMinecraft: null,
    canLeaveWorld: false,
    pendingChord: null,
    notices: null
  }
}

export function createWorkbenchHost() {
  const [source, show] = createSignal(initialWorkbenchState(), { ownedWrite: true })
  const state = new Proxy(source(), {
    get: (_, key: keyof WorkbenchState) => source()[key]
  })
  return { state, show, commands: {} as WorkbenchCommands }
}
