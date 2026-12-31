import { FRAME, Graph, NONE } from '@salplabs/catena/graph'
import { expect, it } from 'vite-plus/test'
import { Room } from './room'

function layout(gap: number) {
  const graph = new Graph()
  const room = new Room(graph, gap, (node, y) => graph.moveNode(node, graph.box[node * 4]!, y))
  function card(x: number, y: number, width: number, height: number, flags = 0, parent = NONE) {
    const node = graph.addNode(1, flags, parent)
    graph.sizeNode(node, width, height)
    graph.moveNode(node, x, y)
    return node
  }
  function resize(node: number, height: number) {
    const before = graph.box[node * 4 + 3]!
    graph.sizeNode(node, graph.box[node * 4 + 2]!, height)
    room.note(node, before)
    room.settle()
  }
  return { card, resize, graph, top: (node: number) => graph.box[node * 4 + 1]! }
}

it('keeps a tall neighbour in play after shorter cards clear the gap', () => {
  const { card, resize, graph, top } = layout(5)
  const first = card(0, 0, 20, 10)
  const short = card(0, 15, 10, 5)
  const tall = card(10, 15, 10, 40, FRAME)
  const child = card(10, 20, 10, 10, 0, tall)
  const next = card(0, 25, 10, 5)
  const clear = card(0, 45, 10, 5)
  const last = card(10, 60, 10, 5)
  const cards = [short, tall, child, next, clear, last]
  resize(first, 20)
  expect(cards.map(top)).toEqual([25, 25, 20, 35, 45, 70])
  graph.moveNode(next, 1, 35)
  resize(first, 10)
  expect(cards.map(top)).toEqual([15, 15, 20, 35, 45, 60])
})

it('uses the rounded graph position for the next push', () => {
  const { card, resize, top } = layout(0)
  const y = 2 ** 24
  const first = card(0, y, 10, 2)
  const second = card(0, y + 2, 10, 2)
  const third = card(0, y + 4, 10, 2)
  resize(first, 3)
  expect(top(second)).toBe(y + 4)
  expect(top(third)).toBe(y + 6)
})
