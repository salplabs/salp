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
    opening: { initial: { streamBuffers: 4194304 } },
    backend: 'gpu',
    stats: { cpu: [5, 9], gpu: [3, 7], bytes: [0, 0, 600480], sort: [1, 2] },
    sampledBytesPerFrame: 90000
  }
  expect(structuralFailures(report)).toEqual([])
  report.stats.bytes[2] = 1800384
  expect(structuralFailures(report)).toEqual(['particle stream'])
  report.backend = 'gl'
  report.stats.bytes[2] = 3400000
  expect(structuralFailures(report)).toEqual(['particle stream'])
  report.stats.bytes[2] = 600224
  expect(structuralFailures(report)).toEqual([])
  expect(structuralFailures({ ...report, spec: 'worker:50000', opening: { post: 5 } })).toEqual([
    'worker dispatch'
  ])
})

it('detects an expanded studio buffer or an oversized edit on either device', () => {
  const opening = { initial: { bufferBytes: 6449144, edit: 2 }, transfer: { packed: 50000 } }
  const stats = { gpu: [1, 2], bytes: [0, 0, 48356] }
  const run = { spec: 'studio:50000', opening, stats }
  expect(structuralFailures(run)).toEqual([])
  opening.initial.edit = 4.1
  expect(structuralFailures(run)).toEqual(['first edit'])
  opening.initial.edit = 2
  opening.initial.bufferBytes = 48049000
  stats.bytes[2] = 48996
  expect(structuralFailures(run)).toEqual(['box storage', 'box edit'])
})

it('applies the same upload and sort limits to the direct particle producer', () => {
  const report = {
    spec: 'burst:50000',
    opening: { initial: { streamBuffers: 600224 } },
    base: { backingStorageSize: 100 },
    live: { backingStorageSize: 3100100 },
    stats: { gpu: [1, 2], bytes: [0, 0, 601001], sort: [2, 3.01] },
    sampledBytesPerFrame: 0
  }
  expect(structuralFailures(report)).toEqual(['particle stream', 'burst storage', 'blend sort'])
})

it('counts whole producer buffers even when CDP excludes linear memory', () => {
  for (const [spec, streamBuffers] of [
    ['combined:50000', 4194304],
    ['combinedBurst:50000', 600224]
  ]) {
    const opening = { initial: { streamBuffers } }
    const report = { spec, opening, stats: { gpu: [1, 2] } }
    expect(structuralFailures(report)).toEqual([])
    opening.initial.streamBuffers++
    expect(structuralFailures(report)).toEqual(['producer storage'])
  }
})
