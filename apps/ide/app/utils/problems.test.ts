import { describe, expect, it } from 'vitest'
import type { Diagnostic } from 'vscode-languageserver-protocol'
import {
  groupProblems,
  problemRows,
  sameTallies,
  summarizeProblemPaths,
  tallyProblems
} from './problems'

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
  it('keeps stale findings out of explorer badges', () => {
    const summary = summarizeProblemPaths(stale)
    expect(summary.get('BP/blocks/old.json')).toBeUndefined()
    expect(summary.get('BP/blocks/mixed.json')).toEqual({ severity: 2, count: 1 })
  })
})

describe('summarizeProblemPaths', () => {
  it('summarizes errors and warnings per file and ancestor folder', () => {
    const summary = summarizeProblemPaths(problems)
    expect(summary.get('BP/entities/zombie.json')).toEqual({ severity: 1, count: 2 })
    expect(summary.get('BP/entities')).toEqual({ severity: 1, count: 2 })
    expect(summary.get('BP')).toEqual({ severity: 1, count: 2 })
    expect(summary.get('RP/textures')).toEqual({ severity: 2, count: 1 })
    // Infos and hints do not decorate the explorer.
    expect(summary.get('BP/functions/main.mcfunction')).toBeUndefined()
    expect(summary.get('BP/functions')).toBeUndefined()
  })
  it('tells whether a file has more or fewer problems', () => {
    const one = diagnostic(1, 0, 'a')
    const of = (...files: [string, ReturnType<typeof diagnostic>[]][]) => new Map(files)
    const before = of(['a.json', [one]])
    expect(sameTallies(before, of(['a.json', [diagnostic(1, 7, 'moved')]]))).toBe(true)
    expect(sameTallies(before, of(['a.json', [diagnostic(2, 0, 'a')]]))).toBe(false)
    expect(sameTallies(before, of(['a.json', [one, one]]))).toBe(false)
    expect(sameTallies(before, of(['b.json', [one]]))).toBe(false)
    expect(sameTallies(before, of(['a.json', [one]], ['b.json', [one]]))).toBe(false)
    expect(sameTallies(before, of())).toBe(false)
  })
})

describe('tallyProblems', () => {
  it('counts current diagnostics by severity and reuses the tally per array identity', () => {
    const diagnostics = [
      diagnostic(1, 0, 'e'),
      diagnostic(2, 1, 'w'),
      diagnostic(3, 2, 'i'),
      { ...diagnostic(1, 3, 'old'), stale: true }
    ]
    const tally = tallyProblems(diagnostics)
    expect(tally).toEqual({ errors: 1, warnings: 1, infos: 1 })
    expect(tallyProblems(diagnostics)).toBe(tally)
    expect(tallyProblems([...diagnostics])).not.toBe(tally)
  })

  it('summarizes a very large single-file list without spreading it into arguments', () => {
    const many = Array.from({ length: 300_000 }, (_, index) =>
      diagnostic(index % 2 ? 1 : 2, index, 'm')
    )
    expect(summarizeProblemPaths(new Map([['BP/huge.json', many]])).get('BP')).toEqual({
      severity: 1,
      count: 300_000
    })
  })
})

describe('problemRows', () => {
  it('emits a header per file and items only for expanded files', () => {
    const groups = groupProblems(
      new Map([
        ['BP/a.json', [diagnostic(1, 0, 'a1'), diagnostic(2, 1, 'a2')]],
        ['BP/b.json', [diagnostic(1, 0, 'b1')]]
      ])
    )
    expect(problemRows(groups, new Set()).map(row => row.key)).toEqual([
      'group:BP/a.json',
      'item:BP/a.json:0',
      'item:BP/a.json:1',
      'group:BP/b.json',
      'item:BP/b.json:0'
    ])
    const collapsed = problemRows(groups, new Set(['BP/a.json']))
    expect(collapsed.map(row => row.key)).toEqual([
      'group:BP/a.json',
      'group:BP/b.json',
      'item:BP/b.json:0'
    ])
    expect(collapsed[0]).toMatchObject({ kind: 'group', collapsed: true })
  })
})
