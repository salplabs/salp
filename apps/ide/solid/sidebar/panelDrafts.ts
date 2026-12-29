import {
  createPersistentRecordCache,
  type PersistentRecordCache
} from '../../app/utils/persistentRecordCache'

/** What a panel remembers for a project, such as its filter. */
export type PanelDraft = Record<string, string | boolean>
const LONGEST = 16384
const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)

/** The stored draft with a default for every missing field, or null if a field has another type. */
export function validatePanelDraft<T extends PanelDraft>(defaults: T, input: unknown): T | null {
  if (!record(input)) return null
  const result: PanelDraft = {}
  for (const [key, fallback] of Object.entries(defaults)) {
    const value = input[key] ?? fallback
    if (typeof value !== typeof fallback || (typeof value === 'string' && value.length > LONGEST))
      return null
    result[key] = value as string | boolean
  }
  return result as T
}

export function createPanelDraftCache(
  storage?: Parameters<typeof createPersistentRecordCache>[0]['storage']
): PersistentRecordCache<PanelDraft> {
  return createPersistentRecordCache<PanelDraft>({
    storage,
    storageKey: 'salp.sidebarDrafts.v1',
    capacity: () => 40,
    validate(value) {
      if (!record(value) || Object.keys(value).length > 16) return null
      return Object.values(value).every(
        field =>
          typeof field === 'boolean' || (typeof field === 'string' && field.length <= LONGEST)
      )
        ? (value as PanelDraft)
        : null
    }
  })
}

let shared: PersistentRecordCache<PanelDraft> | undefined
/** The one cache of the app, read from the storage when something first needs it. */
export const panelDrafts = () => (shared ??= createPanelDraftCache())
export const panelDraftKey = (project: string, pane: string) => JSON.stringify([project, pane])
