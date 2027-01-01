import { expect, it } from 'vitest'
import { groupProblems, problemRows, type ProblemDiagnostic } from './problems'

const problem = (message: string): ProblemDiagnostic => ({ severity: 2, message })
const groups = groupProblems(
  new Map([
    ['a.json', [problem('one'), problem('two')]],
    ['b:7', [problem('three')]],
    ['c.json', [problem('four'), problem('five'), problem('six')]]
  ])
)

it.each([[[]], [['a.json']], [['b:7', 'c.json']], [['a.json', 'b:7', 'c.json']]])(
  'finds every row by its number and its key when %j are collapsed',
  closed => {
    const rows = problemRows(groups, new Set(closed))
    const all = groups.flatMap(group => [
      group.name,
      ...(closed.includes(group.path) ? [] : group.items.map(item => item.message))
    ])
    const shown = Array.from({ length: rows.length }, (_, row) => rows.at(row)!)
    expect(shown.map(row => (row.kind === 'group' ? row.group.name : row.item.message))).toEqual(
      all
    )
    expect(shown.map(row => rows.rowOf(row.key))).toEqual(shown.map((_, row) => row))
    for (const [row, { kind }] of shown.entries()) {
      const { level, parent, position, siblings } = rows.placeOf(row)
      expect(level).toBe(kind === 'group' ? 1 : 2)
      const family = shown.flatMap((_, other) =>
        rows.placeOf(other).parent === parent ? [other] : []
      )
      expect(siblings).toBe(family.length)
      expect(family[position - 1]).toBe(row)
      if (parent >= 0) expect(shown[parent]).toMatchObject({ kind: 'group' })
    }
  }
)

it('knows no row outside the list, behind a collapsed file or without a problem', () => {
  const rows = problemRows(groups, new Set(['a.json']))
  expect([rows.at(-1), rows.at(rows.length)]).toEqual([undefined, undefined])
  for (const key of ['item:a.json:0', 'item:c.json:3', 'group:d.json', 'item:d.json:0'])
    expect(rows.rowOf(key)).toBe(-1)
  expect(problemRows([], new Set())).toMatchObject({ length: 0 })
})
