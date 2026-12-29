import { expect, it } from 'vite-plus/test'
import { compare } from './compare.mjs'
const row = (cpu, gpu = 3, after = 2) => ({
  stats: { cpu: [0, cpu], gpu: [0, gpu] },
  before: 1,
  after
})
const base = [row(5), row(6), row(5)]
it('rejects repeated regressions but tolerates a single noisy run', () => {
  expect(compare(base, [row(8), row(7), row(9)]).failures).toEqual(['cpu'])
  expect(compare(base, [row(8), row(6), row(5)]).failures).toEqual([])
  expect(compare(base, [row(4, 4), row(4, 4), row(4, 4)]).failures).toEqual(['gpu'])
})
it('fails on a changed frame or a missing timer', () => {
  expect(compare(base, [row(4, 3, 7), row(5), row(4, null)]).failures).toEqual([
    'missing gpu',
    'pixels'
  ])
})
