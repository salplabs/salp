import { Strings } from '@salpland/catena/graph'
import { ARRAY, Edits, NONE, OBJECT, STRING, Tape } from '@salpland/json-source/tape'
import type { EditorDocument } from '@salpland/pegea/document'

export interface GenerationRow {
  label: string
  detail: string
  pointer: string
  target?: string
  list?: { pointer: string; index: number }
}
export interface GenerationCard {
  identifier?: string
  title: string
  type: string
  pointer: string
  pass?: string
  tags?: string[]
  rows: GenerationRow[]
}

// Only these locations are placement links. In particular a block constraint or a
// string inside an unknown extension must never become a writable feature link.
const placements: Record<string, string[]> = {
  scatter_feature: ['places_feature'],
  search_feature: ['places_feature'],
  snap_to_surface_feature: ['feature_to_snap'],
  vegetation_patch_feature: ['vegetation_feature'],
  surface_relative_threshold_feature: ['feature_to_place'],
  catalyst_feature: ['patch_feature', 'central_patch_feature'],
  sculk_patch_feature: ['growth_feature'],
  scan_surface: ['scan_surface_feature'],
  beards_and_shavers: ['places_feature'],
  height_difference_filter_feature: ['places_feature']
}

function members(tape: Tape, parent: number) {
  const entries: number[] = []
  if (parent !== NONE)
    for (let i = parent + 1; i < tape.after(parent); i = tape.after(i)) entries.push(i)
  return entries
}

function summary(tape: Tape, entry: number): string {
  if (entry === NONE) return ''
  if (tape.kind(entry) === ARRAY) return String(tape.childCount(entry)) + ' entries'
  if (tape.kind(entry) === OBJECT) {
    const distribution = tape.named(entry, 'distribution')
    return distribution === NONE ? 'Settings' : (tape.string(distribution) ?? 'Distribution')
  }
  return (tape.string(entry) ?? tape.source(entry)).slice(0, 120)
}

