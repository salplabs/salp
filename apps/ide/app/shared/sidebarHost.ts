/** Framework-neutral domain service contract shared by every sidebar renderer. */
import type { KeySet } from '@salplabs/ui/key-set'
import type {
  FileIconAppearance,
  GitDiff,
  GitFileStatus,
  GitStatus,
  ProjectFileSystem,
  ProjectGit,
  ProjectSearchMatch,
  ProjectSearchQuery,
  VanillaVersion
} from '@salplabs/ide-runtime/protocol'
import type { ExtensionHost } from '~/composables/useIdeExtensions'
import type { EntryChange } from '~/utils/projectFiles'
import type { LatePart } from '~/runtime/latePart'
import type { TextureCreateDraft } from '~/shared/assets/textureCreateTarget'
import type { CreationDialog } from '~/runtime/creationDialog'
import type { VanillaImportEntry, VanillaImportMode } from '~/shared/vanillaImport'
import type { ProblemPathSummary } from '~/utils/problems'
import type { SidebarPaneId } from '~/utils/sidebarPanes'
import type { TemplateExportTarget } from '~/utils/templateExport'
import type { DiscardedEdits } from '~/workbench/resources/discardedEdits'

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

type SidebarSearchState = {
  loading: boolean
  error: string | null
  matches: readonly ProjectSearchMatch[]
  /** Query text to apply with the next Search focus request (e.g. the editor selection). */
  seed: string | null
  /** Include pattern to apply with the next Search focus request ("Find in Folder…"). */
  includeSeed: string | null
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

/**
 * Everything a sidebar pane may read or do. The shell builds one reactive
 * host (see `useIdeSidebarHost`) and every pane injects it with
 * {@link useSidebarHost} — adding a pane needs no prop or event plumbing.
 */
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

export type SidebarVanillaImportSnapshot = {
  open: boolean
  mode: VanillaImportMode
  stage: 'pick' | 'review'
  /** Files of the release chosen in Vanilla Packs settings. */
  catalog: {
    loading: boolean
    /** That release is not installed yet; `packs` says why and how to install it. */
    missing: boolean
    error: string | null
    version: VanillaVersion | null
    files: readonly { path: string; size?: number }[]
  }
  /** The shared vanilla packs state. */
  packs: { state: import('./vanillaPacks').VanillaPacksState; canDownload: boolean }
  selection: string | null
  review: { loading: boolean; error: string | null; entries: readonly VanillaImportEntry[] }
  /** Replacing existing project files was explicitly approved. */
  overwrite: boolean
  pending: boolean
  error: string | null
}

export type SidebarVanillaImport = {
  reviewFiles(version: import('@salplabs/protocol').VanillaVersion, paths: string[]): Promise<void>
  snapshot(): SidebarVanillaImportSnapshot
  open(mode: VanillaImportMode): void
  close(): void
  /** Ask which release to install, then list its files. */
  requestPacks(): Promise<void>
  retry(): void
  select(path: string): void
  back(): void
  setOverwrite(value: boolean): void
  confirm(): Promise<void>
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

export type SidebarHost = {
  featureGroups?: SidebarFeatureGroups
  duplicateFeature?: SidebarFeatureDuplicate
  vanillaImport?: LatePart<SidebarVanillaImport>
  /** Native owner publication for sidebar presentation; commands capture an operation below. */
  readProject?(): { id: string; fs: ProjectFileSystem } | null
  readonly fs: ProjectFileSystem | null
  readonly projectName: string | undefined
  readonly projectKey: string | undefined
  subscribeProjectChange?(listener: () => void): () => void
  readonly projectPath: string | null
  readonly runtimeKind: 'web' | 'tauri'
  readonly packRoots: Record<string, string>
  readonly worldRoots: readonly string[]
  /** Bumped when files change outside the explorer (builds, generators, git). */
  readonly refreshRevision: number
  listProjectFiles(): Promise<string[]> | string[]
  /** Live editor buffer when the file is open, otherwise the project file. */
  readText(path: string): Promise<string | null>
  /** Current editor selection, when the user has highlighted text. */
  editorSelection(): string | null
  resolveFileIcon(path: string): FileIconAppearance

  readonly activePath: string | null
  readonly openEditors: readonly SidebarOpenEditor[]
  readonly unsavedPaths: KeySet
  /** Path the explorer should reveal and select (set by "Reveal in Explorer"). */
  readonly revealRequest: { path: string; serial: number } | null
  openFile(path: string, options?: SidebarOpenOptions): void | Promise<void>
  /** Run a registered file opener (`text`, `image`, `model-edit`, …). */
  openWith(openerId: string, path: string): void | Promise<void>
  /** Take over Edit → Cut, Copy and Paste; `null` hands them back to the editor. */
  setClipboardTarget?(target: SidebarClipboardTarget | null): void
  activateEditor(groupId: string, tabId: string): void
  closeEditors(editors: readonly SidebarOpenEditor[]): void
  revealInExplorer(path: string): void
  showPane(id: SidebarPaneId): void
  /** Set when the shell asks a pane to take keyboard focus (keybinding, "Find in Files"). */
  readonly focusRequest: { pane: SidebarPaneId; serial: number; section?: string } | null
  /** Set when the shell asks the explorer to start its inline create flow (File → New File). */
  readonly createRequest: { kind: 'file' | 'directory'; serial: number } | null

  readonly problems: ProblemPathSummary
  /** Files nothing in the project is known to use, with why; empty when hints are off. */
  readonly unusedFiles?: ReadonlyMap<string, string>

  /** Route OS files through the shell's project/archive and file-type importer. */
  importFiles?(files: readonly File[], destination?: string): Promise<void>
  pickImportFiles?(destination?: string): Promise<void>
  captureProjectOperation(): SidebarProjectOperation | null
  applyMutation(payload: EntryChange): Promise<void>
  revealInFileManager: ((path: string) => Promise<void>) | null
  revealNativePath: ((path: string) => Promise<void>) | null
  createTexture(draft: TextureCreateDraft): void
  /** `name` is the file name without `.mcstructure`. */
  createStructure(directory: string, name?: string): void
  createJigsaw(directory: string): void
  createWorld(directory: string): void
  /** Open world creation for the dedicated server. */
  createServerWorld(): void
  openServerPanel(): void
  previewWorld(path: string): void
  exportWorldTemplate(target: TemplateExportTarget): void | Promise<void>
  exportWorld(target: TemplateExportTarget): void | Promise<void>

  readonly git: ProjectGit | null
  readonly gitStatus: GitStatus | null
  readonly gitStatusByPath: Readonly<Record<string, GitFileStatus>>
  refreshGitStatus(): Promise<GitStatus | null>
  setGitStatus(status: GitStatus | null): void
  openDiff(diff: GitDiff, originalPath?: string | null): void
  /** Re-read working tree files after checkout/pull/discard. */
  worktreeChanged(): void | Promise<void>
  withDirtyGuard(
    action: () => void | Promise<void>,
    title?: string,
    description?: string
  ): Promise<boolean>
  /**
   * Like `withDirtyGuard`, but only asks about and saves the files at `paths`. `action` gets the
   * edits that the user chose to discard.
   */
  withFileGuard(
    paths: readonly string[],
    action: (discarded?: DiscardedEdits) => void | Promise<void>,
    title: string,
    description: string
  ): Promise<boolean>
  /** The unsaved edits in the files at `paths`, which can be folders, for a dialog that drops them. */
  unsavedEditsNow(paths: readonly string[]): DiscardedEdits

  readonly search: SidebarSearchState
  find(query: ProjectSearchQuery): Promise<void>
  replace(query: ProjectSearchQuery, replacement: string, paths: readonly string[]): Promise<void>
  clearSearch(): void
  /** Show the Search view scoped to a folder. */
  findInFolder(path: string): void
  openMatch(match: ProjectSearchMatch, options?: SidebarOpenOptions): void | Promise<void>

  readonly extensionHost: ExtensionHost | null
}
