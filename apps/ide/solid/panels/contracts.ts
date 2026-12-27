import type {
  GitBranch,
  GitHistoryEntry,
  GitPublishPlan,
  GitPublishRemote,
  GitStatus,
  ProjectSearchMatch,
  WorldSyncPlan
} from '@salpland/ide-runtime/protocol'
import type { MinecraftEdition } from '@salpland/protocol'
import type { ThreadStatus } from '~/workbench/agent/threadStatus'
import type { ScmRow } from '~/utils/scmRows'

export type PanelMenuItem = {
  id: string
  label: string
  icon?: string
  disabled?: boolean
  danger?: boolean
  children?: PanelMenuItem[][]
}
export type PanelMenu = PanelMenuItem[][]
export type PanelBase = { revision: number; error: string | null; loading: boolean }
export type SearchSettings = {
  query: string
  replacement: string
  include: string
  exclude: string
  caseSensitive: boolean
  wholeWord: boolean
  regex: boolean
  showReplace: boolean
  showDetails: boolean
}
export type SearchRow =
  | { type: 'file'; key: string; path: string; count: number; expanded: boolean }
  | { type: 'match'; key: string; match: ProjectSearchMatch }
export type SearchPanelSnapshot = PanelBase &
  SearchSettings & {
    rows: SearchRow[]
    resultCount: number
    fileCount: number
    searched: boolean
    confirmReplace: { token: number; count: number; files: number; replacement: string } | null
  }
export type SearchPanelCommands = {
  update(value: Partial<SearchSettings>): void
  /** Restore a local draft without searching or admitting old results for replacement. */
  restore(value: SearchSettings): void
  search(): void
  clear(): void
  collapseAll(): void
  toggle(path: string): void
  dismiss(path: string): void
  open(key: string, options?: { preview?: boolean; side?: boolean }): void
  replaceFile(path: string): void
  requestReplaceAll(): void
  settleReplace(token: number, confirmed: boolean): Promise<void>
  prepareMenu(key: string | null): PanelMenu
  runMenu(id: string): void
}
export type ScmAction =
  | 'refresh'
  | 'stageAll'
  | 'unstageAll'
  | 'discardAll'
  | 'fetch'
  | 'pull'
  | 'push'
  | 'publish'
  | 'sync'
  | 'init'
  | 'continue'
  | 'requestAbort'
