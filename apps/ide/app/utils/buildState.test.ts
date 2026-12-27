import { HostFailure } from '@salpland/ide-runtime/protocol'
import { describe, expect, it } from 'vitest'
import {
  beginBuilding,
  finishFailure,
  finishSuccess,
  initialBuildState,
  isBusy
} from './buildState'

describe('buildState transitions', () => {
  it('starts idle and becomes busy while building', () => {
    expect(isBusy(initialBuildState().phase)).toBe(false)
    expect(isBusy('saving')).toBe(false)
    const building = beginBuilding(initialBuildState())
    expect(building.phase).toBe('building')
    expect(isBusy(building.phase)).toBe(true)
  })

  it('records success and error/cancel outcomes', () => {
    const building = beginBuilding(initialBuildState())
    const ok = finishSuccess(building, 50)
    expect(ok.phase).toBe('success')
    expect(ok.finishedAt).toBe(50)

    const fail = finishFailure(building, 60, 'boom')
    expect(fail.phase).toBe('error')
    expect(fail.error).toBe('boom')

    const cancelled = finishFailure(
      building,
      70,
      new HostFailure({ code: 'cancelled', message: 'Salp build cancelled', paths: [], causes: [] })
    )
    expect(cancelled.phase).toBe('cancelled')
  })

  it.each([
    {
      error: new HostFailure({
        code: 'internal',
        message: 'Cancelled rollback failed',
        paths: [],
        causes: []
      }),
      phase: 'error'
    },
    { error: new Error('Cancel hook threw unexpectedly'), phase: 'error' },
    { error: { code: 'cancelled', message: '中止', paths: [], causes: [] }, phase: 'cancelled' },
    { error: new DOMException('中止', 'AbortError'), phase: 'cancelled' }
  ])('preserves typed failure state: $phase / $error.message', ({ error, phase }) => {
    const failure = finishFailure(beginBuilding(initialBuildState()), 70, error)
    expect(failure.phase).toBe(phase)
    expect(failure.error).toBe(error.message)
    expect(failure.finishedAt).toBe(70)
  })
})
