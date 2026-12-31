import type { TranslationLookupEntry } from '@salplabs/ide-runtime/browser'

export const DEFAULT_PREVIEW_TRANSLATION_LOCALE = 'en_US'

type TranslationRecord = Record<string, unknown>

function isRecord(value: unknown): value is TranslationRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Collect translation keys from rawtext values, including nested `with` values. */
export function collectPreviewTranslationKeys(value: unknown): string[] {
  const keys = new Set<string>()

  function visit(entry: unknown) {
    if (Array.isArray(entry)) {
      entry.forEach(visit)
      return
    }
    if (!isRecord(entry)) return

    if (typeof entry.translate === 'string' && entry.translate.trim()) {
      keys.add(entry.translate)
    }
    if ('rawtext' in entry) visit(entry.rawtext)
    if ('with' in entry) visit(entry.with)
  }

  visit(value)
  return [...keys].sort()
}

function compareEntries(left: TranslationLookupEntry, right: TranslationLookupEntry): number {
  return (
    left.locale.localeCompare(right.locale) ||
    left.uri.localeCompare(right.uri) ||
    left.range.start.line - right.range.start.line ||
    left.range.start.character - right.range.start.character
  )
}

/** Select the most useful deterministic value for a preview locale. */
export function selectPreviewTranslation(
  entries: readonly TranslationLookupEntry[],
  locale: string | undefined,
  fallbackLocale = DEFAULT_PREVIEW_TRANSLATION_LOCALE
): TranslationLookupEntry | undefined {
  if (!entries.length) return undefined
  const requestedLocale = locale?.trim() || fallbackLocale
  const requested = entries.find(entry => entry.locale === requestedLocale)
  if (requested) return requested

  const fallback = entries.find(entry => entry.locale === fallbackLocale)
  if (fallback) return fallback

  return [...entries].sort(compareEntries)[0]
}

export function previewTranslationsForLocale(
  lookups: ReadonlyMap<string, readonly TranslationLookupEntry[]>,
  locale: string | undefined,
  fallbackLocale = DEFAULT_PREVIEW_TRANSLATION_LOCALE
): Record<string, string> {
  return Object.fromEntries(
    [...lookups.entries()].flatMap(([key, entries]) => {
      const selected = selectPreviewTranslation(entries, locale, fallbackLocale)
      return selected ? [[key, selected.value] as const] : []
    })
  )
}
