import { describe, expect, it } from 'vitest'
import type { Diagnostic } from 'vscode-languageserver-protocol'
import { groupProblems } from './problems'

function diagnostic(
  severity: 1 | 2 | 3 | 4,
  line: number,
  message: string,
  extra: Partial<Diagnostic> = {}
): Diagnostic {
  return {
    severity,
    message,
    range: { start: { line, character: 2 }, end: { line, character: 4 } },
    ...extra
  }
}

const problems = new Map<string, Diagnostic[]>([
  ['RP/textures/flipbook.json', [diagnostic(2, 0, 'Unused texture')]],
  [
    'BP/entities/zombie.json',
    [
      diagnostic(2, 9, 'Deprecated component'),
      diagnostic(1, 3, 'Unknown event', { source: 'salp', code: 'std/schema/invalid-value' }),
      diagnostic(3, 1, 'Consider a description')
    ]
  ],
  ['BP/functions/main.mcfunction', [diagnostic(4, 0, 'Hint only')]]
])

describe('groupProblems', () => {
  it('lists files with errors first, then sorts items by severity and position', () => {
    const groups = groupProblems(problems)
    expect(groups.map(group => group.path)).toEqual([
      'BP/entities/zombie.json',
      'BP/functions/main.mcfunction',
      'RP/textures/flipbook.json'
    ])
    expect(groups[0]).toMatchObject({ name: 'zombie.json', directory: 'BP/entities', errors: 1 })
    expect(
      groups[0]!.items.map(item => [item.severity, item.line, item.column, item.source])
    ).toEqual([
      [1, 4, 3, 'salp · std/schema/invalid-value'],
      [2, 10, 3, undefined],
      [3, 2, 3, undefined]
    ])
  })

  it('filters by message, source or path', () => {
    expect(
      groupProblems(problems, { text: 'schema/invalid' }).flatMap(group =>
        group.items.map(item => item.message)
      )
    ).toEqual(['Unknown event'])
    expect(groupProblems(problems, { text: 'functions/' }).map(group => group.path)).toEqual([
      'BP/functions/main.mcfunction'
    ])
  })

  it('hides toggled-off severities, treating hints as infos', () => {
    expect(
      groupProblems(problems, { hidden: new Set([2, 3]) }).flatMap(group =>
        group.items.map(item => item.message)
      )
    ).toEqual(['Unknown event'])
    expect(
      groupProblems(problems, { hidden: new Set([1]) }).map(group => group.items.length)
    ).toEqual([2, 1, 1])
  })
})

describe('stale Minecraft findings', () => {
  const stale = new Map([
    [
      'BP/blocks/old.json',
      [{ ...diagnostic(1, 0, 'Fixed already'), provider: 'minecraft' as const, stale: true }]
    ],
    [
      'BP/blocks/mixed.json',
      [
        { ...diagnostic(1, 0, 'Earlier error'), provider: 'minecraft' as const, stale: true },
        { ...diagnostic(2, 5, 'Current warning'), provider: 'minecraft' as const }
      ]
    ]
  ])
  it('lists stale findings last without counting them as errors', () => {
    const groups = groupProblems(stale)
    const mixed = groups.find(group => group.path === 'BP/blocks/mixed.json')!
    expect(mixed.items.map(item => [item.message, item.stale])).toEqual([
      ['Current warning', false],
      ['Earlier error', true]
    ])
    expect(mixed).toMatchObject({ errors: 0, warnings: 1 })
    expect(groups.find(group => group.path === 'BP/blocks/old.json')).toMatchObject({
      errors: 0,
      warnings: 0
    })
  })
})
