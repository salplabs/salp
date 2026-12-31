import { assertPhase, createGenerationGate, type GenerationGate } from '@salplabs/task-queue'

/**
 * LevelDB session lifecycle for a world preview resource.
 * Module-private to the world feature — callers use WorldPreviewResource ops only.
 */
type WorldPreviewSessionPhase = 'closed' | 'opening' | 'open' | 'closing'

type WorldPreviewSessionState = {
  phase: WorldPreviewSessionPhase
  loads: GenerationGate
}

export function initialWorldPreviewSession(): WorldPreviewSessionState {
  return { phase: 'closed', loads: createGenerationGate() }
}

export function beginWorldPreviewOpen(phase: WorldPreviewSessionPhase): WorldPreviewSessionPhase {
  assertPhase(phase, ['closed'] as const, 'beginOpen')
  return 'opening'
}

export function finishWorldPreviewOpen(phase: WorldPreviewSessionPhase): WorldPreviewSessionPhase {
  assertPhase(phase, ['opening'] as const, 'finishOpen')
  return 'open'
}

/** Opening aborted by close or failure; resource may still reopen until loads are disposed. */
export function abortWorldPreviewOpen(phase: WorldPreviewSessionPhase): WorldPreviewSessionPhase {
  assertPhase(phase, ['opening', 'closing'] as const, 'abortOpen')
  return phase === 'closing' ? 'closing' : 'closed'
}

export function beginWorldPreviewClose(phase: WorldPreviewSessionPhase): WorldPreviewSessionPhase {
  assertPhase(phase, ['closed', 'opening', 'open', 'closing'] as const, 'beginClose')
  return phase === 'closing' ? phase : 'closing'
}

export function finishWorldPreviewClose(
  _phase: WorldPreviewSessionPhase
): WorldPreviewSessionPhase {
  return 'closed'
}

export function worldPreviewAcceptsWork(state: WorldPreviewSessionState): boolean {
  return !state.loads.disposed && state.phase !== 'closing'
}

export function worldPreviewIsLoading(phase: WorldPreviewSessionPhase): boolean {
  return phase === 'opening'
}
