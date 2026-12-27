import { assertPhase } from '@salpland/task-queue'

/**
 * Engine lifecycle for disposed + busy. Pointer dragging stays orthogonal
 * (`PointerPhase`) because edits and drags overlap.
 */
export type StudioLifecyclePhase = 'ready' | 'busy' | 'disposed'
export type PointerPhase = 'idle' | 'dragging'

export function beginStudioBusy(phase: StudioLifecyclePhase): StudioLifecyclePhase {
  assertPhase(phase, ['ready', 'busy'] as const, 'beginBusy')
  return 'busy'
}

export function finishStudioBusy(phase: StudioLifecyclePhase): StudioLifecyclePhase {
  if (phase === 'disposed') return phase
  assertPhase(phase, ['busy', 'ready'] as const, 'finishBusy')
  return 'ready'
}

export function disposeStudio(_phase: StudioLifecyclePhase): StudioLifecyclePhase {
  return 'disposed'
}

export function studioIsDisposed(phase: StudioLifecyclePhase): boolean {
  return phase === 'disposed'
}

export function studioIsBusy(phase: StudioLifecyclePhase): boolean {
  return phase === 'busy'
}

export function beginPointerDrag(phase: PointerPhase): PointerPhase {
  assertPhase(phase, ['idle'] as const, 'beginDrag')
  return 'dragging'
}

export function endPointerDrag(phase: PointerPhase): PointerPhase {
  if (phase === 'idle') return phase
  assertPhase(phase, ['dragging'] as const, 'endDrag')
  return 'idle'
}

export function pointerIsDragging(phase: PointerPhase): boolean {
  return phase === 'dragging'
}
