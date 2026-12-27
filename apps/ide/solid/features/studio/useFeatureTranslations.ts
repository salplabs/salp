import {
  requestTranslationLookup,
  type TranslationLookupEntry
} from '@salpland/ide-runtime/browser'
import { createMemo } from 'solid-js'
import type { TranslationInputs } from '../../../app/features/studio/runtime/featureRuntime'
import {
  collectPreviewTranslationKeys,
  previewTranslationsForLocale
} from '../../../app/shared/preview/previewTranslationModel'

/** The selected feature owns the async lookup graph; stale resolutions cannot publish. */
export function useFeatureTranslations(input: TranslationInputs) {
  const request = createMemo(
    () => ({
      connection: input.connection(),
      uri: input.uri(),
      keys: collectPreviewTranslationKeys(input.values())
    }),
    {
      equals: (a, b) =>
        a.connection === b.connection && a.uri === b.uri && a.keys.join('\0') === b.keys.join('\0')
    }
  )
  const cache = new WeakMap<object, Map<string, TranslationLookupEntry[]>>()
  const lookups = createMemo<Map<string, TranslationLookupEntry[]>>(
    async () => {
      const current = request()
      if (!current.connection || !current.uri) return new Map()
      let entries = cache.get(current.connection)
      if (!entries) {
        entries = new Map()
        cache.set(current.connection, entries)
      }
      const next = new Map<string, TranslationLookupEntry[]>()
      await Promise.all(
        current.keys.map(async key => {
          const id = `${current.uri}\0${key}`
          let values = entries!.get(id)
          if (!values) {
            try {
              values = (await requestTranslationLookup(current.connection!, { key })).entries
              entries!.set(id, values)
            } catch {
              values = []
            }
          }
          next.set(key, values)
        })
      )
      return next
    },
    { loadingValue: new Map() }
  )
  return {
    translations: createMemo(() =>
      previewTranslationsForLocale(lookups(), input.locale() ?? undefined)
    )
  }
}
