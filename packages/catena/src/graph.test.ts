import { expect, it } from 'vite-plus/test'
import { neighbour, nodeAt, nodesIn, pinAt, Visible, wireAt, wireReach } from './geometry'
import { Scene } from './scene'
import {
  Changes,
  COLLAPSED,
  FRAME,
  Graph,
  HIDDEN,
  heightOf,
  isRight,
  kindOf,
  leftPin,
  LEFT_WIRED,
  MOST_WIRES_SHOWN,
  NONE,
  rightPin,
  RIGHT_WIRED,
  rowBits,
  SELECTED
} from './graph'

function addCard(graph: Graph, rows: number, x = 0, y = 0): number {
  const node = graph.addNode(1)
  graph.setRowCount(node, rows)
  for (let index = 0; index < rows; index++)
    graph.setRow(graph.firstRow[node]! + index, rowBits(1, 2))
  graph.sizeNode(node, 200, heightOf(rows))
  graph.moveNode(node, x, y)
  return node
}
const left = (graph: Graph, node: number, row = 0) => leftPin(graph.firstRow[node]! + row)
const right = (graph: Graph, node: number, row = 0) => rightPin(graph.firstRow[node]! + row)

it('keeps wires at their rows when a node gets more rows than it had room for', () => {
  const graph = new Graph()
  const a = addCard(graph, 2)
  const b = addCard(graph, 2)
  const wire = graph.connect(right(graph, a, 1), left(graph, b), 3)
  const other = graph.connect(right(graph, b), left(graph, a, 1), 4)
  graph.setRowCount(a, 9)
  expect(graph.wireFrom(wire)).toBe(right(graph, a, 1))
  expect(graph.wireTo(other)).toBe(left(graph, a, 1))
  expect(graph.wireStyle(wire)).toBe(3)
  expect(graph.findWire(right(graph, a, 1), left(graph, b))).toBe(wire)
  graph.setRowCount(a, 1)
  expect(graph.wireCount).toBe(0)
})

it('puts frames below everything else', () => {
  const graph = new Graph()
  const card = addCard(graph, 1)
  const frame = graph.addNode(2, FRAME)
  graph.sizeNode(frame, 400, 400)
  expect([...graph.order.subarray(0, graph.nodeCount)]).toEqual([frame, card])
  expect(nodeAt(graph, 10, 10)).toBe(card)
  expect(nodeAt(graph, 10, 300)).toBe(frame)
  graph.setFlag(card, HIDDEN, true)
  expect(nodeAt(graph, 10, 10)).toBe(frame)
})

it('finds pins, wires and nodes at a point', () => {
  const graph = new Graph()
  const a = addCard(graph, 3)
  const b = addCard(graph, 3, 500, 200)
  const wire = graph.connect(right(graph, a, 2), left(graph, b, 1))
  expect(pinAt(graph, 203, graph.pinY(right(graph, a, 2)), 8)).toBe(right(graph, a, 2))
  expect(pinAt(graph, 100, 40, 8)).toBe(NONE)
  const y = (graph.pinY(right(graph, a, 2)) + graph.pinY(left(graph, b, 1))) / 2
  expect(wireAt(new Scene(graph), 350, y, 4)).toBe(wire)
  expect(wireAt(new Scene(graph), 350, y + 60, 4)).toBe(NONE)
  const found = new Visible()
  expect(nodesIn(graph, 450, 0, 600, 600, found)).toBe(1)
  expect(found.data[0]).toBe(b)
})

