import type { JSX } from '@solidjs/web'

export type Dispose = () => void
/** Whether the vanilla release chosen in settings is installed. */
export type ResourcePacksStatus = 'checking' | 'missing' | 'installing' | 'installed' | 'error'
export type ReadonlyResourceHost = {
  listPacks(): Promise<Array<{ id: string; label: string }>>
  listFiles(pack: string): Promise<Array<{ path: string; size?: number }>>
  openFile(pack: string, path: string, signal?: AbortSignal): Promise<void>
  importFiles(pack: string, paths: string[], signal?: AbortSignal): Promise<void>
  importFile(pack: string, path: string, signal?: AbortSignal): Promise<void>
  /** Reactive: whether the release chosen in settings is installed. */
  packsStatus(): ResourcePacksStatus
  /**
   * The app's own "vanilla packs are not ready" state, with its install,
   * progress, failure and settings actions. It renders nothing once installed.
   */
  PacksNotice(props: { purpose?: string }): JSX.Element
}
export type ProjectFileIcon = { icon: string; color?: string }
export type ProjectFileContent = string | Uint8Array
export type ProjectFileWrite = {
  path: string
  content: ProjectFileContent
  /** Require these bytes on disk before writing, or null for a missing file. */
  expected?: Uint8Array | null
}
export type TextPosition = { line: number; character: number }
export type TextRange = { start: TextPosition; end: TextPosition }
export type ProjectFileOpenOptions = {
  /** An editor ID such as `text`, `model-edit` or `image`; omit for the default editor. */
  with?: string
  /** Where to place the cursor, zero-based. Ignored with `with`. */
  at?: TextPosition
}
/** Files of the open project. Paths are project-relative and use `/`. */
export type ProjectFiles = {
  /** The Explorer's file icon, with an optional known file-definition ID. */
  icon(path: string, fileType?: string): ProjectFileIcon
  /** The file's bytes, or `null` when it does not exist. */
  read(path: string): Promise<Uint8Array | null>
  /** The file as UTF-8 text, or `null` when it does not exist. */
  readText(path: string): Promise<string | null>
  exists(path: string): Promise<boolean>
  /** Write all files or none, replacing existing ones, and include them in the next build. */
  write(files: readonly ProjectFileWrite[]): Promise<void>
  /**
   * Replace a UTF-8 text file with `change(current)` in one operation: the
   * write fails, writing nothing, if the file changes after it was read or
   * has unsaved edits. `current` is `null` for a missing file; `change`
   * returning `null` writes nothing. Resolves whether it wrote.
   */
  editText(path: string, change: (current: string | null) => string | null): Promise<boolean>
  /** Move a file or folder to the project Trash. */
  remove(path: string): Promise<void>
  open(path: string, options?: ProjectFileOpenOptions): Promise<void>
}
export type ProjectFileHost = {
  icon(path: string, fileType?: string): ProjectFileIcon
  read(path: string, signal: AbortSignal): Promise<Uint8Array | null>
  write(files: readonly ProjectFileWrite[], signal: AbortSignal): Promise<void>
  editText(
    path: string,
    change: (current: string | null) => string | null,
    signal: AbortSignal
  ): Promise<boolean>
  remove(path: string, signal: AbortSignal): Promise<void>
  open(path: string, options: ProjectFileOpenOptions, signal: AbortSignal): Promise<void>
}
export type FeatureGroupMember = {
  readonly path: string
  readonly kind: string
  readonly identifiers: readonly string[]
}
export type FeatureGroupConnection = {
  /** Project-relative path the resolver follows the connection from. */
  readonly from: string
  readonly to: string
}
export type FeatureGroup = {
  readonly seedPath: string
  readonly seedIdentifier?: string | null
  readonly members: readonly FeatureGroupMember[]
  readonly connections: readonly FeatureGroupConnection[]
}
/** Feature groups from the open project's language index. */
export type FeatureGroups = {
  /** Look up a group by project-relative path. Returns null if the index finds no members. */
  get(path: string): Promise<FeatureGroup | null>
}
export type FeatureGroupHost = {
  get(path: string, signal: AbortSignal): Promise<FeatureGroup | null>
}
/** A value in one file naming another. */
export type FileReferenceSite = {
  readonly value: string
  /** The value's range in the referencing file, when it can be located. */
  readonly range: TextRange | null
}
export type FileReferenceLink = {
  readonly path: string
  /** The file type, such as `entity`, `function` or `texture`. */
  readonly kind: string
  /** Whether the project holds the file; a missing one is vanilla or unresolved. */
  readonly exists: boolean
  /** Empty when the link comes through a shared catalog record. */
  readonly sites: readonly FileReferenceSite[]
}
/** Who uses a project file and what it uses, from the project index's static references. */
export type FileReferences = {
  readonly path: string
  readonly kind: string
  /** Files naming this one; their sites are in them. */
  readonly incoming: readonly FileReferenceLink[]
  /** What this file names; the sites are in this file. */
  readonly outgoing: readonly FileReferenceLink[]
  /** False when the project can name files at runtime (scripts), so a use may be missing. */
  readonly complete: boolean
  readonly coverage: string
}
/** References from the open project's language index, unsaved edits included. */
export type FileReferenceQueries = {
  get(path: string): Promise<FileReferences>
}
export type FileReferenceHost = {
  get(path: string, signal: AbortSignal): Promise<FileReferences>
}
export type ExtensionStorage = {
  read<T>(key: string, fallback: T): T
  write(key: string, value: unknown): boolean
  remove(key: string): boolean
}
export type ExtensionKeybind = { key: string; primary?: boolean; shift?: boolean; alt?: boolean }
export type ExtensionViewContext = { close(): void }
export type ExtensionRenderer = (context: ExtensionViewContext) => JSX.Element
export type SidebarContribution = {
  id: string
  title: string
  icon: string
  defaultSide?: 'left' | 'right'
  mobile?: boolean
  render: ExtensionRenderer
}
export type WindowContribution = {
  id: string
  title: string
  icon?: string
  description?: string
  render: ExtensionRenderer
}
/** A read-only workbench view anchored to a project file. */
export type TabContribution = {
  id: string
  title: string
  icon: string
  /** Offer the workbench Reload action, which remounts the view. */
  reloadable?: boolean
  render(context: { path: string }): JSX.Element
}
export type ExtensionTabHost = {
  open(tab: TabContribution & { extensionId: string }, path: string): boolean
  /** Close the open instances of a contribution with this host-wide ID. */
  close(id: string): void
}
export type CommandContribution = {
  id: string
  title: string
  icon?: string
  keybind?: ExtensionKeybind
  run(): void | Promise<void>
}
// Project-relative globs such as `**/*.bbmodel`. A leading `!` excludes; the last match wins.
export type FileGlobs = readonly string[]
/** An entry in the Explorer's context menu for matching files. */
export type FileActionContribution = {
  id: string
  title: string
  icon?: string
  files: FileGlobs
  /** Place this action with Open and Open With rather than in the extension actions section. */
  placement?: 'open'
  run(path: string): void | Promise<void>
}
/** An editor for matching files, listed under Open With. */
export type FileOpenerContribution = {
  id: string
  title: string
  icon?: string
  files: FileGlobs
  /** Open matching files with this opener when they are opened normally. */
  default?: boolean
  open(path: string): void | Promise<void>
}
export type ExtensionConfirmation = {
  title: string
  description?: string
  /** The confirm button label. Defaults to `Confirm`. */
  confirmLabel?: string
  /** Style the confirm button as destructive. */
  danger?: boolean
}
export type ExtensionProgress = {
  label: string
  icon?: string
  detail?: string
  completed?: number
  total?: number
}
export type ExtensionProgressTask = {
  update(progress: Partial<ExtensionProgress>): void
  finish(): void
  fail(message: string): void
}
export type UiExtensionServices = {
  readonly storage: ExtensionStorage
  readonly resources: ReadonlyResourceHost
  readonly progress: { start(task: ExtensionProgress): ExtensionProgressTask }
  readonly settings: { open(target: { section: string; setting?: string }): boolean }
  readonly files: ProjectFiles
  readonly featureGroups: FeatureGroups
  readonly references: FileReferenceQueries
  readonly dialogs: { confirm(confirmation: ExtensionConfirmation): Promise<boolean> }
  fileActions: { register(action: FileActionContribution): Dispose }
  fileOpeners: { register(opener: FileOpenerContribution): Dispose }
  own(dispose: Dispose): Dispose
  commands: { register(command: CommandContribution): Dispose }
  sidebars: { register(sidebar: SidebarContribution): Dispose; show(id: string): boolean }
  tabs: { register(tab: TabContribution): Dispose; open(id: string, path: string): boolean }
  windows: {
    register(window: WindowContribution): Dispose
    open(id: string): boolean
    close(id: string): void
  }
}
export type UiExtensionActivate = () => void | Dispose | Promise<void | Dispose>

