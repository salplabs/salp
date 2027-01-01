const UNITS: Array<[Intl.RelativeTimeFormatUnit, number]> = [
  ['year', 365 * 24 * 3600],
  ['month', 30 * 24 * 3600],
  ['week', 7 * 24 * 3600],
  ['day', 24 * 3600],
  ['hour', 3600],
  ['minute', 60]
]

// The surrounding UI copy is English; a browser-locale phrase would read "Opened vor 3 Tagen".
const formatter =
  typeof Intl !== 'undefined' && 'RelativeTimeFormat' in Intl
    ? new Intl.RelativeTimeFormat('en', { numeric: 'auto', style: 'short' })
    : null

/** "3 hr. ago" style label for an ISO/RFC date; falls back to the raw input. */
export function formatRelativeTime(value: string, now = Date.now()): string {
  const time = Date.parse(value)
  if (Number.isNaN(time) || !formatter) return value
  const seconds = Math.round((time - now) / 1000)
  for (const [unit, size] of UNITS) {
    if (Math.abs(seconds) >= size) return formatter.format(Math.round(seconds / size), unit)
  }
  return 'just now'
}
