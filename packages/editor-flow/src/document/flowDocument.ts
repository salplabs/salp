import {
  DIVIDED,
  EXTERNAL,
  FRAME,
  Graph,
  grown,
  heightOf,
  kindOf,
  leftPin,
  rightPin,
  rowBits,
  SELECTED,
  type Texts,
  WARNING
} from '@salplabs/catena/graph'
import type { EventSlot } from './actions'
import type { EditorDocument } from '@salplabs/pegea/document'
import { readableName } from '@salplabs/json-source'
import {
  ADD_LINK,
  ADDS,
  COMPONENT,
  DEFAULTS,
  EVENT,
  EVENT_HEADER,
  EVENT_LINK,
  FIRE,
  GROUP,
  GROUP_HEADER,
  MENTIONED,
  REMOVE_LINK,
  REMOVES,
  RESPOND,
  STEPS,
  STEPS_IN,
  STEPS_LINK,
  TRIGGERS,
  EVENT_IN,
  GROUP_IN
} from './kinds'
import {
  ARRAY,
  LITERAL,
  NONE,
  OBJECT,
  STRING,
  TapeReader,
  type Tags,
  type Tape
} from '@salplabs/json-source/tape'
import { FlowLinks, type ReferenceStyle } from './flowLinks'
import { FlowLayout, CARD_WIDTH, type FlowPositions } from './flowLayout'

/** Rows of a component for its properties. Those that trigger events come on top of that. */
const MOST_PROPERTIES = 8
const SECTIONS = ['components', 'component_groups', 'events']
const STEP_LISTS = new Set(['sequence', 'randomize', 'first_valid'])
/** What a name refers to. Names are looked up by their number times two plus this. */
const EVENTS = 0
const GROUPS = 1

/** What cards call components and their properties, by their keys in the file. */
export interface FlowNames {
  component(key: string): string
  property(key: string): string
}

const NAMES: FlowNames = {
  component: key => key.replace(/^minecraft:/, ''),
  property: readableName
}

/** The first bit of a row that Catena leaves to us. Steps have their number there. */
const STEP_SHIFT = 14

/**
 * The graph of an entity file, which follows every edit of its text, whoever made it. An edit reads
 * and builds again only the component, group or event it is in, and every card stays the same one
 * while its name or place in the file changes.
 *
 * The graph only knows where rows are in the file. What they say is read from there once they are
 * on the screen.
 */
export class FlowDocument implements Texts {
  readonly graph: Graph
  /** Shared with everything else that shows the document. */
  readonly tape: Tape
  /** The cards of entries. */
  readonly cards: Tags
  /** The last edit after which every card was still right. */
  private seen = new Int32Array(64)
  private round = 1
  readonly layout: FlowLayout
  /** The entity in the file, or {@link NONE}. */
  entity = NONE

  private readonly reader: TapeReader
  private readonly listeners = new Set<() => void>()

  readonly links: FlowLinks
  /** The components that can trigger events. All might, until somebody knows. */
  private triggers: { has(name: string): boolean } | null = null
  private scalarSlots = new Map<string, EventSlot[]>()
  // The rows of the card that is being built.
  private rowKinds = new Int32Array(64)
  private rowEntries = new Int32Array(64)
  private rowStart = 0
  private rows = 0

  constructor(
    readonly document: EditorDocument,
    positions?: FlowPositions,
    private names: FlowNames = NAMES
  ) {
    this.reader = new TapeReader(document, isWhole => this.follow(isWhole))
    const { shared, tags } = this.reader
    this.tape = shared.tape
    this.cards = tags
    const graph = (this.graph = new Graph())
    this.links = new FlowLinks(graph)
    this.layout = new FlowLayout(graph, this.tape, tags, this.links, positions)
    this.entity = this.findEntity()
    this.projectAll()
    this.finish()
  }

  /** Runs after the graph has followed an edit. */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  dispose(): void {
    this.reader.dispose()
    this.listeners.clear()
  }

  /** Whether the text can be read. Until it can again, the graph shows what it was before. */
  get isBroken(): boolean {
    return this.tape.isBroken || !this.tape.count
  }

