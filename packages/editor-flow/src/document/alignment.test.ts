import { SELECTED } from '@salplabs/catena/graph'
import { EditorDocument } from '@salplabs/pegea/document'
import { expect, it } from 'vite-plus/test'
import { align } from './alignment'
import { FlowDocument } from './flowDocument'

function open(source: object) {
  const flow = new FlowDocument(new EditorDocument(JSON.stringify(source)))
  const place = (name: string, x: number, y: number) => {
    const node = flow.cardOf(name, false)
    flow.graph.moveNode(node, x, y)
    flow.graph.setFlag(node, SELECTED, true)
    return node
  }
  const at = (node: number) => [...flow.graph.box.subarray(node * 4, node * 4 + 2)]
  return { flow, place, at }
}

it('aligns and distributes the selected cards', () => {
  const { flow, place, at } = open({ events: { a: {}, b: {}, c: {} } })
  const [a, b, c] = [place('a', 0, 0), place('b', 40, 100), place('c', 90, 600)]
  expect(align(flow, 'left')).toBe(true)
  expect([at(a)[0], at(b)[0], at(c)[0]]).toEqual([0, 0, 0])
  expect(align(flow, 'distribute-vertical')).toBe(true)
  expect(at(b)[1]).toBe(300)
  flow.graph.setFlag(c, SELECTED, false)
  expect(align(flow, 'distribute-vertical')).toBe(false)
})

it('puts the components of a large frame side by side', () => {
  const components = Object.fromEntries(
    Array.from({ length: 40 }, (_, index) => [`c${index}`, { value: index }])
  )
  const { flow } = open({ components })
  const { graph } = flow
  const [frame] = [graph.order[0]!]
  const lefts = new Set<number>()
  for (let at = 1; at < graph.nodeCount; at++) lefts.add(graph.box[graph.order[at]! * 4]!)
  expect(lefts.size).toBeGreaterThan(1)
  expect(graph.box[frame * 4 + 3]).toBeLessThan(1500)
})
