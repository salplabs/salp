import { expect, it } from 'vite-plus/test'
import { packFlow, stateAfter, composeFlow, UNCHANGED, STATES } from './flow'

it('packs and composes all nine destinations in one small integer', () => {
  let seed = 1
  const next = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) % STATES
  for (let iteration = 0; iteration < 500; iteration++) {
    const a = Array.from({ length: STATES }, next)
    const b = Array.from({ length: STATES }, next)
    const flow = composeFlow(packFlow(a), packFlow(b))
    expect(flow).toBeLessThan(2 ** 29)
    expect(composeFlow(UNCHANGED, flow)).toBe(flow)
    expect(a.map((_, state) => stateAfter(flow, state))).toEqual(a.map(end => b[end]))
  }
})