  private follow(isWhole: boolean): void {
    const { tape, cards } = this
    if (isWhole || !tape.isBroken) {
      cards.follow(isWhole, this.graph.tag, this.remove)
      const { container, first, end } = tape.damage
      this.round++
      const before = this.entity
      this.entity = this.findEntity()
      const isOther =
        (before === 0) !== (this.entity === 0) || (before === NONE) !== (this.entity === NONE)
      if (isWhole || container === NONE || isOther) this.projectAll()
      else this.projectPart(container, first, end)
      this.finish()
    }
    // Loops without an iterator, because this runs for every typed letter.
    this.listeners.forEach(listener => listener())
  }

  // From the file to cards

  /** The object with the components and events: usually `minecraft:entity`, or the whole file if that has them. */
  private findEntity(): number {
    const { tape } = this
    if (!tape.count || tape.kind(0) !== OBJECT) return NONE
    const inner = tape.named(0, 'minecraft:entity')
    if (inner !== NONE) return inner
    // Any other file must not get components at its top.
    return SECTIONS.some(name => tape.named(0, name) !== NONE) ? 0 : NONE
  }

  private entityName(): string | null {
    const { tape } = this
    return tape.string(tape.named(tape.named(this.entity, 'description'), 'identifier'), true)
  }

  private projectAll(): void {
    const { tape, entity } = this
    if (entity !== NONE && tape.kind(entity) === OBJECT)
      for (let at = entity + 1; at < tape.after(entity); at = tape.after(at))
        this.projectSection(at)
    this.sweep(0, tape.count)
  }

  /** Removes the cards of entries that no longer are what the card shows. */
  private sweep(first: number, end: number): void {
    const { cards, seen, round } = this
    for (let at = first; at < end; at++) {
      const node = cards.of(at)
      if (node === NONE || seen[node] === round) continue
      cards.set(at, NONE)
      this.remove(node)
    }
  }

  /** `first` to `end` are the new members of a container. */
  private projectPart(container: number, first: number, end: number): void {
    const { tape, entity } = this
    // Outside of the entity, for example the version of the format.
    if (entity !== NONE && (container < entity || container >= tape.after(entity))) {
      if (container === 0) this.projectAll()
      return
    }
    if (entity === NONE || container === entity) {
      this.projectAll()
      return
    }
    // Walk the edited path, independent of how many groups precede it.
    let section = container
    let item = NONE
    let component = NONE
    while (tape.parent(section) !== entity) {
      component = item
      item = section
      section = tape.parent(section)
    }
    // Changing the entity identifier can change which spawn events refer to this file.
    if (this.scalarSlots.size && tape.keyText(section) === 'description') {
      this.projectAll()
      return
    }
    if (tape.kind(section) !== OBJECT) return
    if (container === section) {
      for (let at = first; at < end; at = tape.after(at)) this.projectItem(section, at)
      this.sweep(first, end)
      if (tape.keyText(section) === 'components') this.layout.unstack(this.cards.of(section))
      return
    }
    if (component !== NONE && tape.keyText(section) === 'component_groups') {
      const frame = this.cards.of(item)
      if (frame !== NONE && tape.kind(item) === OBJECT) {
        this.projectComponent(frame, component)
        this.sweep(component, tape.after(component))
        return
      }
    }
    this.projectItem(section, item)
    this.sweep(item, tape.after(item))
  }

  private projectSection(section: number): void {
    const { tape } = this
    const name = tape.keyText(section)
    if (tape.kind(section) !== OBJECT) return
    if (name === 'components') {
      const frame = this.card(section, DEFAULTS, FRAME)
      this.begin()
      this.row(section, rowBits(0, FIRE))
      this.end(frame)
      this.projectComponents(frame, section)
    } else if (name === 'component_groups' || name === 'events')
      for (let at = section + 1; at < tape.after(section); at = tape.after(at))
        this.projectItem(section, at)
  }

  private projectItem(section: number, item: number): void {
    const { tape, graph } = this
    const name = tape.keyText(section)
    if (name === 'events') this.projectEvent(item)
    else if (name === 'component_groups') {
      const frame = this.card(item, GROUP, FRAME)
      this.begin()
      this.row(item, GROUP_HEADER)
      this.end(frame)
      this.links.define(frame, tape.key(item) * 2 + GROUPS)
      this.projectComponents(frame, item)
    } else if (name === 'components') {
      const frame = this.cards.of(section)
      if (frame !== NONE && graph.isLive(frame)) this.projectComponent(frame, item)
    }
  }

