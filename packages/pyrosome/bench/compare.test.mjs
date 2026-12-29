import { expect, it } from 'vite-plus/test'
import { compare, plan, structuralFailures } from './compare.mjs'
const row = (cpu, gpu = 3, after = 2) => ({
  stats: { cpu: [0, cpu], gpu: [0, gpu] },
  before: 1,
  after
})
const base = [row(5), row(6), row(5)]
it('matches control order to alternating trial order', () => {
  expect(plan(() => 0)).toEqual([0, 1, 2, 3, 1, 0, 3, 2, 0, 1, 2, 3])
  expect(plan(() => 1)).toEqual([3, 2, 1, 0, 2, 3, 0, 1, 3, 2, 1, 0])
})
it('rejects repeated regressions but tolerates scheduling noise measured in the controls', () => {
  const slower = [row(8), row(7), row(9)]
  expect(compare(base, slower, base, base).failures).toEqual(['cpu'])
  expect(compare(base, slower, base, slower).failures).toEqual([])
  expect(compare(base, [row(8), row(6), row(5)], base, base).failures).toEqual([])
  expect(compare(base, [row(4, 4), row(4, 4), row(4, 4)], base, base).failures).toEqual(['gpu'])
})
it('fails on a changed frame, a missing timer or an incomplete control', () => {
  expect(compare(base, [row(4, 3, 7), row(5), row(4, null)], base, base).failures).toEqual([
    'missing gpu',
    'pixels'
  ])
  expect(() => compare(base, base, base, [])).toThrow('complete pairs')
})
it('checks structural budgets independently of the paired CPU and GPU comparisons', () => {
  const report = {
    spec: 'particles:50000',
    backend: 'gpu',
    stats: { cpu: [5, 9], gpu: [3, 7], bytes: [0, 0, 1800384], sort: [1, 2] },
    sampledBytesPerFrame: 90000
  }
  expect(structuralFailures(report)).toEqual([])
  report.stats.bytes[2] = 3400000
  expect(structuralFailures(report)).toEqual(['particle stream'])
  report.backend = 'gl'
  expect(structuralFailures(report)).toEqual([])
  expect(structuralFailures({ ...report, spec: 'worker:50000', opening: { post: 5 } })).toEqual([
    'worker dispatch'
  ])
})
