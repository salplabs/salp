import { isSourceDocumentTab, type EditorTab } from './editorTabs'
import { mediaKindForPath } from '~/workbench/editor/mediaKinds'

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

/** Whether a tab is of no use without its file. Other editors say what is missing. */
export const needsFile = (tab: EditorTab): boolean =>
  !isSourceDocumentTab(tab) && mediaKindForPath(tab.path) !== null
