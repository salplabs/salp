import { assertPhase, createGenerationGate, type GenerationGate } from '@salpland/task-queue'

/** Region streaming lifecycle; frame queue + re-entry live on the same control. */
type WorldStreamPhase = 'idle' | 'running' | 'disposed'

type WorldStreamState = {
  phase: WorldStreamPhase
  /** requestAnimationFrame already scheduled. */
  frameQueued: boolean
  /** Another pass was requested while a stream was already running. */
  again: boolean
  loads: GenerationGate
}

export function initialWorldStream(): WorldStreamState {
  return { phase: 'idle', frameQueued: false, again: false, loads: createGenerationGate() }
}

/** Schedule a frame to call stream, unless one is already pending or disposed. */
export function queueWorldStream(state: WorldStreamState): boolean {
  if (state.phase === 'disposed' || state.frameQueued) return false
  state.frameQueued = true
  return true
}

export function clearWorldStreamFrame(state: WorldStreamState): void {
  state.frameQueued = false
}

/** Begin a stream pass; returns the generation token, or null if already running/disposed. */
export function beginWorldStream(state: WorldStreamState): number | null {
  if (state.phase === 'disposed') return null
  if (state.phase === 'running') {
    state.again = true
    return null
  }
  assertPhase(state.phase, ['idle'] as const, 'beginStream')
  state.phase = 'running'
  state.again = false
  return state.loads.generation
}

/** Finish a stream pass; returns whether another pass should be queued. */
export function finishWorldStream(state: WorldStreamState): boolean {
  if (state.phase === 'disposed') return false
  assertPhase(state.phase, ['running'] as const, 'finishStream')
  state.phase = 'idle'
  if (!state.again) return false
  state.again = false
  return true
}

export function disposeWorldStream(state: WorldStreamState): void {
  state.phase = 'disposed'
  state.frameQueued = false
  state.again = false
  state.loads.dispose()
}

export function worldStreamIsCurrent(state: WorldStreamState, token: number): boolean {
  return state.phase !== 'disposed' && state.loads.isCurrent(token)
}