it('stays consistent through random edits', () => {
  let seed = 7
  const random = (limit: number) => {
    seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff
    return (seed >>> 8) % limit
  }
  const graph = new Graph()
  const nodes: number[] = []
  const wires = new Map<number, [number, number, number, number]>()
  const dropWiresOf = (node: number, from: number) => {
    for (const [wire, [a, i, b, j]] of wires)
      if ((a === node && i >= from) || (b === node && j >= from)) wires.delete(wire)
  }
  for (let step = 0; step < 6000; step++) {
    const action = random(10)
    const node = nodes[random(nodes.length || 1)]
    if (action < 3 || node === undefined) nodes.push(addCard(graph, 1 + random(12)))
    else if (action < 4) {
      dropWiresOf(node, 0)
      graph.removeNode(node)
      nodes.splice(nodes.indexOf(node), 1)
    } else if (action < 6) {
      const rows = 1 + random(20)
      dropWiresOf(node, rows)
      graph.setRowCount(node, rows)
    } else if (action < 9) {
      const other = nodes[random(nodes.length)]!
      const i = random(graph.rowCount[node]!)
      const j = random(graph.rowCount[other]!)
      wires.set(graph.connect(right(graph, node, i), left(graph, other, j)), [node, i, other, j])
    } else {
      const wire = [...wires.keys()][random(wires.size || 1)]
      if (wire === undefined) continue
      wires.delete(wire)
      graph.disconnect(wire)
    }
  }
  expect(graph.nodeCount).toBe(nodes.length)
  expect(graph.wireCount).toBe(wires.size)
  for (const [wire, [a, i, b, j]] of wires) {
    expect(graph.wireFrom(wire)).toBe(right(graph, a, i))
    expect(graph.wireTo(wire)).toBe(left(graph, b, j))
  }
  // Every wire is in the lists of both pins, and pins know whether they have one.
  let ends = 0
  for (const node of nodes)
    for (let row = 0; row < graph.rowCount[node]!; row++)
      for (const pin of [left(graph, node, row), right(graph, node, row)]) {
        let count = 0
        const end = isRight(pin) ? 0 : 1
        for (
          let wire = graph.firstWire[pin]!;
          wire !== NONE;
          wire = graph.nextWire[wire * 2 + end]!
        )
          count++
        ends += count
        const flag = isRight(pin) ? RIGHT_WIRED : LEFT_WIRED
        expect((graph.row[(pin >> 1) * 2 + 1]! & flag) !== 0).toBe(count > 0)
      }
  expect(ends).toBe(wires.size * 2)
})

it('reports every change once', () => {
  const graph = new Graph()
  const node = addCard(graph, 1)
  const changes = graph.watch()
  changes.clear()
  graph.moveNode(node, 5, 5)
  graph.setFlag(node, SELECTED, true)
  expect(changes.nodes.count).toBe(1)
  expect(changes.contents.count).toBe(0)
  changes.clear()
  graph.moveNode(node, 5, 5)
  expect(changes.isEmpty).toBe(true)
})

it('finds the next card in a direction', () => {
  const graph = new Graph()
  const [a, b, c] = [addCard(graph, 1), addCard(graph, 1, 400, 20), addCard(graph, 1, 300, 500)]
  expect(neighbour(graph, a, 'right')).toBe(b)
  expect(neighbour(graph, a, 'down')).toBe(c)
  expect(neighbour(graph, a, 'left')).toBe(NONE)
})

it('gives a card another kind and a wire another style without changing anything else', () => {
  const graph = new Graph()
  const a = addCard(graph, 1)
  const wire = graph.connect(right(graph, a), left(graph, a), 1)
  graph.setFlag(a, SELECTED, true)
  graph.setKind(a, 9)
  graph.setWireStyle(wire, 2)
  expect(kindOf(graph.look[a * 2]!)).toBe(9)
  expect(graph.hasFlag(a, SELECTED)).toBe(true)
  expect([graph.wireFrom(wire), graph.wireStyle(wire)]).toEqual([right(graph, a), 2])
})

it('keeps crossing wires and reuses the draw list until the viewport or geometry leaves it', () => {
  const graph = new Graph()
  const a = addCard(graph, 1, -900, -400)
  const b = addCard(graph, 1, 1200, 900)
  const wire = graph.connect(right(graph, a), left(graph, b), 3)
  for (let i = 0; i < 200; i++) {
    const node = addCard(graph, 5, 2000, 2000 + i * 120)
    graph.connect(right(graph, node), left(graph, b))
  }
  const scene = new Scene(graph)
  scene.width = scene.height = 500
  const changes = graph.watch()
  const list = new Visible()
  expect(list.update(scene, changes)).toBe(true)
  expect(list.count).toBe(0)
  expect([...list.data.subarray(0, list.end)]).toEqual([graph.wire[0], graph.wire[1], wire])
  changes.clear()
  scene.x += 50
  expect(list.update(scene, changes)).toBe(false)
  graph.setWireStyle(wire, 5)
  expect(list.update(scene, changes)).toBe(true)
  expect(list.data[0]).toBe(graph.wire[0])
  changes.clear()
  graph.moveNode(a, 2000, 2000)
  expect(list.update(scene, changes)).toBe(true)
  expect(list.end).toBe(0)
  changes.clear()
  scene.x = scene.y = 2000
  expect(list.update(scene, changes)).toBe(true)
  expect(list.count).toBeGreaterThan(1)
})

