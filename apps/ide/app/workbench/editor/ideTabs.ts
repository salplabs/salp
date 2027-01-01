/**
 * IDE tabs. File tabs are the default; image/audio/model/particle
 * previews and read-only Git diffs reuse the same group/tab infrastructure.
 */
import type { GitTextureDiff } from '@salplabs/ide-runtime/protocol'

/** Features extend this map from their own contract modules. */
// Module augmentation requires an interface; feature contracts provide its members.

export interface ContributedEditorTabs {}
type ContributedEditorTab = NonNullable<ContributedEditorTabs[keyof ContributedEditorTabs]>

type IdeTabKind = 'file' | 'audio' | 'diff' | keyof ContributedEditorTabs

/** Cold feature contracts provide resource-tab behavior without loading their pane. */
export type EditorTabLifecycle = {
  editable: boolean
  /** A view can point at a path without retaining its source document. Defaults to true. */
  retainsSource?: boolean
  identity(tab: IdeTab): string
  /** Source represented by a composite editor's current view. */
  viewPath?(tab: IdeTab): string
  /** Remap secondary sources; the shell remaps the primary path and title. */
  remapPath?(tab: IdeTab, from: string, to: string): void
  release?(tab: IdeTab, remaining: readonly IdeTab[]): void
  updatePreview?(tab: IdeTab, path: string, objectUrl: string): boolean
  /** Additional canonical sources retained and revealed through this view. */
  sourcePaths?(tab: IdeTab): readonly string[]
  /** Embedded source inputs use the primary path for language services. */
  languageSource?: boolean
  /** Read-only preview panes may expose reload and pin commands. */
  reloadable?: boolean
  /** Preserve a session only when its feature remaps every retained source owner. */
  retainOnRename?: boolean
}

export type IdeTabGroupView = {
  id: string
  groupKey: string | null
  groupLabel?: string
  memberPath?: string
  selected: boolean
}

export interface IdeTabBase {
  readonly?: boolean
  id: string
  kind: IdeTabKind
  title: string
  lifecycle?: EditorTabLifecycle
  /** Feature-owned chrome; generic groups preserve it when renaming or splitting. */
  presentation?: { icon: string; primary?: boolean; titlePrefix?: string }
  /** TabGroups owns membership and projects it onto each member. */
  featureSlot?: IdeTabGroupView
  /**
   * Reads the file again that could not be read when the tab came back, and says why if it still
   * cannot. The tab has no session before that. A split copies the tab, so it is passed in.
   */
  readAgain?: (tab: IdeTab) => Promise<void>
  /** Preview tabs are replaced when another preview opens in the same group. */
  preview: boolean
}

export interface IdeFileTab extends IdeTabBase {
  kind: 'file'
  path: string
  sourceDocument: true
}

export interface IdeMediaTab extends IdeTabBase {
  kind: 'audio'
  path: string
  objectUrl: string
  mime: string
}

export interface IdeDiffTab extends IdeTabBase {
  kind: 'diff'
  path: string
  originalPath?: string | null
  patch: string
  original?: string | null
  modified?: string | null
  staged: boolean
  texture?: GitTextureDiff | null
}

export type IdeTab = IdeFileTab | IdeMediaTab | IdeDiffTab | ContributedEditorTab

type IdeFileTabInput = {
  readonly?: boolean
  id?: string
  path: string
  title?: string
  preview?: boolean
}

type IdeMediaTabInput = {
  readonly?: boolean
  id?: string
  path: string
  kind: 'audio'
  objectUrl: string
  mime: string
  title?: string
  preview?: boolean
}

type IdeDiffTabInput = {
  readonly?: boolean
  id?: string
  path: string
  originalPath?: string | null
  patch: string
  original?: string | null
  modified?: string | null
  staged: boolean
  texture?: GitTextureDiff | null
  title?: string
  preview?: boolean
}

function createId(prefix: string): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`
}

export function createTabId(): string {
  return createId('tab')
}

export function titleFromPath(path: string): string {
  return path.split('/').pop() ?? path
}

export function createFileTab(input: IdeFileTabInput): IdeFileTab {
  return {
    ...(input.readonly ? { readonly: true } : {}),
    id: input.id ?? createTabId(),
    kind: 'file',
    path: input.path,
    sourceDocument: true,
    title: input.title ?? titleFromPath(input.path),
    preview: input.preview ?? true
  }
}

export function createMediaTab(input: IdeMediaTabInput): IdeMediaTab {
  return {
    ...(input.readonly ? { readonly: true } : {}),
    id: input.id ?? createTabId(),
    kind: input.kind,
    path: input.path,
    objectUrl: input.objectUrl,
    mime: input.mime,
    title: input.title ?? titleFromPath(input.path),
    preview: input.preview ?? true
  }
}

export function createDiffTab(input: IdeDiffTabInput): IdeDiffTab {
  return {
    ...(input.readonly ? { readonly: true } : {}),
    id: input.id ?? createTabId(),
    kind: 'diff',
    path: input.path,
    originalPath: input.originalPath ?? null,
    patch: input.patch,
    original: input.original ?? null,
    modified: input.modified ?? null,
    staged: input.staged,
    texture: input.texture ?? null,
    title: input.title ?? `Diff · ${titleFromPath(input.path)}`,
    preview: input.preview ?? true
  }
}

/** Tabs that edit the document of their path, which other tabs can show too. */
export type IdeSourceDocumentTab = Extract<IdeTab, { sourceDocument: true }>

export function isSourceDocumentTab(tab: IdeTab | null | undefined): tab is IdeSourceDocumentTab {
  return !!tab && 'sourceDocument' in tab
}
