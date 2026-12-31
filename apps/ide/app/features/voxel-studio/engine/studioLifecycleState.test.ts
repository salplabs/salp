import { describe, expect, it } from 'vitest'
import { IllegalPhaseTransition } from '@salplabs/task-queue'
import {
  beginPointerDrag,
  beginStudioBusy,
  disposeStudio,
  endPointerDrag,
  finishStudioBusy,
  pointerIsDragging,
  studioIsBusy,
  studioIsDisposed
} from './studioLifecycleState'

describe('studio lifecycle phases', () => {
  it('tracks ready ↔ busy and disposed terminal', () => {
    let phase = beginStudioBusy('ready')
    expect(studioIsBusy(phase)).toBe(true)
    phase = finishStudioBusy(phase)
    expect(phase).toBe('ready')
    phase = disposeStudio(phase)
    expect(studioIsDisposed(phase)).toBe(true)
    expect(finishStudioBusy(phase)).toBe('disposed')
  })

  it('tracks pointer drag separately', () => {
    let pointer = beginPointerDrag('idle')
    expect(pointerIsDragging(pointer)).toBe(true)
    pointer = endPointerDrag(pointer)
    expect(pointer).toBe('idle')
    expect(() => beginPointerDrag('dragging')).toThrow(IllegalPhaseTransition)
  })
})