  private projectComponents(frame: number, container: number): void {
    const { tape } = this
    if (tape.kind(container) === OBJECT)
      for (let at = container + 1; at < tape.after(container); at = tape.after(at))
        this.projectComponent(frame, at)
    this.layout.unstack(frame)
  }

  private projectComponent(frame: number, entry: number): void {
    const { tape, graph } = this
    const node = this.card(entry, COMPONENT, 0, frame)
    graph.setParent(node, frame)
    this.links.release(node)
    this.begin()
    const name = tape.keyText(entry)
    this.row(entry, rowBits(0, !this.triggers || this.triggers.has(name) ? FIRE : 0))
    this.projectProperties(node, entry)
    this.end(node)
    this.layout.unstack(frame)
  }

  /** Membership alone enables header pins. Schema maps also identify scalar event references. */
  setTriggers(
    triggers: ReadonlyMap<string, readonly EventSlot[]> | { has(name: string): boolean }
  ): void {
    const { graph, tape } = this
    let reprojected = false
    const previous = this.scalarSlots
    this.triggers = triggers
    this.scalarSlots = new Map()
    if ('get' in triggers && Symbol.iterator in triggers) {
      for (const [name, slots] of triggers) {
        // Object definitions and bare "event" members are already found without a schema.
        if (!Array.isArray(slots)) continue
        const scalar = slots.filter(
          slot => Array.isArray(slot?.path) && !slot.isDefinition && slot.path.at(-1) !== 'event'
        )
        if (scalar.length) this.scalarSlots.set(name, scalar)
      }
    }
    for (let at = 0; at < graph.nodeCount; at++) {
      const node = graph.order[at]!
      if (kindOf(graph.look[node * 2]!) !== COMPONENT) continue
      const entry = graph.tag[node]!
      const name = tape.keyText(entry)
      if (this.scalarSlots.has(name) || previous.has(name)) {
        reprojected = true
        this.projectComponent(graph.parent[node]!, entry)
        continue
      }
      graph.setRow(graph.firstRow[node]!, rowBits(0, triggers.has(name) ? FIRE : 0))
    }
    if (reprojected) {
      this.finish()
      this.listeners.forEach(listener => listener())
    }
  }

  /** Calls components and their properties something else. Every row and wire stays where it is. */
  setNames(names: FlowNames): void {
    const { graph } = this
    this.names = names
    for (let at = 0; at < graph.nodeCount; at++) graph.rewrite(graph.order[at]!)
  }

  /** The property that an entry is, or that has it in a list, or else the component itself. */
  private propertyOf(component: number, entry: number): number {
    const { tape } = this
    let owner = entry
    while (owner !== component && tape.key(owner) < 0) owner = tape.parent(owner)
    return owner
  }

  /** Simple values are shown as they are, and anything that triggers events with its pins. */
  private projectProperties(node: number, component: number): void {
    const { tape } = this
    const path: (string | null)[] | undefined = this.scalarSlots.has(tape.keyText(component))
      ? []
      : undefined
    const isTrigger = this.link(node, component, component)
    if (tape.kind(component) !== OBJECT) {
      this.findTriggers(node, component, component, path)
      return
    }
    let shown = 0
    let hidden = 0
    for (let at = component + 1; at < tape.after(component); at = tape.after(at)) {
      if (isTrigger && isPartOfTrigger(tape.keyText(at))) continue
      const before = this.rows
      this.findTriggers(node, component, at, path)
      if (this.rows > before) continue
      if (shown === MOST_PROPERTIES) hidden++
      else {
        shown++
        this.row(at)
      }
    }
    // Nothing is in front of the component, so this can say how many there are.
    if (hidden) this.row(component - hidden)
  }

  /** A null step denotes a list item. A wildcard also accepts the single-object form. */
  isScalarSlot(component: string, path: readonly (string | null)[]): boolean {
    const slots = this.scalarSlots.get(component)
    if (!slots) return false
    return slots.some(slot => {
      let at = 0
      for (const key of slot.path) {
        if (key === '*') {
          if (path[at] === null) at++
        } else if (path[at++] !== key) return false
      }
      return at === path.length
    })
  }

