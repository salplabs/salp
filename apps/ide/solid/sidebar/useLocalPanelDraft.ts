import { createEffect } from 'solid-js'
import {
  createPersistentRecordCache,
  type PersistentRecordCache
} from '../../app/utils/persistentRecordCache'

export type PanelDraft = Record<string, string | boolean>
const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)
const samePanelDraft = (left: PanelDraft, right: PanelDraft) => {
  const keys = Object.keys(left)
  return (
    keys.length === Object.keys(right).length && keys.every(key => Object.is(left[key], right[key]))
  )
}
function validatePanelDraft(defaults: PanelDraft, input: unknown): PanelDraft | null {
  if (!record(input)) return null
  const result: PanelDraft = {}
  for (const [key, fallback] of Object.entries(defaults)) {
    const value = input[key] ?? fallback
    if (typeof value !== typeof fallback || (typeof value === 'string' && value.length > 16384))
      return null
    result[key] = value as string | boolean
  }
  return result
}
export function createPanelDraftCache(
  storage?: Parameters<typeof createPersistentRecordCache>[0]['storage']
) {
  return createPersistentRecordCache<PanelDraft>({
    storage,
    storageKey: 'salp.sidebarDrafts.v1',
    capacity: () => 40,
    validate(value) {
      if (!record(value) || Object.keys(value).length > 16) return null
      if (
        !Object.values(value).every(
          field =>
            typeof field === 'boolean' || (typeof field === 'string' && field.length <= 16384)
        )
      )
        return null
      return value as PanelDraft
    }
  })
}
let sharedCache: ReturnType<typeof createPanelDraftCache> | undefined

/** Existing semantic commands own the values. Hydration never writes an initial blank back over a saved draft. */
export function useLocalPanelDraft<T extends PanelDraft>(options: {
  scope(): string | null
  pane: string | (() => string)
  epoch?: () => number
  defaults: T | (() => T)
  read(): T
  restore(value: T): void
  cache?: PersistentRecordCache<PanelDraft>
}) {
  const cache = options.cache ?? (sharedCache ??= createPanelDraftCache())
  let owner: string | null = null
  let awaiting: { initial: T; restored: T } | null = null
  let previous: T | null = null
  let admittedOnce = false
  createEffect(
    () => ({
      scope: options.scope(),
      epoch: options.epoch?.() ?? 0,
      pane: typeof options.pane === 'function' ? options.pane() : options.pane,
      defaults: typeof options.defaults === 'function' ? options.defaults() : options.defaults,
      value: options.read()
    }),
    ({ scope, epoch, pane, defaults, value }) => {
      if (!scope) {
        admittedOnce = true
        owner = null
        awaiting = null
        previous = null
        return
      }
      const key = JSON.stringify([scope, pane])
      const activation = JSON.stringify([key, epoch])
      if (activation !== owner) {
        owner = activation
        previous = null
        // A retained live session can be newer than disk after a presentation
        // refresh. Project switches always hydrate their own record/defaults.
        const retained = !admittedOnce && !samePanelDraft(value, defaults)
        admittedOnce = true
        const restored = retained
          ? { ...value }
          : ((validatePanelDraft(defaults, cache.load(key)) as T | null) ?? { ...defaults })
        if (!samePanelDraft(value, restored)) {
          awaiting = { initial: { ...value }, restored }
          options.restore(restored)
          return
        }
        awaiting = null
      }
      if (awaiting) {
        if (samePanelDraft(value, awaiting.initial) && !samePanelDraft(value, awaiting.restored))
          return
        awaiting = null
      }
      const admitted = validatePanelDraft(defaults, value) as T | null
      if (!admitted || (previous && samePanelDraft(previous, admitted))) return
      previous = { ...admitted }
      cache.save(key, admitted)
    }
  )
}