export type UiExtensionManifest = {
  id: string
  name: string
  icon?: string
  description?: string
  version: string
  contributes: { ui: { path: string } }
}
export type UiExtensionSnapshot = {
  revision: number
  extensions: Array<{
    id: string
    name: string
    version: string
    icon?: string
    description?: string
    enabled: boolean
    error: string | null
  }>
  commands: Array<Omit<CommandContribution, 'run'> & { extensionId: string }>
  sidebars: Array<Omit<SidebarContribution, 'render'> & { extensionId: string }>
  windows: Array<Omit<WindowContribution, 'render'> & { extensionId: string; open: boolean }>
  fileActions: Array<Omit<FileActionContribution, 'run'> & { extensionId: string }>
  fileOpeners: Array<Omit<FileOpenerContribution, 'open'> & { extensionId: string }>
  /** The confirmation awaiting an answer, oldest first. */
  confirmation: (ExtensionConfirmation & { id: number; extensionId: string }) | null
}
export type UiExtensionHostPorts = {
  showSidebar(id: string): boolean
  hideSidebar?(id: string): void
  resources?: ReadonlyResourceHost
  progress?: { start(task: ExtensionProgress): ExtensionProgressTask }
  openSettings?(target: { section: string; setting?: string }): boolean
  files?: ProjectFileHost
  featureGroups?: FeatureGroupHost
  references?: FileReferenceHost
  tabs?: ExtensionTabHost
}
/** What the module of an extension brings along with its code. */
export type UiExtensionAssets = {
  /** A stylesheet. */
  styles: string
  /** Icons by name, such as `i-lucide-network`. */
  icons: Record<string, { body: string; width?: number; height?: number }>
}
export type UiExtensionHostOptions = {
  /** Shows the styles and icons of an enabled extension until the result is called. */
  mountAssets?(id: string, assets: UiExtensionAssets): Dispose
  storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null
  /** The host owns rail registration and persisted docking, never the extension. */
  registerSidebar?(sidebar: Omit<SidebarContribution, 'render'>): Dispose
}
