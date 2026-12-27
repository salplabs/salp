import { describe, expect, it } from 'vite-plus/test'
import { buildOutlinerRows } from './modelOutliner'
import type { EditableBone } from './geometryEditor'

const cube = {
  origin: [0, 0, 0] as [number, number, number],
  size: [1, 1, 1] as [number, number, number],
  uv: [0, 0] as [number, number]
}

function keys(bones: EditableBone[], expanded: string[], filter?: string) {
  return buildOutlinerRows(bones, { isExpanded: name => expanded.includes(name), filter }).map(
    row => `${row.depth}:${row.key}`
  )
}

describe('buildOutlinerRows', () => {
  const bones: EditableBone[] = [
    { name: 'leg', parent: 'body', cubes: [cube] },
    { name: 'body', cubes: [cube, cube], locators: { lead: { offset: [0, 0, 0] } } },
    { name: 'head', parent: 'body', cubes: [] },
    { name: 'orphan', parent: 'missing', cubes: [] }
  ]

  it('emits tree order with own elements before child bones', () => {
    expect(keys(bones, ['body', 'leg'])).toEqual([
      '0:bone:body',
      '1:cube:body:0',
      '1:cube:body:1',
      '1:locator:body:lead',
      '1:bone:leg',
      '2:cube:leg:0',
      '1:bone:head',
      '0:bone:orphan'
    ])
  })

  it('hides collapsed subtrees without promoting them to roots', () => {
    expect(keys(bones, [])).toEqual(['0:bone:body', '0:bone:orphan'])
  })

  it('keeps ancestors of filter matches and expands them', () => {
    expect(keys(bones, [], 'LEG')).toEqual(['0:bone:body', '1:bone:leg', '2:cube:leg:0'])
    expect(keys(bones, [], 'lead')).toEqual(['0:bone:body', '1:locator:body:lead'])
  })

  it('surfaces bones caught in parent cycles', () => {
    const cyclic: EditableBone[] = [
      { name: 'a', parent: 'b', cubes: [] },
      { name: 'b', parent: 'a', cubes: [] }
    ]
    expect(keys(cyclic, ['a', 'b'])).toEqual(['0:bone:a', '1:bone:b'])
  })

  it('reports whether a bone has anything to expand', () => {
    const rows = buildOutlinerRows(bones, { isExpanded: () => true })
    const head = rows.find(row => row.key === 'bone:head')
    const body = rows.find(row => row.key === 'bone:body')
    expect(head?.kind === 'bone' && head.hasChildren).toBe(false)
    expect(body?.kind === 'bone' && body.hasChildren).toBe(true)
  })
})