  /** Resolve a spawn event's sibling on the tape or in a clipboard/starter object. */
  scalarOwner(component: string, key: string, parent: number | object): string | null {
    if (key !== 'spawn_event') return null
    const field = component === 'minecraft:addrider' ? 'entity_type' : 'spawn_entity'
    const owner =
      typeof parent === 'number'
        ? this.tape.string(this.tape.named(parent, field), true)
        : (parent as Record<string, unknown>)[field]
    return typeof owner === 'string' && owner && owner !== 'self' && owner !== this.entityName()
      ? owner
      : null
  }

  /** Object triggers are recognizable without the catalog. Scalar picks require a schema path. */
  private findTriggers(
    node: number,
    component: number,
    entry: number,
    path?: (string | null)[]
  ): void {
    const { tape } = this
    if (path && entry !== component) path.push(tape.key(entry) < 0 ? null : tape.keyText(entry))
    if (tape.kind(entry) <= ARRAY) {
      if (entry !== component) this.link(node, component, entry)
      const end = tape.after(entry)
      for (let at = entry + 1; at < end; at = tape.after(at))
        this.findTriggers(node, component, at, path)
    } else if (
      path &&
      tape.kind(entry) === STRING &&
      this.isScalarSlot(tape.keyText(component), path)
    ) {
      this.linkRow(node, component, entry)
    }
    if (path && entry !== component) path.pop()
  }

  /** A row for something that triggers an event. Returns whether it does. */
  private link(node: number, component: number, entry: number): boolean {
    const { tape } = this
    const event = tape.kind(entry) === OBJECT ? tape.named(entry, 'event') : NONE
    if (event === NONE || tape.kind(event) !== STRING) return false
    this.linkRow(node, component, entry)
    return true
  }

  /** The name of the event that something triggers, or that it is itself. */
  private eventOf(definition: number): number {
    const { tape } = this
    return tape.kind(definition) === STRING ? definition : tape.named(definition, 'event')
  }

  /** The other entity that gets the event of a definition, or null if that is this one. */
  private targetOf(owner: number, definition: number): string | null {
    const { tape } = this
    const target =
      tape.kind(definition) === STRING
        ? this.scalarOwner(tape.keyText(owner), tape.keyText(definition), tape.parent(definition))
        : tape.string(tape.named(definition, 'target'), true)
    return target === 'self' ? null : target
  }

  /** A row that is wired to an event. `definition` can say that another entity gets the event. */
  private linkRow(node: number, owner: number, definition: number): void {
    const { tape } = this
    const event = this.eventOf(definition)
    const name = tape.string(event)!
    const target = this.targetOf(owner, definition)
    const row = this.row(definition, rowBits(0, EVENT_LINK))
    const id = tape.strings.id(target === null ? name : `${name}\n${target}`)
    this.links.mention(node, row, id * 2 + EVENTS, TRIGGERS, event)
  }

  private projectEvent(entry: number): void {
    const { tape } = this
    const node = this.card(entry, EVENT, 0)
    this.links.release(node)
    this.begin()
    this.row(entry, EVENT_HEADER)
    this.projectResponses(node, entry)
    this.end(node)
    this.links.define(node, tape.key(entry) * 2 + EVENTS)
  }

  /** The rows of an event or a step. Lists of steps get a card of their own. */
  private projectResponses(node: number, block: number): void {
    const { tape } = this
    if (tape.kind(block) !== OBJECT) return
    const end = tape.after(block)
    for (let at = block + 1; at < end; at = tape.after(at)) {
      const name = tape.keyText(at)
      if (name === 'add' || name === 'remove') {
        const isAdd = name === 'add'
        const list = this.groupList(at)
        const row = this.row(at, rowBits(0, isAdd ? ADD_LINK : REMOVE_LINK))
        const style = isAdd ? ADDS : REMOVES
        if (tape.kind(list) !== ARRAY) this.mentionGroup(node, row, list, style)
        else
          for (let item = list + 1; item < tape.after(list); item = tape.after(item))
            this.mentionGroup(node, row, item, style)
      } else if (name === 'trigger') {
        const event = this.eventOf(at)
        if (event !== NONE && tape.kind(event) === STRING) this.linkRow(node, block, at)
        else this.row(at)
      } else if (name !== 'filters' && this.isStepList(at)) {
        const row = this.row(at, rowBits(0, STEPS_LINK))
        // Builds another card, so what this one has so far is kept.
        // Nested lists borrow the unused tail of the same columns.
        const start = this.rowStart
        const rows = this.rows
        this.rowStart += rows
        const card = this.projectSteps(at)
        this.rowStart = start
        this.rows = rows
        this.links.steps(node, row, card)
      } else if (name !== 'weight') this.row(at)
    }
  }

