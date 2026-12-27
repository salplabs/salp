import type { FormJsonType } from '@salpland/editor-json-form'

/** A short, single-line rendering of a JSON value for labels and hints. */
export function formatPreview(value: unknown, limit = 48): string {
  if (value === undefined) return ''
  const text = typeof value === 'string' ? value : JSON.stringify(value)
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text
}

/**
 * Turn typed text into a JSON value of `type`. Returns `undefined` when the
 * text is not a valid value of that type. Number inputs may already report
 * numbers, so those are accepted as well.
 */
export function parseTypedText(
  input: string | number | null | undefined,
  type: FormJsonType | null
): unknown {
  const text = input === null || input === undefined ? '' : String(input)
  if (type === 'number' || type === 'integer') {
    const trimmed = text.trim()
    if (!trimmed) return undefined
    const value = Number(trimmed)
    return Number.isFinite(value) ? value : undefined
  }
  if (type === 'boolean') return text === 'true' ? true : text === 'false' ? false : undefined
  if (type === 'null') return text === 'null' ? null : undefined
  return text
}
