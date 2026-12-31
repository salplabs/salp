import {
  Graph,
  heightOf,
  leftPin,
  MOST_ROWS,
  NONE,
  rightPin,
  rowBits,
  type Texts
} from '@salplabs/catena/graph'
import { displayDialogueText } from '../../../app/features/dialogue/model'
import type {
  DialogueSource,
  SceneChange,
  SceneItem
} from '../../../app/features/dialogue/runtime/dialogueSource'

const WIDTH = 248,
  STEP = WIDTH + 100
const plain = (text: string) => text.replace(/§./g, '').slice(0, 80)

/** Row owners, rather than tags, identify cards. Even invalid duplicate tags are selectable. */
export class DialogueGraph implements Texts {
  readonly graph = new Graph()
  readonly nodes = new Map<object, number>()
  readonly owners = new Map<number, object>()
  readonly missing = new Map<string, number>()
  private readonly bottom: number[] = []
  private readonly room = new Map<number, number>()
  constructor(readonly file: DialogueSource) {
    // Breadth first from roots, then any islands containing only cycles.
    const queue: SceneItem[] = []
    const enqueue = (item: SceneItem, column: number) => {
      if (this.nodes.has(item.row.id)) return
      this.write(item, column)
      queue.push(item)
    }
    for (const item of file.items)
      if (!item.index || !file.incoming.has(item.scene.scene_tag)) enqueue(item, 0)
    let at = 0
    for (const root of file.items) {
      if (at === queue.length) enqueue(root, 0)
      while (at < queue.length) {
        const item = queue[at++]!
        const column = this.column(item)
        for (const link of item.links) {
          const goal = file.first(link.target)
          if (goal) enqueue(goal, column + 1)
        }
      }
    }
    for (const item of file.items) this.wire(item)
  }
  private column(item: SceneItem) {
    return this.graph.box[this.nodes.get(item.row.id)! * 4]! / STEP
  }
  private size(node: number, count: number, column: number) {
    const graph = this.graph
    graph.setRowCount(node, count)
    const height = heightOf(count)
    graph.sizeNode(node, WIDTH, height)
    if ((this.room.get(node) ?? 0) >= height) return
    const top = this.bottom[column] ?? 0
    graph.moveNode(node, column * STEP, top)
    this.room.set(node, height + 20)
    this.bottom[column] = top + height + 54
  }
  private write(item: SceneItem, column: number) {
    const { graph } = this
    const { row, links } = item
    let node = this.nodes.get(row.id)
    if (node === undefined) {
      node = graph.addNode(0)
      this.nodes.set(row.id, node)
      this.owners.set(node, row.id)
    }
    graph.setKind(node, item.index === 0 ? 1 : 0)
    const count = Math.min(MOST_ROWS, 2 + links.length)
    this.size(node, count, column)
    const first = graph.firstRow[node]!
    graph.setRow(first, rowBits(1, 0))
    graph.setRow(first + 1, 0)
    for (let i = 2; i < count; i++) graph.setRow(first + i, rowBits(0, 1))
    graph.rewrite(node)
  }
  private itemOf(row: number) {
    return this.file.owners.get(this.owners.get(this.graph.nodeOfRow(row))!)
  }
  label(row: number): string {
    const item = this.itemOf(row)
    if (!item) {
      const node = this.graph.nodeOfRow(row)
      for (const [tag, other] of this.missing) if (other === node) return tag
      return ''
    }
    const { scene, links } = item
    const index = this.graph.indexOfRow(row)
    if (!index) return scene.scene_tag || 'Untitled scene'
    if (index === 1) return plain(displayDialogueText(scene.text, 'No dialogue text'))
    const { origin } = links[index - 2]!
    return typeof origin === 'number'
      ? plain(displayDialogueText(scene.buttons?.[origin]?.name, 'Choice ' + (origin + 1)))
      : origin
  }
  detail(row: number): string {
    const item = this.itemOf(row)
    if (!item) return 'Missing scene'
    const index = this.graph.indexOfRow(row)
    if (index) return index === 1 ? '' : item.links[index - 2]!.target
    const choices = item.scene.buttons?.length ?? 0
    return choices ? choices + ' choice' + (choices === 1 ? '' : 's') : ''
  }
  private absent(tag: string, column: number) {
    let node = this.missing.get(tag)
    if (node !== undefined) return node
    const g = this.graph
    node = g.addNode(2)
    this.missing.set(tag, node)
    this.size(node, 1, column)
    g.setRow(g.firstRow[node]!, rowBits(1, 0))
    return node
  }
  private wire(item: SceneItem) {
    const g = this.graph
    const node = this.nodes.get(item.row.id)!
    const first = g.firstRow[node]!
    if (g.rowCount[node] === MOST_ROWS) {
      const pin = rightPin(first + MOST_ROWS - 1)
      while (g.firstWire[pin] !== NONE) g.disconnect(g.firstWire[pin]!)
    }
    for (let i = 0; i < item.links.length; i++) {
      const target = item.links[i]!.target
      const goal = this.file.first(target)
      const other = goal ? this.nodes.get(goal.row.id)! : this.absent(target, this.column(item) + 1)
      const from = rightPin(first + Math.min(MOST_ROWS - 1, i + 2))
      const to = leftPin(g.firstRow[other]!)
      const wire = g.firstWire[from]!
      if (i + 2 < MOST_ROWS && wire !== NONE) {
        if (g.wireTo(wire) === to) continue
        g.disconnect(wire)
      }
      g.connect(from, to, goal ? 0 : 1)
    }
  }
  update({ removed, changed }: SceneChange) {
    const { graph, file } = this
    const retire = (tag: string) => {
      const node = this.missing.get(tag)
      if (node === undefined || (!file.tags.has(tag) && file.incoming.has(tag))) return
      this.missing.delete(tag)
      this.room.delete(node)
      graph.removeNode(node)
    }
    for (const item of removed) {
      if (!file.owners.has(item.row.id)) {
        const node = this.nodes.get(item.row.id)!
        this.nodes.delete(item.row.id)
        this.owners.delete(node)
        this.room.delete(node)
        graph.removeNode(node)
      }
      for (const link of item.links) retire(link.target)
    }
    for (const item of changed) {
      retire(item.scene.scene_tag)
      this.write(item, this.nodes.has(item.row.id) ? this.column(item) : 0)
    }
    if (file.items.length) graph.setKind(this.nodes.get(file.items[0]!.row.id)!, 1)
    for (const item of changed) this.wire(item)
  }
}
