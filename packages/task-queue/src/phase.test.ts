import { describe, expect, it } from 'vite-plus/test'
import {
  IllegalPhaseTransition,
  assertPhase,
  beginOwnershipClose,
  createGenerationGate,
  finishOwnershipClose,
  initialOwnership,
  ownershipAcceptsWork,
  phaseAllows
} from './phase'

describe('assertPhase', () => {
  it('allows listed phases and rejects others', () => {
    assertPhase('idle', ['idle', 'running'] as const, 'start')
    expect(() => assertPhase('done', ['idle', 'running'] as const, 'start')).toThrow(
      IllegalPhaseTransition
    )
    expect(phaseAllows('running', ['idle', 'running'] as const)).toBe(true)
    expect(phaseAllows('done', ['idle', 'running'] as const)).toBe(false)
  })
})

describe('createGenerationGate', () => {
  it('bumps generations and ignores stale tokens after dispose', () => {
    const gate = createGenerationGate()
    const first = gate.bump()
    expect(gate.isCurrent(first)).toBe(true)
    const second = gate.bump()
    expect(gate.isCurrent(first)).toBe(false)
    expect(gate.isCurrent(second)).toBe(true)
    gate.dispose()
    expect(gate.disposed).toBe(true)
    expect(gate.isCurrent(second)).toBe(false)
    expect(gate.isCurrent(gate.generation)).toBe(false)
  })
})

describe('ownership phases', () => {
  it('moves open → closing → closed and rejects work after close begins', () => {
    let state = initialOwnership()
    expect(ownershipAcceptsWork(state)).toBe(true)
    state = beginOwnershipClose(state)
    expect(state.phase).toBe('closing')
    expect(ownershipAcceptsWork(state)).toBe(false)
    state = beginOwnershipClose(state)
    expect(state.phase).toBe('closing')
    state = finishOwnershipClose(state)
    expect(state.phase).toBe('closed')
    expect(() => beginOwnershipClose(state)).toThrow(IllegalPhaseTransition)
  })
})