it('tracks the exact pin rows without invalidating labels, including vacated rows', () => {
  const graph = new Graph()
  const a = addCard(graph, 3)
  const b = addCard(graph, 5)
  const changes = graph.watch()
  const first = graph.firstRow[a]!
  const revision = graph.revision
  const wire = graph.connect(right(graph, a), left(graph, b))
  expect(changes.rows.count).toBe(2)
  expect(changes.contents.count).toBe(0)
  expect(graph.revision).toBe(revision)
  changes.clear()
  graph.rewrite(b)
  expect(changes.rows.count).toBe(0)
  expect(changes.contents.count).toBe(1)
  changes.clear()
  graph.setRowCount(a, 12)
  expect(changes.rows.has(first)).toBe(true)
  expect(changes.rows.has(graph.firstRow[a]!)).toBe(true)
  expect(graph.row[first * 2 + 1]).toBe(0)
  expect(graph.wireFrom(wire)).toBe(right(graph, a))
})

it('spends the viewport margin once per group move and never misses an entering node', () => {
  const graph = new Graph()
  const scene = new Scene(graph)
  scene.width = scene.height = 500
  const nodes = Array.from({ length: 500 }, () => addCard(graph, 1, 630, 20))
  const changes = graph.watch()
  const list = new Visible()
  list.update(scene, changes)
  expect(list.count).toBe(0)
  changes.clear()
  for (const node of nodes) graph.moveNode(node, 570, 20)
  expect(list.update(scene, changes)).toBe(false)
  changes.clear()
  graph.moveNode(nodes[0]!, 530, 20)
  graph.moveNode(nodes[0]!, 490, 20)
  expect(list.update(scene, changes)).toBe(true)
  expect([...list.data.subarray(0, list.count)]).toContain(nodes[0])
})

it('keeps a collapsed hub busy across row relocation until only eight wires remain', () => {
  const graph = new Graph()
  const frame = graph.addNode(0, FRAME)
  graph.sizeNode(frame, 200, 80)
  graph.moveNode(frame, 50, 50)
  const hub = addCard(graph, 1, 2000, 0)
  graph.setParent(hub, frame)
  graph.setFlag(hub, HIDDEN, true)
  const from = addCard(graph, 1, 2600, 0)
  const wires = Array.from({ length: 1024 }, () =>
    graph.connect(right(graph, from), left(graph, hub))
  )
  const scene = new Scene(graph)
  scene.width = scene.height = 400
  const changes = graph.watch()
  const list = new Visible()
  list.update(scene, changes)
  expect(list.end - list.count).toBe(3 * wires.length)
  changes.clear()
  graph.setRowCount(hub, 9)
  expect(graph.isBusy(wires[0]!)).toBe(true)
  expect(list.update(scene, changes)).toBe(true)
  expect(list.data[list.count + 1]).toBe(left(graph, hub))
  while (wires.length > 9) graph.disconnect(wires.pop()!)
  expect(graph.isBusy(wires[0]!)).toBe(true)
  graph.disconnect(wires.pop()!)
  expect(graph.isBusy(wires[0]!)).toBe(false)
  changes.clear()
  graph.setFlag(hub, HIDDEN, false)
  expect(list.update(scene, changes)).toBe(true)
  expect(list.end).toBe(list.count)
})

it('matches fresh wire scans before paint, after slot reuse and outside the previous view', () => {
  const graph = new Graph()
  const a = addCard(graph, 1)
  const b = addCard(graph, 1, 400)
  const c = addCard(graph, 1, 1400)
  const d = addCard(graph, 1, 1800)
  const scene = new Scene(graph)
  scene.width = scene.height = 600
  const changes = graph.watch()
  const list = scene.visible
  const verify = () => {
    const fresh = new Scene(graph)
    fresh.width = fresh.height = 600
    const y = graph.pinY(right(graph, a))
    for (const x of [300, 1700]) expect(wireAt(scene, x, y, 4)).toBe(wireAt(fresh, x, y, 4))
    list.update(scene, changes)
    changes.clear()
    fresh.visible.update(fresh, new Changes())
    expect(list.data.slice(0, list.end)).toEqual(fresh.visible.data.slice(0, fresh.visible.end))
    for (const x of [300, 1700]) expect(wireAt(scene, x, y, 4)).toBe(wireAt(fresh, x, y, 4))
  }
  verify()
  const first = graph.connect(right(graph, a), left(graph, b))
  verify()
  graph.connect(right(graph, c), left(graph, d))
  graph.connect(right(graph, a), left(graph, c))
  verify()
  graph.disconnect(first)
  verify()
  expect(graph.connect(right(graph, b), left(graph, a))).toBe(first)
  verify()
})

