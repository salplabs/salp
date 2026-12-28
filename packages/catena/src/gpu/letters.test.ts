import { expect, it } from 'vite-plus/test'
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

function write(graph: Graph, node: number, label: string) {
  graph.setRowCount(node, 1)
  graph.setRow(graph.firstRow[node]!, graph.strings.id(label), 0, 0)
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
  const letters = new Letters(graph)
  const update = () => {
    letters.layout(changes.contents, glyphs)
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
  const letters = new Letters(graph)
  const nodes = Array.from({ length: 200 }, () => graph.addNode(1))
  for (const node of nodes) write(graph, node, 'a short name')
  letters.layout(changes.contents, glyphs)
  changes.clear()
  letters.changed.length = 0

  const long = 'a name that is much longer than before'
  write(graph, nodes[0]!, long)
  letters.layout(changes.contents, glyphs)
  const texts = shown(letters)
  expect(texts[nodes[0]!]).toBe(long)
  expect(Object.keys(texts)).toHaveLength(nodes.length)
  let uploaded = 0
  for (let at = 0; at < letters.changed.length; at += 2)
    uploaded += letters.changed[at + 1]! - letters.changed[at]!
  expect(uploaded).toBe('a short name'.length + long.length)
})
