import {
  cloneEditorPanelLayoutState,
  type EditorPanelLayoutState
} from '@salplabs/ui/editor-panel-model'
import { browserStorage, readStored, type PersistentStorage } from '~/shared/persistentStorage'
import { createPersistentRecordCache } from '~/shared/persistentRecordCache'
import { normalizeDocumentPath } from '~/workbench/editor/documentIdentity'
import type { EditorSession } from '~/workbench/editor/editorDefinitions'

export const EDITOR_PANEL_CACHE_CAPACITY_KEY = 'salp-ide-editor-panel-cache-capacity'
export const DEFAULT_EDITOR_PANEL_CACHE_CAPACITY = 256
const STORAGE_KEY = 'salp.editorPanelLayouts.v1'
type EditorPanelCacheKey = { workspace: string; editor: string; resource: string }
/** Where the panels of an editor are remembered. */
export type EditorPanelMemory = {
  load(): Partial<EditorPanelLayoutState> | null
  save(state: EditorPanelLayoutState): void
}

function capacity(value: unknown): number {
  const parsed =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim()
        ? Number(value)
        : NaN
  return Number.isFinite(parsed)
    ? Math.min(5000, Math.max(0, Math.floor(parsed)))
    : DEFAULT_EDITOR_PANEL_CACHE_CAPACITY
}
function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}
function readState(value: unknown): EditorPanelLayoutState | null {
  if (!record(value) || !record(value.sizes) || !record(value.open) || !record(value.collapsed))
    return null
  return {
    sizes: Object.fromEntries(
      Object.entries(value.sizes).filter(
        (entry): entry is [string, number] =>
          typeof entry[1] === 'number' && Number.isFinite(entry[1])
      )
    ),
    open: Object.fromEntries(
      Object.entries(value.open).filter(
        (entry): entry is [string, boolean] => typeof entry[1] === 'boolean'
      )
    ),
    collapsed: Object.fromEntries(
      Object.entries(value.collapsed).filter(
        (entry): entry is [string, boolean] => typeof entry[1] === 'boolean'
      )
    ),
    activeMobileTab: typeof value.activeMobileTab === 'string' ? value.activeMobileTab : null
  }
}
const identity = (key: EditorPanelCacheKey) =>
  JSON.stringify([key.workspace, key.editor, key.resource])

/** Persisted layout values only. Controllers retain all live reactive state. */
export function createEditorPanelLayoutCache(
  options: { storage?: PersistentStorage | null; capacity?: () => number } = {}
) {
  const storage = options.storage === undefined ? browserStorage() : options.storage
  const records = createPersistentRecordCache({
    storage,
    storageKey: STORAGE_KEY,
    capacity: () =>
      capacity(options.capacity?.() ?? readStored(storage, EDITOR_PANEL_CACHE_CAPACITY_KEY)),
    validate: readState,
    maxBytes: 2097152
  })
  return {
    load: (key: EditorPanelCacheKey) => records.load(identity(key)),
    save: (key: EditorPanelCacheKey, state: EditorPanelLayoutState) =>
      records.save(identity(key), cloneEditorPanelLayoutState(state)),
    clear(workspace?: string) {
      records.clear(
        workspace === undefined
          ? undefined
          : key => {
              try {
                return JSON.parse(key)[0] === workspace
              } catch {
                return false
              }
            }
      )
    },
    resize: records.resize,
    stats: records.stats
  }
}
let shared: ReturnType<typeof createEditorPanelLayoutCache> | undefined
export function editorPanelLayoutCache() {
  return (shared ??= createEditorPanelLayoutCache())
}

/** As its tab left them, which is in the view state; a new tab opens them as the last one of its file did. */
export function rememberEditorPanels(
  session: Pick<EditorSession, 'viewState' | 'snapshotViewState' | 'updateViewState'> & {
    readonly workspaceKey?: string
    readonly tab: { readonly kind: string; readonly path: string }
  }
): EditorPanelMemory {
  const key = () =>
    session.workspaceKey && {
      workspace: session.workspaceKey,
      editor: session.tab.kind,
      resource: normalizeDocumentPath(session.tab.path)
    }
  return {
    load() {
      const own = editorPanelsOf(session.snapshotViewState?.() ?? session.viewState)
      const file = key()
      return own ?? (file ? editorPanelLayoutCache().load(file) : null)
    },
    save(state) {
      session.updateViewState?.(draft => {
        draft.panels = state
      })
      const file = key()
      if (file) editorPanelLayoutCache().save(file, state)
    }
  }
}

/** The panels in the view state of a tab, for toggles that show before its editor does. */
export function editorPanelsOf(viewState: Readonly<Record<string, unknown>> | null | undefined) {
  return viewState?.panels as EditorPanelLayoutState | undefined
}

const looseWorkspaces = new WeakMap<object, string>()
/** Loose-file grants have no durable workspace ID;
isolate them for their owner lifetime. */
export function editorPanelWorkspaceKey(
  project: { id: string; fs: object } | null
): string | undefined {
  if (!project) return undefined
  if (project.id !== 'opened-files') return `project:${project.id}`
  let key = looseWorkspaces.get(project.fs)
  if (!key) {
    key = `opened-files:${crypto.randomUUID()}`
    looseWorkspaces.set(project.fs, key)
  }
  return key
}
