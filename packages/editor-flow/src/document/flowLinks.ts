import { type Graph, grown, leftPin, NONE, rightPin } from '@salplabs/catena/graph'
import { CONTINUES } from './kinds'

/**
 * Numbers per reference: its node, row with style in the low two bits, name with kind, previous mention,
 * relative JSON entry or steps card, the wire, and the next references of the same node and name.
 */
const REFERENCE = 8
const NODE = 0
const ROW_STYLE = 1
/** A larger style would overwrite the row index. */
export type ReferenceStyle = 0 | 1 | 2 | 3
const NAME = 2
const PREVIOUS_OF_NAME = 3
const SOURCE = 4
const WIRE = 5
const NEXT_OF_NODE = 6
const NEXT_OF_NAME = 7
/** In the place of the wire while the card with the row is being built. */
const PENDING = -2

export class FlowLinks {
  /** The card of a name, times two plus what it refers to. */
  private target = new Int32Array(256).fill(NONE)
  private firstMention = new Int32Array(256).fill(NONE)
  private nameOf = new Int32Array(64).fill(NONE)
  private firstReference = new Int32Array(64).fill(NONE)
  private references = new Int32Array(REFERENCE * 128)
  private referenceEnd = 0
  private freeReferences: number[] = []
  /** Names that something mentions and that nothing had so far. */
  private readonly missing: number[] = []

  /** Cards for names that nothing in the file has. */
  readonly mentioned: number[] = []
  /** The card that leads to a card of steps. */
  private readonly owners = new Map<number, number>()

  ownerOf(node: number): number {
    return this.owners.get(node) ?? NONE
  }

  addMention(node: number, name: number, near: number): void {
    this.mentioned.push(node)
    this.owners.set(node, near)
    this.define(node, name)
  }

  forget(node: number): void {
    this.define(node, NONE)
    this.owners.delete(node)
  }

  constructor(private readonly graph: Graph) {}

  name(node: number): number {
    return this.nameOf[node]!
  }

  card(name: number): number {
    return this.target[name] ?? NONE
  }

  steps(node: number, row: number, card: number): void {
    this.owners.set(card, node)
    this.addReference(node, row, NONE, CONTINUES, card)
  }

  /** Once a card has its rows, each reference has a pin to connect from. */
  connect(node: number): void {
    const { references } = this
    for (
      let at = this.referenceOf(node);
      at !== NONE;
      at = references[at * REFERENCE + NEXT_OF_NODE]!
    )
      this.wire(at)
  }

  resolve(add: (name: number, near: number) => void): void {
    // Only now, because what a name stands for can come later in the file.
    for (const name of this.missing) {
      const mention = this.firstMention[name]!
      if (this.target[name] === NONE && mention !== NONE)
        add(name, this.references[mention * REFERENCE + NODE]!)
    }
    this.missing.length = 0
  }

  define(node: number, name: number): void {
    if (node >= this.nameOf.length) this.nameOf = grown(this.nameOf, node + 1, NONE)
    const before = this.nameOf[node]!
    if (before === name && (name === NONE || this.target[name] === node)) return
    this.nameOf[node] = name
    if (before !== NONE && this.target[before] === node) {
      this.target[before] = this.lastWith(before)
      this.wireAll(before)
    }
    if (name === NONE) return
    this.fitName(name)
    const other = this.target[name]!
    // The game uses the last one if a file has the same name twice.
    if (other !== NONE && other !== node && this.graph.tag[other]! > this.graph.tag[node]!) return
    this.target[name] = node
    this.wireAll(name)
  }

  /** The last card in the file with a name, or {@link NONE}. Rare enough to look at all of them. */
  private lastWith(name: number): number {
    const { graph, nameOf } = this
    let last = NONE
    for (let node = 0; node < graph.nodeEnd; node++)
      if (nameOf[node] === name && (last === NONE || graph.tag[node]! > graph.tag[last]!))
        last = node
    return last
  }

