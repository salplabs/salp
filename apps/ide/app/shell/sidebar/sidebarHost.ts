import type { ProjectFileSystem } from '@salplabs/ide-runtime/protocol'
import type { CreationDialog } from '~/workbench/creation/creationDialog'
import type { SidebarPaneId } from './sidebarPanes'
import type { ExplorerHost } from '~/workbench/explorer/explorerHost'
import type { SearchHost } from '~/workbench/search/searchHost'
import type { SourceControlHost } from '~/workbench/sourceControl/sourceControlHost'

export type SidebarOpenOptions = {
  /** Preview editors are replaced by the next preview open (single click). */
  preview?: boolean
  /** Open in a group beside the focused one. */
  side?: boolean
  /** Show the file but leave keyboard focus where it is. */
  preserveFocus?: boolean
}

/** Edit menu commands of the sidebar view that owns keyboard focus. */
export type SidebarClipboardTarget = {
  readonly canCopy: boolean
  readonly canPaste: boolean
  copy(): void
  cut(): void
  paste(): void
}

export type SidebarOpenEditor = {
  groupId: string
  groupIndex: number
  tabId: string
  title: string
  path: string
  kind: string
  preview: boolean
  dirty: boolean
  active: boolean
}

/** One asynchronous sidebar command retains its admitted project activation. */
export type SidebarProjectOperation = {
  fs: ProjectFileSystem
  isCurrent(): boolean
  assertCurrent(): void
  run<T>(work: () => T | Promise<T>): Promise<T>
  /** An admitted physical mutation retains its actual completion and failure. */
  runWrite<T>(work: () => T | Promise<T>): Promise<T>
}

export type SidebarFeatureGroups = {
  snapshot(): {
    path: string | null
    loading: boolean
    choices: { key: string; label: string; seedPath: string; count: number }[]
    error: string | null
  }
  open(path: string, featureKey?: string): Promise<void>
  choose(key: string): Promise<void>
  close(): void
  /** Member paths of features rooted at the selected files. */
  seedMembers(paths: readonly string[]): Promise<string[]>
}

export type FeatureDuplicateRequest = {
  path: string
  kind: string
  /** What the feature is called, such as `Entity`. */
  label: string
}
export type SidebarFeatureDuplicate = CreationDialog<FeatureDuplicateRequest> & {
  /** What a duplicate of the feature `path` roots is called, or null when it has none. */
  labelOf(path: string): string | null
  /** The feature to copy. Empty until the planner has inspected it. */
  original(): {
    base?: { identifier: string }
    /** The default identifier and name of the copy. */
    suggested?: { identifier: string; name: string }
    /** Whether the copy gets a name in the language file. Particles and biomes have none. */
    named?: boolean
  }
  show(path: string): Promise<void>
  create(input: { identifier: string; name?: string; copyLinkedFiles: boolean }): Promise<void>
}

export type PanelProject = {
  readonly fs: ProjectFileSystem | null
  readonly projectKey: string | undefined
  captureProjectOperation(): SidebarProjectOperation | null
  /** Set when the shell asks a pane to take keyboard focus (keybinding, "Find in Files"). */
  readonly focusRequest: { pane: SidebarPaneId; serial: number; section?: string } | null
}

// Project actions shared with the agent controller.
export type SidebarHost = PanelProject &
  Pick<
    ExplorerHost,
    | 'projectPath'
    | 'activePath'
    | 'listProjectFiles'
    | 'openEditors'
    | 'openFile'
    | 'resolveFileIcon'
    | 'withFileGuard'
  > &
  Pick<
    SourceControlHost,
    'subscribeProjectChange' | 'withDirtyGuard' | 'worktreeChanged' | 'refreshGitStatus'
  > &
  Pick<SearchHost, 'readText'> & {
    editorSelection(): string | null
    showPane(id: SidebarPaneId): void
  }
