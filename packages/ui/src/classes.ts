import type { JSX } from '@solidjs/web'

/**
 * Joins class names into one string. Prefer this to a list in `class`: Solid splits a list into
 * its names again each time the element's attributes are applied, but compares a string at once.
 */
export function classes(...values: JSX.ClassValue[]): string {
  let joined = ''
  for (let index = 0; index < values.length; index++) {
    const name = classNames(values[index])
    if (name) joined = joined ? `${joined} ${name}` : name
  }
  return joined
}

function classNames(value: JSX.ClassValue): string {
  if (typeof value === 'string') return value
  if (!value || value === true) return ''
  if (Array.isArray(value)) return classes(...(value as JSX.ClassValue[]))
  if (typeof value !== 'object') return String(value)
  let joined = ''
  for (const name in value)
    if ((value as Record<string, unknown>)[name]) joined = joined ? `${joined} ${name}` : name
  return joined
}
