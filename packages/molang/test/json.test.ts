import { describe, expect, it } from 'vite-plus/test'
import { normalizeMolangExpressions, preserveMolangVersions } from '../src/json'

describe('versioned Molang JSON', () => {
  it('unwraps deeply nested event expressions without recursing', () => {
    let source: unknown = { expression: 'v.size', version: 12 }
    for (let i = 0; i < 10_000; i++) source = { sequence: [source] }
    let result = normalizeMolangExpressions(source)
    for (let i = 0; i < 10_000; i++) result = (result as { sequence: unknown[] }).sequence[0]
    expect(result).toBe('v.size')
  })

  it('retains versions on edited leaves without restoring removed values', () => {
    const old = {
      nodes: [
        { expression: '1', version: 11 },
        { expression: '2', version: 12 }
      ],
      removed: { expression: '3', version: 12 }
    }
    expect(preserveMolangVersions(old, { nodes: [4] })).toEqual({
      nodes: [{ expression: '4', version: 11 }]
    })
    expect(old.nodes[0]!.expression).toBe('1')
  })
  it('unwraps nested expressions without mutating source or copying unchanged branches', () => {
    const unchanged = { identifier: 'test:particle' }
    const wrapped = { expression: 'v.size * 2', version: 12 }
    const source = { unchanged, size: [wrapped, 0.15], event: { expression: 'v.created = 1' } }
    const normalized = normalizeMolangExpressions(source)
    expect(normalized.size).toEqual(['v.size * 2', 0.15])
    expect(source.size[0]).toBe(wrapped)
    expect(normalized.unchanged).toBe(unchanged)
    expect(normalized.event).toBe(source.event)
    expect(normalizeMolangExpressions(normalized)).toBe(normalized)
  })

  it('preserves ordinary events, extension objects and invalid wrappers', () => {
    for (const value of [
      { expression: 'v.created = 1' },
      { expression: '1', version: 12, sequence: [] },
      { expression: 1, version: 12 },
      { expression: '1', version: '12' },
      { expression: '1', version: -1 },
      { expression: '1', version: 1.5 }
    ])
      expect(normalizeMolangExpressions(value)).toBe(value)
    expect(normalizeMolangExpressions({ expression: '', version: 0 })).toBe('')
  })
})