  private fitName(name: number): void {
    if (name < this.target.length) return
    this.target = grown(this.target, name + 1, NONE)
    this.firstMention = grown(this.firstMention, name + 1, NONE)
  }

  private wireAll(name: number): void {
    for (
      let at = this.firstMention[name]!;
      at !== NONE;
      at = this.references[at * REFERENCE + NEXT_OF_NAME]!
    ) {
      if (this.references[at * REFERENCE + WIRE] === PENDING) continue
      this.unwire(at)
      this.wire(at)
    }
  }

  private referenceOf(node: number): number {
    if (node >= this.firstReference.length)
      this.firstReference = grown(this.firstReference, node + 1, NONE)
    return this.firstReference[node]!
  }

  private addReference(
    node: number,
    row: number,
    name: number,
    style: ReferenceStyle,
    source: number
  ): number {
    const reference = this.freeReferences.pop() ?? this.referenceEnd++
    const at = reference * REFERENCE
    if (at + REFERENCE > this.references.length)
      this.references = grown(this.references, at + REFERENCE, 0)
    const { references } = this
    references[at + NODE] = node
    references[at + ROW_STYLE] = (row << 2) | style
    references[at + NAME] = name
    references[at + SOURCE] = source
    references[at + WIRE] = PENDING
    references[at + NEXT_OF_NODE] = this.referenceOf(node)
    this.firstReference[node] = reference
    return reference
  }

  mention(node: number, row: number, name: number, style: ReferenceStyle, entry: number): void {
    const reference = this.addReference(node, row, name, style, entry - this.graph.tag[node]!)
    this.fitName(name)
    const head = this.firstMention[name]!
    this.references[reference * REFERENCE + NEXT_OF_NAME] = head
    if (head !== NONE) this.references[head * REFERENCE + PREVIOUS_OF_NAME] = reference
    this.firstMention[name] = reference
  }

  /** Forgets all references of a node, and their wires. */
  release(node: number): void {
    const { references } = this
    for (let reference = this.referenceOf(node); reference !== NONE;) {
      const at = reference * REFERENCE
      this.unwire(reference)
      const name = references[at + NAME]!
      if (name !== NONE) {
        const next = references[at + NEXT_OF_NAME]!
        if (this.firstMention[name] === reference) this.firstMention[name] = next
        else {
          const previous = references[at + PREVIOUS_OF_NAME]!
          references[previous * REFERENCE + NEXT_OF_NAME] = next
          if (next !== NONE) references[next * REFERENCE + PREVIOUS_OF_NAME] = previous
        }
      }
      this.freeReferences.push(reference)
      reference = references[at + NEXT_OF_NODE]!
    }
    this.firstReference[node] = NONE
  }

  private wire(reference: number): void {
    const { references, graph } = this
    const at = reference * REFERENCE
    const rowStyle = references[at + ROW_STYLE]!
    const from = rightPin(graph.firstRow[references[at + NODE]!]! + (rowStyle >>> 2))
    const style = rowStyle & 3
    const name = references[at + NAME]!
    const to = name === NONE ? references[at + SOURCE]! : this.target[name]!
    if (to === NONE) {
      references[at + WIRE] = NONE
      this.missing.push(name)
      return
    }
    const wire = graph.connect(from, leftPin(graph.firstRow[to]!), style)
    graph.wireTag[wire] = reference
    references[at + WIRE] = wire
  }

  private unwire(reference: number): void {
    const { references, graph } = this
    const wire = references[reference * REFERENCE + WIRE]!
    if (wire !== NONE && graph.isWire(wire) && graph.wireTag[wire] === reference)
      graph.disconnect(wire)
    references[reference * REFERENCE + WIRE] = NONE
  }

  /** What a wire stands for: the entry with the name, or {@link NONE} for wires to steps. */
  entryOfWire(wire: number): number {
    const at = this.graph.wireTag[wire]! * REFERENCE
    const { references } = this
    return references[at + NAME] === NONE
      ? NONE
      : this.graph.tag[references[at + NODE]!]! + references[at + SOURCE]!
  }
}
