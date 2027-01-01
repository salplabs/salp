import type { Diagnostic } from 'vscode-languageserver-protocol'
import { describe, expect, it } from 'vite-plus/test'
import { pooledProblems, ProblemPool } from './problemPool'

const problem = (line: number, more: Partial<Diagnostic> = {}): Diagnostic => ({
  range: { start: { line, character: 2 }, end: { line: line + 1, character: 0 } },
  severity: 1,
  code: 'std/schema/unknown-reference',
  source: 'salp',
  message: 'Not found',
  ...more
})

describe('ProblemPool', () => {
  it('gives back what a list shows, in the same order', () => {
    const problems = [problem(4), problem(1), problem(4, { code: 7 }), problem(9)]
    const pooled = new ProblemPool().add(
      problems.map(item => ({ ...item, data: { pointer: `/${item.range.start.line}` } }))
    )
    expect(pooledProblems(pooled)).toEqual(problems)
  })

  it('keeps what is the same in several files once, and tells apart what only looks alike', () => {
    const pool = new ProblemPool()
    const first = pool.add([problem(1), problem(2, { severity: 2 })])
    const second = pool.add([problem(7), problem(8, { code: undefined })])
    expect(second.findings[0]).toBe(first.findings[0])
    expect(new Set([...first.findings, ...second.findings]).size).toBe(3)
  })

  it('forgets a finding with the last file that has it', () => {
    const pool = new ProblemPool()
    const files = [pool.add([problem(1), problem(2)]), pool.add([problem(3)])]
    const [finding] = files[0]!.findings
    pool.remove(files[0]!)
    expect(pool.add([problem(4)]).findings[0]).toBe(finding)
    pool.remove(files[1]!)
    pool.remove({ findings: [finding!], places: [] })
    expect(pool.add([problem(5)]).findings[0]).not.toBe(finding)
  })
})