it('grows each family of columns in one store without aliasing tags or geometry', () => {
  const graph = new Graph()
  const hub = addCard(graph, 1)
  for (let n = 1; n < 650; n++) {
    const node = addCard(graph, 3, n + 0.5, -n)
    graph.tag[node] = n
    graph.rowTag[graph.firstRow[node]!] = n * 3
    const wire = graph.connect(right(graph, node), left(graph, hub))
    graph.wireTag[wire] = n * 7
  }
  expect(graph.box.buffer).toBe(graph.order.buffer)
  expect(graph.row.buffer).toBe(graph.firstWire.buffer)
  expect(graph.wire.buffer).toBe(graph.wireTag.buffer)
  for (let n = 1; n < 650; n++) {
    expect(graph.box[n * 4]).toBe(n + 0.5)
    expect(graph.tag[n]).toBe(n)
    expect(graph.rowTag[graph.firstRow[n]!]).toBe(n * 3)
    expect(graph.wireTag[n - 1]).toBe(n * 7)
  }
})

it('matches full node and pin hits across a pending move and a raised card', () => {
  const graph = new Graph()
  const a = addCard(graph, 1)
  const b = addCard(graph, 1, 1500)
  const scene = new Scene(graph)
  scene.width = scene.height = 500
  const list = scene.visible
  const changes = graph.watch()
  const check = () => {
    for (const x of [-1, 0, 100, 200, 201, 1500]) {
      expect(nodeAt(graph, x, 12, list)).toBe(nodeAt(graph, x, 12))
      expect(pinAt(graph, x, 12, 8, list)).toBe(pinAt(graph, x, 12, 8))
    }
    list.update(scene, changes)
    changes.clear()
  }
  check()
  check()
  graph.moveNode(b, 0, 0)
  check()
  graph.raise(a)
  check()
  check()
})

it('keeps the same physical grid across scale thresholds and fractional densities', () => {
  const scene = new Scene(new Graph())
  for (const scale of [0.05, 0.0625, 0.1, 0.12499, 0.125, 0.25, 0.499, 0.5, 1, 3]) {
    scene.scale = scale
    for (const density of [1, 1.25, 2]) {
      const expected = 20 * 2 ** Math.max(0, Math.ceil(Math.log2(0.5 / scale))) * scale * density
      expect(scene.gridStep(density)).toBe(expected)
    }
  }
})

/** Whether any of many points of a wire is in a rectangle. */
function isDrawnIn(
  [x0, y0, x1, y1]: [number, number, number, number],
  [left, top]: [number, number],
  [right, bottom]: [number, number]
): boolean {
  const reach = wireReach(x1 - x0, y1 - y0)
  for (let step = 0; step <= 2000; step++) {
    const t = step / 2000
    const s = 1 - t
    const b1 = 3 * s * s * t
    const b2 = 3 * s * t * t
    const x = s * s * s * x0 + b1 * (x0 + reach) + b2 * (x1 - reach) + t * t * t * x1
    const y = (s * s * s + b1) * y0 + (b2 + t * t * t) * y1
    if (x >= left && x <= right && y >= top && y <= bottom) return true
  }
  return false
}

it('culls wires against both endpoints without dropping curves on fractional edges', () => {
  const graph = new Graph()
  const scene = new Scene(graph)
  scene.width = 480
  scene.height = 320
  const cards = []
  for (let n = 0; n < 128; n++)
    cards.push(addCard(graph, 2, (n % 16) * 170.25 - 1300, Math.floor(n / 16) * 200.5 - 500))
  for (let n = 0; n < cards.length; n++)
    graph.connect(right(graph, cards[n]!, n % 2), left(graph, cards[(n * 17 + 3) % 128]!))
  let listed = 0
  let drawn = 0
  for (const zoom of [0.05, 0.425, 1, 2.75]) {
    scene.scale = zoom
    for (let step = -2; step <= 2; step++) {
      scene.x = step * 275.75
      scene.y = -step * 111.125
      const list = scene.visible
      list.update(scene, new Changes())
      const got = []
      for (let i = list.count + 2; i < list.end; i += 3) got.push(list.data[i])
      const expected = []
      for (let i = 0; i < graph.wireEnd; i++) {
        const a = graph.wireFrom(i)
        const b = graph.wireTo(i)
        if (
          isDrawnIn(
            [graph.pinX(a), graph.pinY(a), graph.pinX(b), graph.pinY(b)],
            [scene.x - 120 / zoom, scene.y - 120 / zoom],
            [scene.x + (scene.width + 120) / zoom, scene.y + (scene.height + 120) / zoom]
          )
        )
          expected.push(i)
      }
      expect(got).toEqual(expect.arrayContaining(expected))
      listed += got.length
      drawn += expected.length
    }
  }
  // Bounds of a piece of a curve are only a bit larger than the piece.
  expect(listed).toBeLessThan(drawn * 1.05)
})

