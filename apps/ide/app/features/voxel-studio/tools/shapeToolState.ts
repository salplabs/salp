import { assertPhase } from '@salplabs/task-queue'

export type ShapeToolPhase = 'idle' | 'base' | 'height'

export function beginShapeBase(phase: ShapeToolPhase): ShapeToolPhase {
  assertPhase(phase, ['idle', 'base'] as const, 'beginBase')
  return 'base'
}

export function beginShapeHeight(phase: ShapeToolPhase): ShapeToolPhase {
  assertPhase(phase, ['base'] as const, 'beginHeight')
  return 'height'
}

export function resetShapeTool(_phase: ShapeToolPhase): ShapeToolPhase {
  return 'idle'
}

export function shapeToolIsActive(phase: ShapeToolPhase): boolean {
  return phase !== 'idle'
}
