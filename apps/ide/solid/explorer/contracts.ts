/** Plain, renderer-neutral Explorer state. Canonical owners expose values and semantic commands through this boundary. */
export type ExplorerIcon = { icon: string; color?: string | null }
export type ExplorerMenuItem = {
  id: string
  label: string
  description?: string
  icon?: string
  disabled?: boolean
  checked?: boolean
  color?: string
  type?: 'label' | 'checkbox' | 'link'
  kbds?: readonly string[]
  quick?: boolean
  children?: ExplorerMenuGroups
}
export type ExplorerMenuGroups = readonly (readonly ExplorerMenuItem[])[]
type ExplorerEntryKind = 'file' | 'directory'
export type ExplorerEntry = { path: string; name: string; kind: ExplorerEntryKind }
export type ExplorerProblem = { readonly severity: number; readonly count: number }
export type ExplorerGitDecoration = {
  readonly tone: 'modified' | 'added' | 'deleted' | 'conflict' | 'renamed'
  readonly letter: string
  readonly tooltip: string
}
type ExplorerGitIndex = {
  readonly files: ReadonlyMap<string, ExplorerGitDecoration>
  readonly directories: ReadonlyMap<string, ExplorerGitDecoration>
  readonly untrackedRoots: readonly string[]
}
/** Parallel status columns keyed by path so decoration updates keep structural rows stable. */
export type ExplorerDecorations = {
  readonly activePath: string | null
  readonly dirtyPaths: ReadonlySet<string>
  readonly cutPaths: ReadonlySet<string>
  readonly problems: Pick<ReadonlyMap<string, ExplorerProblem>, 'get'>
  readonly git: ExplorerGitIndex
  readonly agentChangedPaths: ReadonlySet<string>
  /** Why nothing in the project is known to use a file; absent when used. */
  readonly unusedFiles: Pick<ReadonlyMap<string, string>, 'get'>
}
export type ExplorerEntryRow = ExplorerEntry & {
  type: 'entry'
  key: string
  depth: number
  expanded: boolean
  loading: boolean
  highlights?: readonly (readonly [number, number])[]
}
type ExplorerInputRow = {
  type: 'input'
  key: string
  parent: string
  kind: ExplorerEntryKind
  depth: number
}
export type ExplorerRow = ExplorerEntryRow | ExplorerInputRow
type ExplorerOpenEditor = {
  type: 'editor'
  key: string
  groupId: string
  groupIndex: number
  tabId: string
  title: string
  path: string
  kind: string
  preview: boolean
  dirty: boolean
  active: boolean
  grouped: boolean
}
export type ExplorerOpenEditorRow =
  | ExplorerOpenEditor
  | {
      type: 'group'
      key: string
      label: string
      groupId: string
    }