export type SourceControlPanelSnapshot = PanelBase & {
  hasGit: boolean
  icons: Record<string, { icon: string; color?: string }>
  supported: boolean
  busy: boolean
  status: GitStatus | null
  rows: ScmRow[]
  history: GitHistoryEntry[]
  historyLoading: boolean
  historyError: string | null
  historyHasMore: boolean
  branches: GitBranch[]
  message: string
  canCommit: boolean
  viewMode: 'list' | 'tree'
  discard: { token: number; paths: string[]; untracked: number } | null
  abortToken: number | null
  publish: ScmPublishState | null
}
/** `remote` names a configured remote; an empty string adds `name`/`url` as a new one. */
export type ScmPublishState = {
  token: number
  loading: boolean
  pending: boolean
  plan: GitPublishPlan | null
  remote: string
  name: string
  url: string
  /** The new remote as Git resolved it, once `name`/`url` were reviewed. */
  reviewed: GitPublishRemote | null
  error: string | null
  stale: boolean
}
export type SourceControlPanelCommands = {
  act(action: ScmAction): void
  setMessage(value: string): void
  setViewMode(mode: 'list' | 'tree'): void
  commit(options?: { all?: boolean; push?: boolean }): void
  toggle(key: string): void
  open(key: string): void
  openFile(key: string): void
  stage(keys: readonly string[]): void
  requestDiscard(keys: readonly string[]): void
  settleDiscard(token: number, confirmed: boolean): Promise<void>
  settleAbort(token: number, confirmed: boolean): Promise<void>
  updatePublish(token: number, patch: { remote?: string; name?: string; url?: string }): void
  reviewPublish(token: number): Promise<void>
  settlePublish(token: number, confirmed: boolean): Promise<void>
  branch(action: 'checkout' | 'create' | 'delete', name: string): void
  loadMore(): void
  retryHistory(): void
  prepareMenu(key: string | null, selected: readonly string[]): PanelMenu
  runMenu(id: string): void
}
export type AgentThreadRow = {
  id: string
  title: string
  outcome: string
  status: ThreadStatus | null
  /** What it does now and since when, while it runs. */
  run: { activity: string; startedAt: number } | null
  updatedAt: number
  active: boolean
  /** Below the thread that started it. */
  level: number
  /** Whether the threads below it show; null without any. */
  expanded: boolean | null
  side: boolean
  /** Holds what the threads below it made. */
  job: boolean
  /** When it comes back, while it is put aside. */
  aside: string | null
  /** Changes waiting to be kept or rejected. */
  review: {
    id: string
    label: string
    added: number
    removed: number
    busy: boolean
  } | null
}
export type AgentPanelSnapshot = PanelBase & {
  threadCount: number
  description: string
  canEdit: boolean
  running: number
  storageError: string | null
  /** The step that can be taken back for a moment. */
  undo: string | null
  filter: string
  /** Every thread is in one of these, with the threads it started below it. */
  pinned: AgentThreadRow[]
  needsYou: AgentThreadRow[]
  working: AgentThreadRow[]
  snoozed: AgentThreadRow[]
  done: AgentThreadRow[]
  archived: AgentThreadRow[]
  rename: { id: string; value: string } | null
}
export type AgentPanelCommands = {
  filter(value: string): void
  summon(): void
  newThread(): void
  stop(id: string): void
  settle(id: string): void
  refresh(): void
  retryStorage(): void
  open(id: string): void
  beginRename(id: string): void
  rename(value: string): void
  settleRename(save: boolean): void
  archive(id: string): void
  undo(): void
  expand(id: string, open: boolean): void
  review(id: string, accept: boolean): void
  prepareMenu(id: string | null): PanelMenu
  runMenu(id: string): void
}
export type WorldRow = {
  key: string
  name: string
  /** What Minecraft calls an installed world, whose name is only its folder. */
  displayName?: string
  edition?: MinecraftEdition
  path: string
  subtitle: string
  location: 'project' | 'minecraft' | 'server'
  preview?: string
  busy: boolean
  active?: boolean
}
export type WorldsPanelSnapshot = PanelBase & {
  available: boolean
  desktop: boolean
  listed: boolean
  total: number
  projectRoot: string | null
  minecraftRoots: string[]
  filter: string
  rows: WorldRow[]
  canCreate: boolean
  canSync: boolean
  busy: boolean
  serverAvailable: boolean
  confirmation: {
    token: number
    kind: 'sync' | 'delete' | 'pushServer'
    name: string
    description: string
    action: string
    plan?: WorldSyncPlan
  } | null
}
export type WorldAction =
  | 'open'
  | 'reveal'
  | 'revealExplorer'
  | 'push'
  | 'pull'
  | 'export'
  | 'template'
  | 'delete'
  | 'pushServer'
export type WorldsPanelCommands = {
  refresh(): void
  filter(value: string): void
  create(): void
  createServer(): void
  openServer(): void
  act(key: string, action: WorldAction): void
  settle(token: number, confirmed: boolean): Promise<void>
  prepareMenu(key: string | null): PanelMenu
  runMenu(id: string): void
}
export type ExtensionRow = {
  key: string
  scope: 'workspace' | 'global' | 'bundled'
  name: string
  description: string
  icon: string
  version?: string
  enabled: boolean
  controllable?: boolean
  valid: boolean
  errors: string[]
}
export type ExtensionsPanelSnapshot = PanelBase & {
  available: boolean
  installedCount: number
  filter: string
  rows: ExtensionRow[]
  confirmation: { token: number; name: string } | null
  busy: boolean
}
export type ExtensionsPanelCommands = {
  refresh(): void
  filter(value: string): void
  enable(key: string, enabled: boolean): void
  requestDelete(key: string): void
  settleDelete(token: number, confirmed: boolean): Promise<void>
  prepareMenu(key: string | null): PanelMenu
  runMenu(id: string): void
}
export type NativePanelsSnapshot = {
  search: SearchPanelSnapshot
  sourceControl: SourceControlPanelSnapshot
  agent: AgentPanelSnapshot
  worlds: WorldsPanelSnapshot
  extensions: ExtensionsPanelSnapshot
}
export type NativePanelsCommands = {
  search: SearchPanelCommands
  sourceControl: SourceControlPanelCommands
  agent: AgentPanelCommands
  worlds: WorldsPanelCommands
  extensions: ExtensionsPanelCommands
}
export type NativePanelId = keyof NativePanelsSnapshot
