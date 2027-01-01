import { createMemo, createStore, snapshot, untrack, type NoFn } from '@solidjs/signals'

import type { SidebarHost } from './sidebarHost'
import {
  createPersistentRecordCache,
  type PersistentRecordCache
} from '~/shared/persistentRecordCache'

/** What a panel remembers for a project, such as its filter. */
type PanelDraft = Record<string, string | boolean>
const LONGEST = 16384
const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)

/** The stored draft with a default for every missing field, or null if a field has another type. */
function validatePanelDraft<T extends PanelDraft>(defaults: T, input: unknown): T | null {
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

function createPanelDraftCache() {
  return createPersistentRecordCache<PanelDraft>({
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
const panelDrafts = () => (shared ??= createPanelDraftCache())
const panelDraftKey = (project: string, pane: string) => JSON.stringify([project, pane])

/** What a panel remembers for each project, such as its filter. Another project brings its own. */
export function createPanelDraft<T extends PanelDraft>(
  host: Pick<SidebarHost, 'fs' | 'projectKey'>,
  pane: string,
  defaults: T
) {
  const key = createMemo(() =>
    host.fs && host.projectKey ? panelDraftKey(host.projectKey, pane) : null
  )
  const [draft, set] = createStore<T>(
    draft => {
      const at = key()
      Object.assign(draft, defaults, at && validatePanelDraft(defaults, panelDrafts().load(at)))
    },
    { ...defaults } as NoFn<T>
  )
  function update(patch: Partial<T>) {
    const at = untrack(key)
    set(draft => {
      Object.assign(draft, patch)
      if (at) panelDrafts().save(at, snapshot(draft) as T)
    })
  }
  return [draft, update] as const
}
