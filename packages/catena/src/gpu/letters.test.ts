import { beforeEach, expect, it } from 'vite-plus/test'
import { Graph, SLOT_BITS } from '../graph'
import { Letters } from './letters'
import { GLYPH } from './shader'

/** Every character is its own glyph. */
const glyphs = {
  advances: new Float32Array(256).fill(6),
  width: 0,
  layout(text: string, _weight: number, _width: number, into: Int32Array) {
    for (let at = 0; at < text.length; at++) into[at] = text.charCodeAt(at)
    this.width = text.length * 6
    return text.length
  }
}

/** The only text of each node. */
let labels: string[] = []
/** Rows whose texts were asked for. */
let read: number[] = []
beforeEach(() => {
  labels = []
  read = []
})
const open = (graph: Graph) =>
  new Letters(graph, {
    label: row => {
      read.push(row)
      return labels[graph.nodeOfRow(row)]!
    },
    detail: () => ''
  })

function write(graph: Graph, node: number, label: string) {
  graph.setRowCount(node, 1)
  labels[node] = label
  graph.rewrite(node)
  graph.sizeNode(node, 200, 40)
}

/** What a call to draw everything shows: texts by node, wherever they are in memory. */
function shown({ data }: Letters): Record<number, string> {
  const texts: Record<number, string> = {}
  for (let at = 0; at < data.length; at += GLYPH) {
    if (!data[at + 2]) continue
    const node = data[at]! & ((1 << SLOT_BITS) - 1)
    texts[node] = (texts[node] ?? '') + String.fromCharCode(data[at + 2]!)
  }
  return texts
}

it('keeps the text of other nodes when a node goes away', () => {
  const graph = new Graph()
  const changes = graph.watch()
  const letters = open(graph)
  const update = () => {
    letters.change(changes.contents)
    letters.layout(graph.order, graph.nodeCount, glyphs)
    changes.clear()
  }
  const title = graph.addNode(1)
  const card = graph.addNode(1)
  write(graph, title, 'demo:baby')
  write(graph, card, 'minecraft:scale')
  update()
  expect(shown(letters)).toEqual({ [title]: 'demo:baby', [card]: 'minecraft:scale' })

  graph.removeNode(card)
  update()
  expect(shown(letters)).toEqual({ [title]: 'demo:baby' })
})

it('leaves nothing behind when a text needs more room, and uploads only what changed', () => {
  const graph = new Graph()
  const changes = graph.watch()
  const letters = open(graph)
  const nodes = Array.from({ length: 200 }, () => graph.addNode(1))
  for (const node of nodes) write(graph, node, 'a short name')
  letters.change(changes.contents)
  letters.layout(graph.order, graph.nodeCount, glyphs)
  changes.clear()
  letters.changed.length = 0

  const long = 'a name that is much longer than before'.repeat(4)
  write(graph, nodes[0]!, long)
  letters.change(changes.contents)
  letters.layout(graph.order, graph.nodeCount, glyphs)
  const texts = shown(letters)
  expect(texts[nodes[0]!]).toBe(long)
  expect(Object.keys(texts)).toHaveLength(nodes.length)
  let uploaded = 0
  for (let at = 0; at < letters.changed.length; at += 2)
    uploaded += letters.changed[at + 1]! - letters.changed[at]!
  expect(uploaded).toBe('a short name'.length + long.length)
})

it('lays out a text when it becomes visible, and again after it changed', () => {
  const graph = new Graph()
  const changes = graph.watch()
  const letters = open(graph)
  const [near, far] = [graph.addNode(1), graph.addNode(1)]
  write(graph, near, 'near')
  write(graph, far, 'far')
  letters.change(changes.contents)
  changes.clear()
  letters.layout(Int32Array.of(near), 1, glyphs)
  expect(shown(letters)).toEqual({ [near]: 'near' })
  expect(read).toEqual([graph.firstRow[near]])
  letters.layout(Int32Array.of(near, far), 2, glyphs)
  expect(shown(letters)).toEqual({ [near]: 'near', [far]: 'far' })
  write(graph, far, 'gone')
  letters.change(changes.contents)
  letters.layout(Int32Array.of(far), 1, glyphs)
  expect(shown(letters)).toEqual({ [near]: 'near', [far]: 'gone' })
})

it('reserves only the glyphs returned by layout and keeps the slot on clipped edits', () => {
  const graph = new Graph()
  const changes = graph.watch()
  const letters = open(graph)
  const clipped = {
    ...glyphs,
    layout(text: string, weight: number, width: number, into: Int32Array) {
      return glyphs.layout.call(this, text.slice(0, 8), weight, width, into)
    }
  }
  for (let i = 0; i < 128; i++) write(graph, graph.addNode(1), 'a'.repeat(250))
  const initial = letters.data
  letters.change(changes.contents)
  letters.layout(graph.order, graph.nodeCount, clipped)
  expect(letters.data).toBe(initial)
  changes.clear()
  letters.changed.length = 0

  const node = graph.order[1]!
  const first = letters.first[node]!
  write(graph, node, 'b'.repeat(500))
  letters.change(changes.contents)
  letters.layout(graph.order, graph.nodeCount, clipped)
  expect(letters.first[node]).toBe(first)
  expect(letters.changed).toEqual([first, first + 8])
  expect(shown(letters)[node]).toBe('bbbbbbbb')
  changes.clear()
  letters.changed.length = 0

  write(graph, node, '')
  letters.change(changes.contents)
  letters.layout(graph.order, graph.nodeCount, clipped)
  expect(letters.changed).toEqual([first, first + 8])
  expect(shown(letters)[node]).toBeUndefined()
  expect(shown(letters)[graph.order[2]!]).toBe('aaaaaaaa')
})
