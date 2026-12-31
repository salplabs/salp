import { describe, expect, it } from 'vitest'
import { IllegalPhaseTransition } from '@salplabs/task-queue'
import {
  beginShapeBase,
  beginShapeHeight,
  resetShapeTool,
  shapeToolIsActive
} from './shapeToolState'

describe('shape tool phases', () => {
  it('moves idle → base → height → idle', () => {
    let phase = resetShapeTool('height')
    expect(shapeToolIsActive(phase)).toBe(false)
    phase = beginShapeBase(phase)
    expect(phase).toBe('base')
    phase = beginShapeHeight(phase)
    expect(phase).toBe('height')
    expect(shapeToolIsActive(phase)).toBe(true)
    phase = resetShapeTool(phase)
    expect(phase).toBe('idle')
  })

  it('rejects height without a base', () => {
    expect(() => beginShapeHeight('idle')).toThrow(IllegalPhaseTransition)
  })
})
