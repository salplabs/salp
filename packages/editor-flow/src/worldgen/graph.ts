import {
  EXTERNAL,
  Graph,
  heightOf,
  leftPin,
  pinRow,
  rightPin,
  rowBits,
  WARNING
} from '@salpland/catena/graph'
import type { GenerationCard, GenerationRow } from './feature'

const passes = [
  'first_pass',
  ...['underground', 'surface', 'sky'].flatMap(name => [
    'before_' + name + '_pass',
    name + '_pass',
    'after_' + name + '_pass'
  ]),
  'final_pass'
]
export function generationOrder(a: GenerationCard, b: GenerationCard) {
  const rank = (card: GenerationCard) => {
    if (card.type !== 'feature_rules') return passes.length + 1
    const index = passes.indexOf(card.pass ?? '')
    return index < 0 ? passes.length : index
  }
  return (
    rank(a) - rank(b) ||
    (a.pass ?? '').localeCompare(b.pass ?? '') ||
    a.title.localeCompare(b.title)
  )
}

export interface GenerationFile {
  path: string
  card: GenerationCard
}
const input = 1
const output = 2
const fixed = 3

/** A bounded neighborhood. The project list can focus any file outside it. */
export class GenerationGraph {
  readonly graph = new Graph()
  readonly paths = new Map<number, string>()
  readonly nodes = new Map<string, number>()
  readonly links = new Map<number, GenerationRow>()
  readonly choices = new Map<number, string>()
  readonly callers = new Map<string, Set<string>>()
  readonly definitions = new Map<string, string[]>()

  legalTypes(pin: number, active: string) {
    if (this.links.has(pin) && this.paths.get(this.graph.nodeOfRow(pinRow(pin))) === active)
      return 1 << input
    return this.choices.has(pin) ? 1 << output : 0
  }

  index(files: ReadonlyMap<string, GenerationCard>) {
    this.definitions.clear()
    this.callers.clear()
    for (const [path, card] of files) {
      if (card.type !== 'feature_rules' && card.identifier) {
        const paths = this.definitions.get(card.identifier) ?? []
        paths.push(path)
        this.definitions.set(card.identifier, paths)
      }
      for (const row of card.rows) {
        if (!row.target) continue
        const paths = this.callers.get(row.target) ?? new Set<string>()
        paths.add(path)
        this.callers.set(row.target, paths)
      }
    }
  }

  draw(
    files: ReadonlyMap<string, GenerationCard>,
    focus: string,
    places?: ReadonlyMap<string, readonly [number, number]>,
    active = focus
  ) {
    const { graph: g, nodes, paths, links, choices } = this
    while (g.nodeCount) g.removeNode(g.order[g.nodeCount - 1]!)
    nodes.clear()
    paths.clear()
    links.clear()
    choices.clear()
    const levels = new Map<number, number>()
    const add = (key: string, card: GenerationCard, level: number, external = false) => {
      const node = g.addNode(
        external ? 5 : key === active ? 2 : card.type === 'feature_rules' ? 3 : 1,
        external ? EXTERNAL | WARNING : 0
      )
      nodes.set(key, node)
      if (!external) paths.set(node, key)
      const rows = card.rows.slice(0, 64)
      const firstLabel = rows.length === card.rows.length ? card.type : card.type + ' …'
      g.setRowCount(node, rows.length + 1)
      const first = g.firstRow[node]!
      const feature = card.type !== 'feature_rules' && !external
      if (feature && this.definitions.get(card.title)?.length === 1)
        choices.set(leftPin(first), card.title)
      g.setRow(
        first,
        g.strings.id(card.title),
        g.strings.id(firstLabel),
        rowBits(choices.has(leftPin(first)) ? input : fixed, 0)
      )
      rows.forEach((row, i) => {
        const at = first + i + 1
        if (row.target) links.set(rightPin(at), row)
        g.setRow(
          at,
          g.strings.id(row.label),
          g.strings.id(row.detail),
          rowBits(0, row.target ? output : 0)
        )
      })
      const y = levels.get(level) ?? 0
      const h = heightOf(rows.length + 1)
      g.sizeNode(node, 340, h)
      const saved = places?.get(key)
      g.moveNode(node, saved?.[0] ?? level * 430, saved?.[1] ?? y)
      levels.set(level, y + h + 40)
      return node
    }
    const queue = new Map<string, number>([[focus, 0]])
    for (const [path, level] of queue) {
      const card = files.get(path)
      if (!card) continue
      add(path, card, level)
      const visit = (other: string, next: number) => {
        if (queue.size < 80 && !queue.has(other)) queue.set(other, next)
      }
      for (const row of card.rows.slice(0, 64)) {
        const matches = this.definitions.get(row.target ?? '')
        if (matches?.length === 1) visit(matches[0]!, level + 1)
      }
      if (card.type !== 'feature_rules' && this.definitions.get(card.title)?.length === 1)
        for (const parent of this.callers.get(card.title) ?? []) visit(parent, level - 1)
    }
    for (const [pin, row] of links) {
      const matches = this.definitions.get(row.target!)
      let node = matches?.length === 1 ? nodes.get(matches[0]!) : undefined
      if (matches?.length === 1 && node === undefined) continue
      if (node === undefined) {
        const key = '?' + row.target
        node = nodes.get(key)
        if (node === undefined && nodes.size < 120) {
          const owner = paths.get(g.nodeOfRow(pinRow(pin)))!
          node = add(
            key,
            {
              title: row.target!,
              type: matches ? 'Ambiguous' : 'External or missing',
              pointer: '',
              rows: []
            },
            queue.get(owner)! + 1,
            true
          )
        }
      }
      if (node !== undefined)
        g.connect(pin, leftPin(g.firstRow[node]!), matches?.length === 1 ? 1 : 2)
    }
  }
}