it('sizes the visible list for the viewport and grows it without losing cards or wires', () => {
  const graph = new Graph()
  const scene = new Scene(graph)
  scene.width = scene.height = 300
  for (let i = 0; i < 2048; i++) {
    const node = addCard(graph, 1, i * 500, 0)
    if (i) graph.connect(right(graph, node - 1), left(graph, node))
  }
  const list = scene.visible
  list.update(scene, new Changes())
  expect(list.data.length).toBeLessThan(128)
  scene.width = graph.nodeCount * 500
  list.update(scene, new Changes())
  expect(list.count).toBe(graph.nodeCount)
  expect(list.end).toBe(graph.nodeCount + graph.wireCount * 3)
  for (let i = 0; i < graph.nodeCount; i++) expect(list.data[i]).toBe(i)
  for (let i = 0; i < graph.wireCount; i++) expect(list.data[list.count + 3 * i + 2]).toBe(i)
})

it('ignores a wire entirely inside a collapsed frame before and after drawing', () => {
  const graph = new Graph()
  const frame = graph.addNode(0, FRAME | COLLAPSED)
  graph.sizeNode(frame, 200, 80)
  const a = addCard(graph, 1)
  const b = addCard(graph, 1)
  for (const card of [a, b]) {
    graph.setParent(card, frame)
    graph.setFlag(card, HIDDEN, true)
  }
  const from = right(graph, a)
  graph.connect(from, left(graph, b))
  const scene = new Scene(graph)
  scene.width = scene.height = 400
  const changes = graph.watch()
  const hit = () => wireAt(scene, 100, graph.pinY(from), 4)
  expect(hit()).toBe(NONE)
  scene.visible.update(scene, changes)
  changes.clear()
  expect(hit()).toBe(NONE)
})

it('keeps incoming order and dirty ranges when unlinking and reusing slots across hubs', () => {
  const graph = new Graph()
  const hub = addCard(graph, 1)
  const other = addCard(graph, 1)
  const sources = addCard(graph, 160)
  const wires = Array.from({ length: 160 }, (_, i) =>
    graph.connect(right(graph, sources, i), left(graph, hub))
  ).reverse()
  const incoming = (node: number) => {
    const list: number[] = []
    let wire = graph.firstWire[left(graph, node)]!
    while (wire !== NONE) {
      if (list.length >= graph.wireCount) throw new Error('Cycle in incoming wires')
      list.push(wire)
      wire = graph.nextWire[wire * 2 + 1]!
    }
    return list
  }
  graph.setRowCount(hub, 9)
  const changes = graph.watch()
  const moved: number[] = []
  while (wires.length) {
    const index = wires.length % 3 === 0 ? 0 : wires.length >> 1
    const wire = wires.splice(index, 1)[0]!
    changes.clear()
    graph.disconnect(wire)
    expect(changes.firstWire).toBe(wire)
    expect(changes.rows.has(graph.firstRow[sources]! + wire)).toBe(true)
    expect(incoming(hub)).toEqual(wires)
    if (wires.length) expect(graph.isBusy(wires[0]!)).toBe(wires.length > MOST_WIRES_SHOWN)
    expect(graph.connect(right(graph, sources, wire), left(graph, other))).toBe(wire)
    moved.unshift(wire)
  }
  expect(incoming(other)).toEqual(moved)
  // Shrinking the source disconnects reused slots in row order, independent of incoming order.
  graph.setRowCount(sources, 10)
  const remaining = moved.filter(wire => wire < 10)
  expect(incoming(other)).toEqual(remaining)
  expect(graph.wireCount).toBe(10)
  graph.removeNode(other)
  expect(graph.wireCount).toBe(0)
  for (let row = 0; row < 10; row++) {
    expect(graph.firstWire[right(graph, sources, row)]).toBe(NONE)
    graph.connect(right(graph, sources, row), left(graph, hub))
  }
  expect(incoming(hub)).toEqual(remaining)
  graph.removeNode(sources)
  expect(incoming(hub)).toEqual([])
  expect(graph.wireCount).toBe(0)
  graph.unwatch(changes)
})
