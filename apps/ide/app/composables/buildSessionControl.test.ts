import { describe, expect, it } from 'vitest'
import { createBuildSessionControl } from './buildSessionControl'

describe('build session control', () => {
  it('bumps named generations independently', () => {
    const control = createBuildSessionControl()
    const session = control.bumpSession()
    const watch = control.bumpWatch()
    const mode = control.bumpMode()
    expect(control.isSessionCurrent(session)).toBe(true)
    expect(control.isWatchCurrent(watch)).toBe(true)
    expect(control.isModeCurrent(mode)).toBe(true)
    expect(control.sessionGeneration()).toBe(session)
    control.bumpWatch()
    expect(control.isWatchCurrent(watch)).toBe(false)
    expect(control.isSessionCurrent(session)).toBe(true)
    control.dispose()
    expect(control.isSessionCurrent(session)).toBe(false)
  })
})