  private projectSteps(list: number): number {
    const { tape, graph } = this
    const node = this.card(list, STEPS, 0)
    graph.parent[node] = NONE
    this.links.release(node)
    this.begin()
    this.row(list, rowBits(STEPS_IN, 0))
    let step = 0
    for (let at = list + 1; at < tape.after(list); at = tape.after(at)) {
      this.row(at, rowBits(0, RESPOND, (step ? DIVIDED : 0) | (++step << STEP_SHIFT)))
      this.projectResponses(node, at)
    }
    this.end(node)
    return node
  }

  /** Any list of objects. An empty list is recognized by its name, so that it can get steps. */
  private isStepList(entry: number): boolean {
    const { tape } = this
    if (tape.kind(entry) !== ARRAY) return false
    return tape.after(entry) > entry + 1
      ? tape.kind(entry + 1) === OBJECT
      : STEP_LISTS.has(tape.keyText(entry))
  }

  /** The names in `{ "component_groups": [...] }`, or in the short form without the object. */
  groupList(entry: number): number {
    const list = this.tape.named(entry, 'component_groups')
    return list === NONE ? entry : list
  }

  private mentionGroup(node: number, row: number, entry: number, style: ReferenceStyle): void {
    const name = this.tape.string(entry)
    if (name !== null)
      this.links.mention(node, row, this.tape.strings.id(name) * 2 + GROUPS, style, entry)
  }

  // What rows say. While the text is broken, that is what they said before.

  label(row: number): string {
    const { graph, tape, names } = this
    const node = graph.nodeOfRow(row)
    const kind = kindOf(graph.look[node * 2]!)
    if (kind === MENTIONED) return this.mentionOf(node)[0]
    const own = graph.tag[node]!
    const entry = this.entryOfRow(row)
    if (!graph.indexOfRow(row)) {
      const key = tape.keyText(own)
      return kind === COMPONENT
        ? names.component(key)
        : kind === EVENT || kind === GROUP
          ? key
          : readableName(key)
    }
    if (kind === COMPONENT) {
      if (graph.rowTag[row]! < 0) return `${-graph.rowTag[row]!} more`
      const owner = this.propertyOf(own, entry)
      // What is about the component as a whole has a name of its own.
      const isWhole = owner === own && tape.kind(entry) !== STRING
      return isWhole ? 'Triggers' : names.property(tape.keyText(owner))
    }
    if (graph.pinType(rightPin(row)) === RESPOND) return `${graph.row[row * 2 + 1]! >>> STEP_SHIFT}`
    const key = tape.keyText(entry)
    return key === 'filters' ? 'Only if' : readableName(key)
  }

  detail(row: number): string {
    const { graph, tape } = this
    const node = graph.nodeOfRow(row)
    const kind = kindOf(graph.look[node * 2]!)
    if (kind === MENTIONED) {
      const [text, target] = this.mentionOf(node)
      return target ? `on ${target}` : isBuiltIn(text) ? 'built in' : 'missing'
    }
    const entry = this.entryOfRow(row)
    if (!graph.indexOfRow(row))
      return kind === COMPONENT && tape.kind(entry) !== OBJECT ? this.summary(entry) : ''
    const type = graph.pinType(rightPin(row))
    if (type === EVENT_LINK) {
      const name = tape.string(this.eventOf(entry), true) ?? ''
      const target = this.targetOf(graph.tag[node]!, entry)
      const condition = target === null ? this.condition(tape.named(entry, 'filters')) : ''
      return target !== null ? `${name} · ${target}` : condition ? `if ${condition}` : name
    }
    if (type === ADD_LINK || type === REMOVE_LINK) {
      const list = this.groupList(entry)
      const isList = tape.kind(list) === ARRAY
      const count = isList ? tape.childCount(list) : 1
      const only = count === 1 ? tape.string(isList ? list + 1 : list, true) : null
      return only ?? `${count} groups`
    }
    if (type === STEPS_LINK) return countOf(tape.childCount(entry), 'step')
    if (type === RESPOND) {
      const weight = tape.named(entry, 'weight')
      return weight === NONE ? '' : `weight ${tape.source(weight, true)}`
    }
    if (kind === COMPONENT) return (graph.rowTag[row]! >= 0 && this.summary(entry)) || '…'
    const key = tape.keyText(entry)
    if (key === 'trigger') return ''
    return key === 'filters' ? this.condition(entry) : this.responseSummary(entry)
  }

