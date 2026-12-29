import type { ExplorerEntry, ExplorerIcon, ExplorerSnapshot } from '../solid/explorer/contracts'

/** Icons for a test's files by path; the rest get the plain ones. */
export const explorerIcons =
  (icons: Readonly<Record<string, ExplorerIcon>> = {}) =>
  (path: string, kind: ExplorerEntry['kind']): ExplorerIcon =>
    icons[path] ?? { icon: kind === 'directory' ? 'folder' : 'file' }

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
    resolveIcon: explorerIcons(),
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
