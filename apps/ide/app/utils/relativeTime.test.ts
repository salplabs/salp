import { describe, expect, it } from 'vitest'
import { formatRelativeTime } from './relativeTime'

describe('formatRelativeTime', () => {
  const now = Date.parse('2026-10-06T12:00:00Z')

  it('formats past dates relative to now', () => {
    expect(formatRelativeTime('2026-10-06T11:59:40Z', now)).toBe('just now')
    expect(formatRelativeTime('2026-10-06T09:00:00Z', now)).toMatch(/3/)
    expect(formatRelativeTime('2026-09-06T12:00:00Z', now)).toMatch(/month|4 wk|mo/)
  })

  it('returns unparsable input unchanged', () => {
    expect(formatRelativeTime('not a date', now)).toBe('not a date')
  })
})