  /** A few words about what an event does. */
  private responseSummary(entry: number): string {
    const { tape } = this
    const first = entry + 1
    if (tape.kind(entry) !== OBJECT || first >= tape.after(entry)) return this.summary(entry)
    // The event of a home block has no wire, so its name is only shown here.
    if (tape.keyText(first) === 'event') return this.summary(first)
    if (tape.kind(first) !== ARRAY) return this.summary(entry)
    // For example the commands of `queue_command`.
    return this.summary(tape.childCount(first) === 1 ? first + 1 : first)
  }

  /** The name that a card stands for, and the other entity that has it, if somebody says so. */
  private mentionOf(node: number): [name: string, target?: string] {
    return this.namesOf(this.links.name(node))
  }

  private namesOf(name: number): [name: string, target?: string] {
    return this.tape.strings.text(name >> 1).split('\n') as [string, string?]
  }

  /** Whether a card stands for an event of another entity. */
  isElsewhere(node: number): boolean {
    return kindOf(this.graph.look[node * 2]!) === MENTIONED && !!this.mentionOf(node)[1]
  }

  /** A few words about a value. */
  private summary(entry: number): string {
    const { tape } = this
    const kind = tape.kind(entry)
    if (kind === STRING) return tape.string(entry, true)!
    if (kind === LITERAL) return tape.source(entry, true)
    if (kind === ARRAY)
      return tape.after(entry) === entry + 1 ? '' : countOf(tape.childCount(entry), 'item')
    const value = tape.named(entry, 'value')
    if (value !== NONE && tape.kind(value) > ARRAY) return this.summary(value)
    // The first simple member often says the most.
    const first = entry + 1
    if (first < tape.after(entry) && tape.kind(first) > ARRAY && tape.keyText(first) !== 'event')
      return `${readableName(tape.keyText(first)).toLowerCase()} ${this.summary(first)}`
    return ''
  }

  /** What a filter tests, for example `is_baby` or `any of 3`. */
  private condition(entry: number): string {
    const { tape } = this
    if (entry === NONE) return ''
    if (tape.kind(entry) === ARRAY) {
      const count = tape.childCount(entry)
      return count === 1 ? this.condition(entry + 1) : count ? `all of ${count}` : ''
    }
    const test = tape.string(tape.named(entry, 'test'), true)
    if (test !== null) {
      const value = tape.named(entry, 'value')
      const operator = tape.string(tape.named(entry, 'operator'), true) ?? '='
      return value === NONE || tape.kind(value) <= ARRAY
        ? test
        : `${test} ${operator === '==' || operator === 'equals' ? '=' : operator} ${this.summary(value)}`
    }
    const group = entry + 1
    if (tape.kind(entry) !== OBJECT || group >= tape.after(entry)) return ''
    const count = tape.kind(group) === ARRAY ? tape.childCount(group) : 1
    if (count === 1 && tape.keyText(group) !== 'none_of')
      return this.condition(tape.kind(group) === ARRAY ? group + 1 : group)
    return `${tape.keyText(group).replaceAll('_', ' ')} ${count}`
  }

  // Cards

  /** The card of an entry. It stays when the entry is renamed or moves. */
  private card(entry: number, kind: number, flags: number, parent = NONE): number {
    const { tape, graph } = this
    let node = this.cards.of(entry)
    if (node !== NONE && kindOf(graph.look[node * 2]!) === kind) {
      this.seen[node] = this.round
      if (kind !== COMPONENT) this.layout.update(node, tape.pointer(entry), false)
      return node
    }
    if (node !== NONE) this.remove(node)
    node = graph.addNode(kind, flags, parent)
    if (node >= this.seen.length) this.seen = grown(this.seen, node + 1, 0)
    this.seen[node] = this.round
    graph.tag[node] = entry
    this.cards.set(entry, node)
    if (kind !== COMPONENT) this.layout.update(node, tape.pointer(entry), true)
    return node
  }

