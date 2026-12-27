import { describe, expect, it } from 'vitest'
import { exportAfterBuild } from './useDeviceLink'

describe('exportAfterBuild', () => {
  const after = (trigger: 'manual' | 'watch', changed = true) =>
    exportAfterBuild({ trigger, changed, empty: false, requested: false })

  it('exports builds someone asked for, and watch builds only on request', () => {
    expect(after('manual')).toBe(true)
    expect(after('watch')).toBe(false)
    expect(after('manual', false)).toBe(false)
    expect(
      exportAfterBuild({ trigger: 'watch', changed: true, empty: false, requested: true })
    ).toBe(true)
    expect(
      exportAfterBuild({ trigger: 'watch', changed: false, empty: true, requested: false })
    ).toBe(true)
  })
})
