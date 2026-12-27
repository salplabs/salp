/**
 * Explicit phase helpers for lifecycle state that used to hide in boolean flags.
 * Domains own their phase unions; these helpers keep transitions exhaustive and
 * generation-scoped async work cancelable without a second boolean soup.
 */

export class IllegalPhaseTransition extends Error {
  readonly from: string
  readonly event: string

  constructor(from: string, event: string, allowed?: readonly string[]) {
    const hint = allowed?.length ? ` (allowed: ${allowed.join(', ')})` : ''
    super(`Illegal phase transition: cannot ${event} from ${from}${hint}`)
    this.name = 'IllegalPhaseTransition'
    this.from = from
    this.event = event
  }
}

/** Assert the current phase may accept `event`; throws {@link IllegalPhaseTransition}. */
export function assertPhase<P extends string>(
  current: P,
  allowed: readonly P[],
  event: string
): void {
  if (!allowed.includes(current)) {
    throw new IllegalPhaseTransition(current, event, allowed)
  }
}

/** Return whether `current` is one of `allowed` without throwing. */
export function phaseAllows<P extends string>(current: P, allowed: readonly P[]): boolean {
  return allowed.includes(current)
}

/**
 * Monotonic generation gate for “current request wins” async work.
 * Replaces scattered `generation` + `disposed` boolean pairs.
 */
export type GenerationGate = {
  readonly generation: number
  readonly disposed: boolean
  bump(): number
  isCurrent(token: number): boolean
  dispose(): void
}

export function createGenerationGate(initial = 0): GenerationGate {
  let generation = initial
  let disposed = false
  return {
    get generation() {
      return generation
    },
    get disposed() {
      return disposed
    },
    bump() {
      if (disposed) return generation
      generation += 1
      return generation
    },
    isCurrent(token: number) {
      return !disposed && token === generation
    },
    dispose() {
      disposed = true
      generation += 1
    }
  }
}

/** Shared open/close lifecycle for owned host sessions. */
type OwnershipPhase = 'open' | 'closing' | 'closed'

export type OwnershipState = {
  readonly phase: OwnershipPhase
}

export function initialOwnership(): OwnershipState {
  return { phase: 'open' }
}

export function beginOwnershipClose(state: OwnershipState): OwnershipState {
  assertPhase(state.phase, ['open', 'closing'] as const, 'close')
  return state.phase === 'closing' ? state : { phase: 'closing' }
}

export function finishOwnershipClose(_state: OwnershipState): OwnershipState {
  return { phase: 'closed' }
}

export function ownershipAcceptsWork(state: OwnershipState): boolean {
  return state.phase === 'open'
}
