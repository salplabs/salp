import type { ExplorerSnapshot } from '../solid/explorer/contracts'

export function explorerSnapshot(
  projectName: string,
  rows: ExplorerSnapshot['rows']
): ExplorerSnapshot {
  return {
    revision: 1,
    projectKey: 'project',
    projectName,
    hasProject: true,
    rows,
    loading: false,
    pending: false,
    error: null,
    filter: { query: '', active: false, loading: false, count: 0, capped: false },
    inlineEdit: null,
    deleteDialog: {
      open: false,
      targets: [],
      pending: false,
      connected: [],
      selectedConnectedPaths: new Set(),
      loading: false,
      error: null
    },
    icons: {},
    decorations: {
      activePath: null,
      dirtyPaths: new Set(),
      cutPaths: new Set(),
      problems: new Map(),
      git: { files: new Map(), directories: new Map(), untrackedRoots: [] },
      agentChangedPaths: new Set(),
      unusedFiles: new Map()
    },
    revealRequest: null,
    openEditors: { rows: [], dirtyCount: 0 },
    savedGroups: {
      available: true,
      rows: [],
      loading: false,
      error: null,
      pendingId: null,
      rename: null,
      syncMode: 'manual'
    }
  }
}
