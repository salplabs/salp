import { hostErrorFromUnknown } from '@salplabs/ide-runtime/protocol'

/** Pure helpers for build-session state transitions (unit-tested without a renderer). */

export type BuildPhase = 'idle' | 'saving' | 'building' | 'success' | 'error' | 'cancelled'

export type BuildStateSnapshot = {
  phase: BuildPhase
  progress: string | null
  startedAt: number | null
  finishedAt: number | null
  error: string | null
}

export function initialBuildState(): BuildStateSnapshot {
  return {
    phase: 'idle',
    progress: null,
    startedAt: null,
    finishedAt: null,
    error: null
  }
}

export function beginBuilding(prev: BuildStateSnapshot): BuildStateSnapshot {
  return {
    ...prev,
    phase: 'building',
    progress: 'build-start'
  }
}

export function finishSuccess(prev: BuildStateSnapshot, now: number): BuildStateSnapshot {
  return {
    ...prev,
    phase: 'success',
    progress: 'build-complete',
    finishedAt: now,
    error: null
  }
}

export function finishFailure(
  prev: BuildStateSnapshot,
  now: number,
  failure: unknown
): BuildStateSnapshot {
  const error = hostErrorFromUnknown(failure)
  return {
    ...prev,
    phase: error.code === 'cancelled' ? 'cancelled' : 'error',
    finishedAt: now,
    error: error.message
  }
}

export function isBusy(phase: BuildPhase): boolean {
  return phase === 'building'
}