function project(tape: Tape): GenerationCard | null {
  if (tape.isBroken || !tape.count || tape.kind(0) !== OBJECT) return null
  for (let i = 0; i < tape.count; i++) {
    if (tape.kind(i) !== OBJECT) continue
    const keys = new Set<number>()
    for (const entry of members(tape, i)) {
      if (keys.has(tape.key(entry))) return null
      keys.add(tape.key(entry))
    }
  }
  const roots = members(tape, 0).filter(
    i => tape.keyText(i).startsWith('minecraft:') && tape.kind(i) === OBJECT
  )
  if (roots.length !== 1) return null
  const root = roots[0]!
  const type = tape.keyText(root).slice('minecraft:'.length)
  const pointer = tape.pointer(root)
  const id = tape.named(tape.named(root, 'description'), 'identifier')
  const rows: GenerationRow[] = []
  const card: GenerationCard = {
    type,
    pointer,
    identifier: tape.string(id)?.trim() || undefined,
    title: id === NONE ? 'Missing identifier' : (tape.string(id) ?? 'Invalid identifier'),
    rows
  }
  const link = (entry: number, label: string, list?: GenerationRow['list']) => {
    if (entry === NONE || tape.kind(entry) !== STRING) return false
    const target = tape.string(entry)!
    rows.push({ label, detail: target, pointer: tape.pointer(entry), target, list })
    return true
  }
  const field = (entry: number) =>
    rows.push({
      label: tape.key(entry) === NONE ? 'Entry' : tape.keyText(entry),
      detail: summary(tape, entry),
      pointer: tape.pointer(entry)
    })
  if (type === 'feature_rules') {
    const description = tape.named(root, 'description')
    const conditions = tape.named(root, 'conditions')
    const pass = tape.named(conditions, 'placement_pass')
    const filter = tape.named(conditions, 'minecraft:biome_filter')
    if (pass !== NONE) card.pass = tape.string(pass) ?? undefined
    card.tags = []
    if (filter !== NONE)
      for (let i = filter; i < tape.after(filter); i++) {
        const test = tape.named(i, 'test')
        const value = tape.named(i, 'value')
        if (test !== NONE && value !== NONE && tape.string(test) === 'has_biome_tag') {
          const tag = tape.string(value)
          if (tag) card.tags.push(tag)
        }
      }
    rows.push(
      { label: 'Pass', detail: card.pass ?? 'Unspecified', pointer: pointer + '/conditions' },
      {
        label: 'Biome filter',
        detail: filter === NONE ? 'Missing' : card.tags.join(', ') || 'Predicates',
        pointer: pointer + '/conditions'
      }
    )
    members(tape, tape.named(root, 'distribution')).forEach(field)
    if (!link(tape.named(description, 'places_feature'), 'Places'))
      rows.push({ label: 'Missing target', detail: 'Edit description', pointer })
    return card
  }
  for (const entry of members(tape, root)) {
    const name = tape.keyText(entry)
    if (name === 'description') continue
    if (name === 'distribution' && type === 'scatter_feature' && tape.kind(entry) === OBJECT) {
      members(tape, entry).forEach(field)
      continue
    }
    if (type === 'tree_feature' && name === 'fallen_trunk') {
      field(entry)
      link(tape.named(entry, 'log_decoration_feature'), 'Decoration')
      continue
    }
    if (type === 'rect_layout' && name === 'feature_areas' && tape.kind(entry) === ARRAY) {
      members(tape, entry).forEach((item, index) => {
        if (
          !link(tape.named(item, 'feature'), 'Area ' + (index + 1), {
            pointer: tape.pointer(entry),
            index
          })
        )
          field(item)
      })
      continue
    }
    const direct = Object.hasOwn(placements, type) && placements[type]!.includes(name)
    if (direct && link(entry, name)) continue
    const sequence = type === 'sequence_feature'
    const weighted = type === 'weighted_random_feature'
    const conditional = type === 'conditional_list' && name === 'conditional_features'
    if (
      tape.kind(entry) === ARRAY &&
      (conditional ||
        (direct && type === 'scatter_feature') ||
        (name === 'features' && (sequence || weighted || type === 'aggregate_feature')))
    ) {
      const items = members(tape, entry)
      if (!items.length) field(entry)
      items.forEach((item, index) => {
        const list = { pointer: tape.pointer(entry), index }
        const tuple = weighted && tape.kind(item) === ARRAY ? members(tape, item) : []
        const target = weighted
          ? (tuple[0] ?? NONE)
          : conditional
            ? tape.named(item, 'places_feature')
            : item
        const label = weighted
          ? 'Weight ' + summary(tape, tuple[1] ?? NONE)
          : conditional
            ? 'If ' + summary(tape, tape.named(item, 'condition'))
            : sequence
              ? 'Step ' + (index + 1)
              : 'Place'
        if (!link(target, label, list)) field(item)
      })
    } else field(entry)
  }
  return card
}

/** Entry numbers are valid for one revision only. Gestures retain row identity. */
export class GenerationDocument {
  readonly tape: Tape
  card: GenerationCard | null
  private readonly stop: () => void
  constructor(
    readonly document: EditorDocument,
    changed: () => void = () => {}
  ) {
    this.tape = new Tape(document.text, new Strings())
    this.card = project(this.tape)
    this.stop = document.subscribe(({ after, changes }) => {
      this.tape.update(after, changes)
      this.card = project(this.tape)
      changed()
    })
  }
  dispose() {
    this.stop()
  }
  edit(row: GenerationRow, action: string | -1 | 1) {
    if (!this.card?.rows.includes(row) || row.target === undefined) return false
    const tape = this.tape
    const entry = tape.find(row.pointer)
    if (entry === NONE || tape.string(entry) !== row.target) return false
    const edits = new Edits(tape)
    if (typeof action === 'string') {
      if (!action.trim() || action === row.target) return false
      edits.replace(entry, action)
    } else {
      if (!row.list) return false
      const { pointer, index } = row.list
      const container = tape.find(pointer)
      if (
        container === NONE ||
        index + action < 0 ||
        index + action >= tape.childCount(container) ||
        !edits.move(container, index, index + action)
      )
        return false
    }
    return this.document.edit({ changes: edits.finish() })
  }
}