type ExplorerSavedGroup = {
  id: string
  name: string
  memberPaths: readonly string[]
  pending: boolean
  syncing: boolean
}
export type ExplorerVanillaImportEntry = {
  source: string
  path: string | null
  status: 'new' | 'exists' | 'unavailable'
  reason?: string
}
type ExplorerVanillaImport = {
  open: boolean
  mode: 'file' | 'group'
  stage: 'pick' | 'review'
  catalog: {
    loading: boolean
    /** The release chosen in Vanilla Packs settings is not downloaded yet. */
    missing: boolean
    error: string | null
    version: { edition: string; version: string; revision: string } | null
    files: readonly { path: string; size?: number }[]
  }
  /** The shared vanilla packs state. */
  packs: { state: import('~/shared/vanillaPacks').VanillaPacksState; canDownload: boolean }
  selection: string | null
  review: { loading: boolean; error: string | null; entries: readonly ExplorerVanillaImportEntry[] }
  overwrite: boolean
  pending: boolean
  error: string | null
}
type ExplorerFeatureDuplicate = {
  path: string | null
  label: string | null
  baseIdentifier: string | null
  /** What the copy is called unless the person changes it. */
  suggested: { identifier: string; name: string } | null
  named: boolean
  loading: boolean
  pending: boolean
  error: string | null
}
export type ExplorerSnapshot = {
  /** Changes when the backing project activation changes, even for the same project key. */
  revision: number
  projectKey: string | null
  projectName: string
  hasProject: boolean
  rows: readonly ExplorerRow[]
  loading: boolean
  pending: boolean
  error: string | null
  filter: { query: string; active: boolean; loading: boolean; count: number; capped: boolean }
  inlineEdit: {
    kind: 'create' | 'rename'
    key: string
    parent: string
    entryKind: ExplorerEntryKind
    value: string
    message: { severity: 'error' | 'warning'; message: string } | null
    pending: boolean
  } | null
  featureGroupPicker?: {
    path: string | null
    loading: boolean
    choices: readonly { key: string; label: string; seedPath: string; count: number }[]
    error: string | null
  }
  vanillaImport?: ExplorerVanillaImport
  featureDuplicate?: ExplorerFeatureDuplicate
  deleteDialog: {
    open: boolean
    targets: readonly ExplorerEntry[]
    pending: boolean
    connected: readonly ExplorerEntry[]
    selectedConnectedPaths: ReadonlySet<string>
    loading: boolean
    error: string | null
  }
  trash?: {
    open: boolean
    entries: readonly {
      id: string
      path: string
      kind: 'file' | 'directory'
      deletedAt: string
      state: 'copying' | 'retained' | 'deleted'
    }[]
    error: string | null
    pending: boolean
    retentionDays?: number
  }
  /** Requested mounted files only; classification updates do not replace the row collection. */
  /** Reactive: whoever reads it follows the icon of that entry. */
  resolveIcon(path: string, kind: ExplorerEntryKind, expanded?: boolean): ExplorerIcon
  /** Volatile per-path status columns; updates do not replace the structural row collection. */
  decorations: ExplorerDecorations
  revealRequest: {
    serial: number
    key: string | null
    focus: boolean
    align: 'auto' | 'center' | 'start'
  } | null
  openEditors: { rows: readonly ExplorerOpenEditorRow[]; dirtyCount: number }
  savedGroups: {
    available: boolean
    rows: readonly ExplorerSavedGroup[]
    loading: boolean
    error: string | null
    pendingId: string | null
    rename: { id: string; name: string } | null
    syncMode: 'manual' | 'live'
  }
}
export type ExplorerCommands = {
  setExplorerFilter(query: string): void
  openExplorerEntry(
    key: string,
    options?: { pinned?: boolean; side?: boolean; repeat?: boolean }
  ): void
  /** Starts an inline rename of the entry. */
  renameExplorerEntry(key: string): void
  expandExplorerEntry(key: string): void
  /** Expand a folder and scroll it to the top of the tree, e.g. from a pack chip. */
  revealExplorerEntry(key: string): void
  collapseExplorerEntry(key: string): void
  createExplorerEntry(kind: ExplorerEntryKind, directory?: string): void
  /** Directory the shell's New File action should create in (the view's focused row). */
  setExplorerCreateTarget(directory: string): void
  /** Rows Edit → Cut, Copy and Paste act on while the tree owns focus; `null` once it doesn't. */
  setExplorerClipboardRows(
    rows: { focused: string | null; selected: readonly string[] } | null
  ): void
  refreshExplorer(): void
  collapseExplorer(): void
  setExplorerInput(value: string): void
  commitExplorerInput(): void
  cancelExplorerInput(): void
  setExplorerDeleteOpen(open: boolean): void
  /** Omit the path to change every connected file. */
  setExplorerDeleteConnected(checked: boolean, path?: string): void
  chooseExplorerFeatureGroup(key: string): void
  closeExplorerFeatureGroup(): void
  confirmExplorerDelete(): void
  closeVanillaImport(): void
  requestVanillaPacks(): void
  retryVanillaImport(): void
  selectVanillaImport(path: string): void
  backVanillaImport(): void
  setVanillaImportOverwrite(value: boolean): void
  confirmVanillaImport(): void
  closeFeatureDuplicate(): void
  confirmFeatureDuplicate(input: {
    identifier: string
    /** Absent for kinds without a display name. */
    name?: string
    copyLinkedFiles: boolean
  }): void
  setExplorerTrashOpen(open: boolean): void
  refreshExplorerTrash(): void
  restoreExplorerTrash(id: string, path?: string): void
  purgeExplorerTrash(id: string): void
  emptyExplorerTrash(): void
  explorerKeydown(
    event: KeyboardEvent,
    focusedKey: string | null,
    selectedKeys: readonly string[]
  ): void
  prepareExplorerMenu(key: string | null, selectedKeys: readonly string[]): ExplorerMenuGroups
  runExplorerMenuItem(id: string): void
  /** Admits a drag of an entry, with the selection when it holds it; `null` when it can't move. */
  beginExplorerDrag(
    key: string,
    selectedKeys: readonly string[]
  ): { path: string; entryKind: 'file' | 'directory'; paths: readonly string[] } | null
  endExplorerDrag(): void
  moveExplorerEntries(paths: readonly string[], directory: string): void
  importExplorerFiles(files: readonly File[], directory: string): void
  openExplorerEditor(key: string): void
  closeExplorerEditors(keys: readonly string[]): void
  prepareOpenEditorsMenu(key: string | null, selectedKeys: readonly string[]): ExplorerMenuGroups
  openSavedExplorerGroup(id: string): void
  prepareSavedExplorerGroupMenu(id: string | null): ExplorerMenuGroups
  setSavedExplorerRenameOpen(open: boolean): void
  renameSavedExplorerGroup(name: string): void
  refreshSavedExplorerGroups(): void
}
