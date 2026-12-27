import type { IdeTab } from './ideTabs'

/** Data retained independently from a mounted pane or its runtime resources. */
/**
 * `baseline` is the disk version a draft was based on: `null` when the file was
 * confirmed absent, missing (`undefined`) when unknown, which restores as a conflict.
 */
export type EditorRecoveryDraft =
  | { kind: 'text'; path: string; source: string; baseline?: string | null }
  | { kind: 'binary'; path: string; bytes: Uint8Array; baseline?: Uint8Array | null }
  | { kind: 'session'; path: string; type: string; value: unknown; editorKind?: string }

/** Persisted records do not carry executable lifecycle or live preview ownership. */
export type SerializedEditorTab = Record<string, unknown>

/** Portable view identity only; bookmarks never carry working copies or runtime ownership. */
export type PortableEditorTab = SerializedEditorTab & {
  kind: string
  path: string
  sourceDocument?: boolean
}
const runtimeFields = new Set([
  'id',
  'documentId',
  'objectUrl',
  'projectPath',
  'lifecycle',
  'presentation',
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

type EditorRecoveryTabInput = {
  id: string
  path: string
  title?: string
  preview?: boolean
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

/** Select common cold factory inputs without copying persisted runtime fields. */
export function recoveryTabInput(serialized: SerializedEditorTab): EditorRecoveryTabInput | null {
  if (
    !serialized ||
    typeof serialized !== 'object' ||
    typeof serialized.id !== 'string' ||
    !serialized.id ||
    !isRecoveryPath(serialized.path)
  )
    return null
  return {
    id: serialized.id,
    path: serialized.path,
    ...(typeof serialized.title === 'string' ? { title: serialized.title } : {}),
    ...(typeof serialized.preview === 'boolean' ? { preview: serialized.preview } : {})
  }
}

export type EditorTabRecoveryContext = {
  /** Current project root/location; never trust a persisted absolute project root. */
  projectPath: string
  /** Read current disk bytes, with the newest binary draft as a missing-file fallback. */
  readBytes(path: string): Promise<Uint8Array | null>
  /** Async factories must release allocations and return null after activation changes. */
  isCurrent(): boolean
}

/** Feature factories reconstruct cold lifecycle/presentation and any preview leases. */
export type EditorTabRecovery = {
  /** Additional portable view metadata only, excluding buffers, resource payloads and owner IDs. */
  serializeTab?: (tab: IdeTab) => SerializedEditorTab
  restoreTab: (
    serialized: SerializedEditorTab,
    context: EditorTabRecoveryContext
  ) => IdeTab | null | Promise<IdeTab | null>
  /** Create a suitable owner when a retained draft has no tab in the saved layout. */
  openDraft?: (
    draft: EditorRecoveryDraft,
    context: EditorTabRecoveryContext
  ) => IdeTab | null | Promise<IdeTab | null>
  /** Release a revived tab abandoned before its ownership transfers to a group. */
  releaseTab?: (tab: IdeTab) => void
}