  private readonly remove = (node: number): void => {
    const { graph } = this
    if (!graph.isLive(node)) return
    this.links.release(node)
    this.drop(node)
  }

  /** Removes a card for good. Another one can have its number right after. */
  private drop(node: number): void {
    this.links.forget(node)
    this.layout.remove(node)
    this.graph.removeNode(node)
  }

  private begin(): void {
    this.rows = 0
  }

  private row(entry: number, bits = 0): number {
    const at = this.rowStart + this.rows++
    if (at === this.rowKinds.length) {
      this.rowKinds = grown(this.rowKinds, at + 1)
      this.rowEntries = grown(this.rowEntries, at + 1)
    }
    this.rowKinds[at] = bits
    this.rowEntries[at] = entry
    return at - this.rowStart
  }

  /** Puts the rows on a card, and wires them. */
  private end(node: number): void {
    const { graph, rows } = this
    graph.setRowCount(node, rows)
    const first = graph.firstRow[node]!
    const own = graph.tag[node]!
    for (let at = 0; at < rows; at++) {
      const source = this.rowStart + at
      graph.setRow(first + at, this.rowKinds[source]!)
      graph.rowTag[first + at] = this.rowEntries[source]! - own
    }
    // The same rows can say something else now.
    graph.rewrite(node)
    if (!graph.hasFlag(node, FRAME)) this.layout.resize(node, heightOf(rows))
    this.links.connect(node)
  }

  /** The entry that a row shows. That for properties without a row has the whole component. */
  entryOfRow(row: number): number {
    const { graph } = this
    const own = graph.tag[graph.nodeOfRow(row)]!
    return own === NONE ? NONE : own + Math.max(0, graph.rowTag[row]!)
  }

  entryOf(node: number): number {
    return this.graph.tag[node]!
  }

  /** The object with the components of a frame, or with those that the entity always has. */
  containerOf(frame: number): number {
    if (frame !== NONE) return this.entryOf(frame)
    return this.entity === NONE ? NONE : this.tape.named(this.entity, 'components')
  }

  /** Shows a name that nothing in this file has, and wires all that mention it. */
  private readonly mentionCard = (name: number, near: number): void => {
    const { graph } = this
    const [text, target] = this.namesOf(name)
    const node = graph.addNode(MENTIONED, target || isBuiltIn(text) ? EXTERNAL : EXTERNAL | WARNING)
    graph.setRowCount(node, 1)
    const isEvent = (name & 1) === EVENTS
    graph.setRow(graph.firstRow[node]!, rowBits(isEvent ? EVENT_IN : GROUP_IN, 0))
    graph.sizeNode(node, CARD_WIDTH, heightOf(1))
    this.links.addMention(node, name, near)
    this.layout.update(node, null, true)
  }

  /** The card of an event or a component group. */
  cardOf(name: string, isGroup: boolean): number {
    const id = this.tape.strings.find(name)
    const at = id * 2 + (isGroup ? GROUPS : EVENTS)
    return id < 0 ? NONE : this.links.card(at)
  }

  private finish(): void {
    const { graph } = this
    const { mentioned } = this.links
    this.links.resolve(this.mentionCard)
    // A real card may have taken the place of a mention, or nothing mentions the name any more.
    for (let at = mentioned.length - 1; at >= 0; at--) {
      const node = mentioned[at]!
      if (graph.firstWire[leftPin(graph.firstRow[node]!)] !== NONE) continue
      mentioned.splice(at, 1)
      this.drop(node)
    }
    this.layout.finish()
  }

  /** The cards that are selected. */
  selected(): number[] {
    const { graph } = this
    const nodes: number[] = []
    for (let at = 0; at < graph.nodeCount; at++)
      if (graph.hasFlag(graph.order[at]!, SELECTED)) nodes.push(graph.order[at]!)
    return nodes
  }
}

const countOf = (count: number, noun: string) => `${count} ${noun}${count === 1 ? '' : 's'}`

/** Whether the game has something with this name, so nobody has to define it. */
const isBuiltIn = (name: string) => name.startsWith('minecraft:')

/** What an event definition consists of, next to what it is for. */
const isPartOfTrigger = (key: string) => key === 'event' || key === 'target'
