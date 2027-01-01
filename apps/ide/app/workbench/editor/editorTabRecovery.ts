import { editorCatalog } from './editorCatalog'
import { isSourceDocumentTab, type IdeTab, type IdeTabGroupView } from './ideTabs'
import { mediaKindForPath } from './mediaKinds'

/**
 * Unsaved work as it is stored. `baseline` is the disk version a draft was based on: `null` when the file was
 * confirmed absent, missing (`undefined`) when unknown, which restores as a conflict.
 */
export type EditorRecoveryDraft =
  | { kind: 'text'; path: string; source: string; baseline?: string | null }
  | { kind: 'binary'; path: string; bytes: Uint8Array; baseline?: Uint8Array | null }
  | { kind: 'session'; path: string; type: string; value: unknown }

/** A stored tab. Another version can have written it, so nothing about it is certain. */
export type SerializedEditorTab = Record<string, unknown>

/** Portable view identity only; bookmarks never carry working copies or runtime ownership. */
export type PortableEditorTab = SerializedEditorTab & {
  kind: string
  path: string
  sourceDocument?: boolean
}
const runtimeFields = new Set([
  'id',
  'objectUrl',
  'projectPath',
  'source',
  'content',
  'bytes',
  'baseline',
  'patch',
  'original',
  'modified'
])
export function portableEditorTab(value: unknown): PortableEditorTab | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  if (
    typeof record.kind !== 'string' ||
    !record.kind ||
    !isRecoveryPath(record.path) ||
    (record.sourceDocument !== undefined && typeof record.sourceDocument !== 'boolean')
  )
    return null
  const valid = (item: unknown, depth: number): boolean => {
    if (depth > 8) return false
    if (item === null || typeof item === 'boolean' || typeof item === 'string') return true
    if (typeof item === 'number') return Number.isFinite(item)
    if (Array.isArray(item))
      return item.length <= 256 && item.every(entry => valid(entry, depth + 1))
    if (typeof item !== 'object' || Object.getPrototypeOf(item) !== Object.prototype) return false
    return (
      Object.entries(item).length <= 64 &&
      Object.entries(item).every(
        ([key, entry]) => !runtimeFields.has(key) && valid(entry, depth + 1)
      )
    )
  }
  if (!valid(record, 0) || JSON.stringify(record).length > 32768) return null
  return JSON.parse(JSON.stringify(record)) as PortableEditorTab
}

export function isRecoveryPath(path: unknown): path is string {
  return (
    typeof path === 'string' &&
    Boolean(path) &&
    !/^[\\/]|^[a-z]:/i.test(path) &&
    !path.includes('\0') &&
    !path.split(/[\\/]/).some(segment => segment === '..')
  )
}

/** What all stored tabs have, checked. */
export type RestoredTabInput = { id: string; path: string; title?: string; preview?: boolean }

/** Whether the tab opens again after a restart. */
export const isRestorable = (tab: IdeTab): boolean => !!editorCatalog().tab(tab.kind)?.restore

/** Creates a stored tab again. Its editor doesn't have to be loaded. */
export function restoredTab(stored: SerializedEditorTab): IdeTab | null {
  const { kind, id, path, title, preview } = stored
  const definition = typeof kind === 'string' ? editorCatalog().tab(kind) : undefined
  const isPathless = definition?.keepsFile === false && path === ''
  if (!definition?.restore || typeof id !== 'string' || !id) return null
  if (!isPathless && !isRecoveryPath(path)) return null
  const tab: IdeTab | null = definition.restore(
    {
      id,
      path: path as string,
      ...(typeof title === 'string' ? { title } : {}),
      ...(typeof preview === 'boolean' ? { preview } : {})
    },
    stored
  )
  if (!tab) return null
  if (stored.readonly === true) tab.readonly = true
  const featureSlot = recoveryFeatureSlot(stored.featureSlot)
  if (featureSlot) tab.featureSlot = featureSlot
  return tab
}

/** What a saved group keeps of a tab, for every window and without unsaved work. */
export function portableTab(tab: IdeTab): PortableEditorTab {
  const definition = editorCatalog().tab(tab.kind)
  if (!definition?.restore) throw new Error(`The ${tab.kind} view cannot be saved in a tab group.`)
  const { view = [], paths = [], saved } = definition
  const fields = tab as unknown as SerializedEditorTab
  const descriptor = portableEditorTab({
    ...Object.fromEntries([...view, ...paths].map(field => [field, fields[field] ?? null])),
    ...saved?.(tab),
    kind: tab.kind,
    path: tab.path,
    ...(tab.readonly ? { readonly: true } : {}),
    ...(isSourceDocumentTab(tab) ? { sourceDocument: true } : {})
  })
  if (!descriptor) throw new Error(`The ${tab.kind} view has data that cannot be saved.`)
  return descriptor
}

/** Creates the tab for unsaved work that no stored tab shows. */
export function tabForDraft(draft: EditorRecoveryDraft): IdeTab | null {
  for (const { tab } of editorCatalog().definitions) {
    const opened = tab.openDraft?.(draft)
    if (opened) return opened
  }
  return null
}

/** Whether a tab is of no use without its file. Other editors say what is missing. */
export const needsFile = (tab: IdeTab): boolean =>
  !isSourceDocumentTab(tab) && mediaKindForPath(tab.path) !== null

export function recoveryFeatureSlot(value: unknown): IdeTabGroupView | undefined {
  if (!value || typeof value !== 'object') return undefined
  const stored = value as Partial<IdeTabGroupView>
  return typeof stored.id === 'string' &&
    stored.id.length > 0 &&
    stored.id.length <= 1024 &&
    (stored.groupKey === null ||
      (typeof stored.groupKey === 'string' && stored.groupKey.length <= 4096)) &&
    (stored.groupLabel === undefined ||
      (typeof stored.groupLabel === 'string' && stored.groupLabel.length <= 1024)) &&
    (stored.memberPath === undefined || isRecoveryPath(stored.memberPath)) &&
    typeof stored.selected === 'boolean'
    ? {
        id: stored.id,
        groupKey: stored.groupKey,
        ...(stored.groupLabel ? { groupLabel: stored.groupLabel } : {}),
        ...(stored.memberPath ? { memberPath: stored.memberPath } : {}),
        selected: stored.selected
      }
    : undefined
}
