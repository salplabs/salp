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

export type IdeTabGroupView = {
  id: string
  groupKey: string | null
  groupLabel?: string
  memberPath?: string
  selected: boolean
}

/** Everything about a tab, as plain data. What its kind means is in its `TabDefinition`. */
export interface IdeTabBase {
  readonly?: boolean
  id: string
  kind: IdeTabKind
  title: string
  /** TabGroups owns membership and projects it onto each member. */
  featureSlot?: IdeTabGroupView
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
    kind: 'audio',
    path: input.path,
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
