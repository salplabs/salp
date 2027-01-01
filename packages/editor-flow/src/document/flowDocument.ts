import {
  COLLAPSED,
  DIVIDED,
  EXTERNAL,
  FRAME,
  FRAME_HEADER,
  Graph,
  grown,
  heightOf,
  HIDDEN,
  kindOf,
  leftPin,
  rightPin,
  ROW,
  rowBits,
  SELECTED,
  SlotSet,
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
  CONTINUES,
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
import { Room } from './room'

export const CARD_WIDTH = 260
export const FRAME_WIDTH = 300
/** Rows of a component for its properties. Those that trigger events come on top of that. */
const MOST_PROPERTIES = 8
const SECTIONS = ['components', 'component_groups', 'events']
const STEP_LISTS = new Set(['sequence', 'randomize', 'first_valid'])
/** Frames get another column of components when they would be a lot higher than this. */
const COLUMN_HEIGHT = 700
const INSET = 20
const STACK_GAP = 10
const COLUMN_GAP = 120
const CARD_GAP = 40
/** How far a list of steps can be below its event. */
const STEPS_REACH = 300

/** What a name refers to. Names are looked up by their number times two plus this. */
const EVENTS = 0
const GROUPS = 1

/**
 * Numbers per reference: its node, row with style in the low two bits, name with kind, previous mention,
 * entry relative to that of the node, the wire, and the next ones of the same node and name.
 */
const REFERENCE = 8
const NODE = 0
const ROW_STYLE = 1
/** A larger style would overwrite the row index. */
type ReferenceStyle = 0 | 1 | 2 | 3
const NAME = 2
const PREVIOUS_OF_NAME = 3
const ENTRY = 4
const WIRE = 5
const NEXT_OF_NODE = 6
const NEXT_OF_NAME = 7
/** In the place of the wire while the card with the row is being built. */
const PENDING = -2

export interface Point {
  x: number
  y: number
}

/** Where the cards are, by the JSON pointer of what they show. */
export interface FlowPositions {
  readonly places: ReadonlyMap<string, readonly [number, number]>
  readonly collapsed: ReadonlySet<string>
}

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
  /**
   * Where new cards of the next edit go, for example where a wire was dropped. An earlier card with
   * the same name doesn't matter then. Without a place, a card returns to where it was before.
   */
  nextPlace: Point | null = null
  /** The entity in the file, or {@link NONE}. */
  entity = NONE

  private readonly reader: TapeReader
  private readonly listeners = new Set<() => void>()

  /** The card of a name, times two plus what it refers to. */
  private target = new Int32Array(256).fill(NONE)
  private firstMention = new Int32Array(256).fill(NONE)
  private nameOf = new Int32Array(64).fill(NONE)
  private firstReference = new Int32Array(64).fill(NONE)
  private references = new Int32Array(REFERENCE * 128)
  private referenceEnd = 0
  private freeReferences: number[] = []
  /** Cards for names that nothing in the file has. */
  private mentioned: number[] = []
  /** Names that something mentions and that nothing had so far. */
  private readonly missing: number[] = []

  /** Frames whose components have to be stacked again, and cards that have no place yet. */
  private readonly unstacked = new SlotSet()
  private unplaced: number[] = []
  private readonly room: Room
  /** The components that can trigger events. All might, until somebody knows. */
  private triggers: { has(name: string): boolean } | null = null
  private scalarSlots = new Map<string, EventSlot[]>()
  /** The places of cards that disappeared, in case they come back with an undo. */
  private readonly remembered = new Map<string, readonly [number, number]>()
  /** Those that disappeared with the current edit, which can build them again. */
  private readonly replaced = new Set<string>()
  private readonly collapsed = new Set<string>()
  private readonly pointers = new Map<number, string>()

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
    this.room = new Room(graph, CARD_GAP, (node, y) => this.move(node, graph.box[node * 4]!, y))
    if (positions) this.remember(positions)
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
      for (let at = 0; at < cards.lostCount; at++) this.remove(cards.lost[at]!)
      cards.lostCount = 0
      const { container, first, end, isSameShape } = tape.damage
      if (isWhole || !isSameShape) cards.locate(this.graph.tag, isWhole ? 0 : first)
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
      if (tape.keyText(section) === 'components') this.unstack(this.cards.of(section))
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
      this.define(frame, tape.key(item) * 2 + GROUPS)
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
    this.unstack(frame)
  }

  private projectComponent(frame: number, entry: number): void {
    const { tape, graph } = this
    const node = this.card(entry, COMPONENT, 0, frame)
    graph.setParent(node, frame)
    this.release(node)
    this.begin()
    const name = tape.keyText(entry)
    this.row(entry, rowBits(0, !this.triggers || this.triggers.has(name) ? FIRE : 0))
    this.projectProperties(node, entry)
    this.end(node)
    this.unstack(frame)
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
    this.mention(node, row, id * 2 + EVENTS, TRIGGERS, event)
  }

  private projectEvent(entry: number): void {
    const { tape } = this
    const node = this.card(entry, EVENT, 0)
    this.release(node)
    this.begin()
    this.row(entry, EVENT_HEADER)
    this.projectResponses(node, entry)
    this.end(node)
    this.define(node, tape.key(entry) * 2 + EVENTS)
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
        const card = this.projectSteps(at, node)
        this.rowStart = start
        this.rows = rows
        const reference = this.addReference(node, row, NONE, CONTINUES, at)
        this.references[reference * REFERENCE + WIRE] = card
      } else if (name !== 'weight') this.row(at)
    }
  }

  private projectSteps(list: number, owner: number): number {
    const { tape, graph } = this
    const node = this.card(list, STEPS, 0)
    graph.parent[node] = NONE
    this.owners.set(node, owner)
    this.release(node)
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

  /** The card that leads to a card of steps. */
  private readonly owners = new Map<number, number>()

  ownerOf(node: number): number {
    return this.owners.get(node) ?? NONE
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
      this.mention(node, row, this.tape.strings.id(name) * 2 + GROUPS, style, entry)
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
    return this.namesOf(this.nameOf[node]!)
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
      if (kind !== COMPONENT) this.pointers.set(node, tape.pointer(entry))
      return node
    }
    if (node !== NONE) this.remove(node)
    node = graph.addNode(kind, flags, parent)
    if (node >= this.seen.length) this.seen = grown(this.seen, node + 1, 0)
    this.seen[node] = this.round
    graph.tag[node] = entry
    this.cards.set(entry, node)
    if (kind !== COMPONENT) {
      const pointer = tape.pointer(entry)
      this.pointers.set(node, pointer)
      if (this.collapsed.has(pointer)) graph.setFlag(node, COLLAPSED, true)
      this.unplaced.push(node)
    }
    return node
  }

  private remove(node: number): void {
    const { graph } = this
    if (!graph.isLive(node)) return
    const pointer = this.pointers.get(node)
    if (pointer !== undefined) {
      this.remembered.set(pointer, [graph.box[node * 4]!, graph.box[node * 4 + 1]!])
      this.replaced.add(pointer)
      this.pointers.delete(node)
    }
    this.owners.delete(node)
    this.release(node)
    this.define(node, NONE)
    if (graph.parent[node] !== NONE) this.unstack(graph.parent[node]!)
    this.drop(node)
  }

  /** Removes a card for good. Another one can have its number right after. */
  private drop(node: number): void {
    const at = this.unplaced.indexOf(node)
    if (at >= 0) this.unplaced.splice(at, 1)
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
    if (!graph.hasFlag(node, FRAME)) {
      const before = graph.box[node * 4 + 3]!
      graph.sizeNode(node, CARD_WIDTH, heightOf(rows))
      this.room.note(node, before)
    }
    const head = this.referenceOf(node)
    for (let at = head; at !== NONE; at = this.references[at * REFERENCE + NEXT_OF_NODE]!)
      if (this.references[at * REFERENCE + WIRE] === PENDING)
        this.references[at * REFERENCE + WIRE] = NONE
    for (let at = head; at !== NONE; at = this.references[at * REFERENCE + NEXT_OF_NODE]!) {
      // The card of a missing name wires everything that mentions it at once.
      const isWired = this.references[at * REFERENCE + WIRE] !== NONE
      if (this.references[at * REFERENCE + NAME] === NONE || !isWired) this.wire(at)
    }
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

  // References by name

  private define(node: number, name: number): void {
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
    entry: number
  ): number {
    const reference = this.freeReferences.pop() ?? this.referenceEnd++
    const at = reference * REFERENCE
    if (at + REFERENCE > this.references.length)
      this.references = grown(this.references, at + REFERENCE, 0)
    const { references } = this
    references[at + NODE] = node
    references[at + ROW_STYLE] = (row << 2) | style
    references[at + NAME] = name
    references[at + ENTRY] = entry - this.graph.tag[node]!
    references[at + WIRE] = PENDING
    references[at + NEXT_OF_NODE] = this.referenceOf(node)
    this.firstReference[node] = reference
    return reference
  }

  private mention(
    node: number,
    row: number,
    name: number,
    style: ReferenceStyle,
    entry: number
  ): void {
    const reference = this.addReference(node, row, name, style, entry)
    this.fitName(name)
    const head = this.firstMention[name]!
    this.references[reference * REFERENCE + NEXT_OF_NAME] = head
    if (head !== NONE) this.references[head * REFERENCE + PREVIOUS_OF_NAME] = reference
    this.firstMention[name] = reference
  }

  /** Forgets all references of a node, and their wires. */
  private release(node: number): void {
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
    let to: number
    if (name === NONE) {
      // Until it is wired, a reference to steps has their card in the place of the wire.
      to = references[at + WIRE]!
      if (style !== CONTINUES) return
    } else {
      to = this.target[name]!
      if (to === NONE) {
        this.missing.push(name)
        return
      }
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
      : this.graph.tag[references[at + NODE]!]! + references[at + ENTRY]!
  }

  /** Shows a name that nothing in this file has, and wires all that mention it. */
  private mentionCard(name: number, near: number): void {
    const { graph } = this
    const [text, target] = this.namesOf(name)
    const node = graph.addNode(MENTIONED, target || isBuiltIn(text) ? EXTERNAL : EXTERNAL | WARNING)
    graph.setRowCount(node, 1)
    const isEvent = (name & 1) === EVENTS
    graph.setRow(graph.firstRow[node]!, rowBits(isEvent ? EVENT_IN : GROUP_IN, 0))
    graph.sizeNode(node, CARD_WIDTH, heightOf(1))
    this.mentioned.push(node)
    this.owners.set(node, near)
    this.unplaced.push(node)
    this.define(node, name)
  }

  /** The card of an event or a component group. */
  cardOf(name: string, isGroup: boolean): number {
    const id = this.tape.strings.find(name)
    const at = id * 2 + (isGroup ? GROUPS : EVENTS)
    return id < 0 || at >= this.target.length ? NONE : this.target[at]!
  }

  // Places

  private unstack(frame: number): void {
    if (frame !== NONE && this.graph.hasFlag(frame, FRAME)) this.unstacked.add(frame)
  }

  private finish(): void {
    const { graph } = this
    // Only now, because what a name stands for can come later in the file.
    for (const name of this.missing) {
      const mention = this.firstMention[name]!
      if (this.target[name] === NONE && mention !== NONE)
        this.mentionCard(name, this.references[mention * REFERENCE + NODE]!)
    }
    this.missing.length = 0
    // A real card may have taken the place of a mention, or nothing mentions the name any more.
    for (let at = this.mentioned.length - 1; at >= 0; at--) {
      const node = this.mentioned[at]!
      if (graph.firstWire[leftPin(graph.firstRow[node]!)] !== NONE) continue
      this.mentioned.splice(at, 1)
      this.define(node, NONE)
      this.owners.delete(node)
      this.drop(node)
    }
    const { list, count } = this.unstacked
    for (let at = 0; at < count; at++)
      if (graph.hasFlag(list[at]!, FRAME)) this.stackAnew(list[at]!)
    this.unstacked.clear()
    if (this.unplaced.length) this.place()
    this.replaced.clear()
    this.room.settle()
  }

  /** Puts a card somewhere, with everything in it. */
  private move(node: number, x: number, y: number): void {
    this.graph.moveNode(node, x, y)
    if (this.graph.hasFlag(node, FRAME)) this.stack(node)
  }

  /** Puts the components of a frame below each other, in the order of the file. */
  stack(frame: number): void {
    const { graph, tape, cards } = this
    const { box } = graph
    const container = graph.tag[frame]!
    const isCollapsed = graph.hasFlag(frame, COLLAPSED)
    const left = box[frame * 4]!
    const top = box[frame * 4 + 1]!
    const start = FRAME_HEADER + STACK_GAP
    const end = tape.kind(container) === OBJECT ? tape.after(container) : 0
    let total = 0
    for (let at = container + 1; at < end; at = tape.after(at))
      if (cards.of(at) !== NONE) total += box[cards.of(at) * 4 + 3]! + STACK_GAP
    // Higher than wide, because wires leave on the right and cross the columns there.
    const columns = Math.max(1, Math.round(Math.sqrt(total / COLUMN_HEIGHT)))
    let column = 0
    let y = start
    let bottom = start
    for (let at = container + 1; at < end; at = tape.after(at)) {
      const node = cards.of(at)
      if (node === NONE) continue
      const height = box[node * 4 + 3]! + STACK_GAP
      if (column < columns - 1 && y > start && y - start + height / 2 > total / columns) {
        column++
        y = start
      }
      graph.moveNode(node, left + INSET + column * (CARD_WIDTH + STACK_GAP), top + y)
      graph.setFlag(node, HIDDEN, isCollapsed)
      y += height
      bottom = Math.max(bottom, y)
    }
    graph.sizeNode(
      frame,
      isCollapsed ? FRAME_WIDTH : FRAME_WIDTH + column * (CARD_WIDTH + STACK_GAP),
      isCollapsed ? FRAME_HEADER : Math.max(bottom + STACK_GAP, FRAME_HEADER + ROW * 2)
    )
  }

  setCollapsed(node: number, isCollapsed: boolean): void {
    this.graph.setFlag(node, COLLAPSED, isCollapsed)
    this.stackAnew(node)
    this.room.settle()
  }

  /** Stacks components that are others than before, so the frame can get another height. */
  private stackAnew(frame: number): void {
    const before = this.graph.box[frame * 4 + 3]!
    this.stack(frame)
    this.room.note(frame, before)
  }

  /** Uses places that were saved, for the cards there are and those to come. */
  remember({ places, collapsed }: FlowPositions): void {
    for (const [pointer, place] of places) this.remembered.set(pointer, place)
    this.collapsed.clear()
    for (const pointer of collapsed) this.collapsed.add(pointer)
  }

  /** Moves the cards there are to places that were saved. */
  restore(positions: FlowPositions): void {
    this.room.forget()
    this.remember(positions)
    const { graph } = this
    for (const node of this.pointers.keys()) {
      const pointer = this.pointer(node)
      const place = positions.places.get(pointer)
      if (place) graph.moveNode(node, place[0], place[1])
      if (!graph.hasFlag(node, FRAME)) continue
      graph.setFlag(node, COLLAPSED, positions.collapsed.has(pointer))
      this.stack(node)
    }
    for (const node of this.mentioned) {
      const place = positions.places.get(this.mentionKey(node))
      if (place) graph.moveNode(node, place[0], place[1])
    }
  }

  /** Where everything is, to be saved. */
  positions(): { places: Map<string, [number, number]>; collapsed: Set<string> } {
    const { graph } = this
    const collapsed = new Set<string>()
    for (const node of this.pointers.keys())
      if (graph.hasFlag(node, COLLAPSED)) collapsed.add(this.pointer(node))
    return { places: this.placesOf([...this.pointers.keys(), ...this.mentioned]), collapsed }
  }

  /** Where some cards are, by the names that the layout file has for them. */
  placesOf(nodes: Iterable<number>): Map<string, [number, number]> {
    const { box } = this.graph
    const places = new Map<string, [number, number]>()
    for (const node of nodes) {
      const name = this.pointers.has(node) ? this.pointer(node) : this.mentionKey(node)
      places.set(name, [Math.round(box[node * 4]!), Math.round(box[node * 4 + 1]!)])
    }
    return places
  }

  /** Names a card that stands for a name, because nothing in the file has a JSON pointer for it. */
  private mentionKey(node: number): string {
    const name = this.nameOf[node]!
    const text = this.tape.strings.text(name >> 1).replace('\n', ' on ')
    return `${(name & 1) === EVENTS ? 'event' : 'group'} ${text}`
  }

  /** The JSON pointer of what a card shows. A rename changes it. */
  pointer(node: number): string {
    const pointer = this.tape.pointer(this.graph.tag[node]!)
    if (this.pointers.has(node)) this.pointers.set(node, pointer)
    return pointer
  }

  /** Gives every new card a place: the one it had, the one that was asked for, or a free one. */
  private place(): void {
    const { graph, unplaced } = this
    let { nextPlace } = this
    const total = this.pointers.size + this.mentioned.length
    if (!nextPlace && !this.remembered.size && unplaced.length === total) {
      unplaced.length = 0
      this.arrange()
      return
    }
    const rest: number[] = []
    for (const node of unplaced) {
      if (!graph.isLive(node)) continue
      const key = this.pointers.get(node) ?? this.mentionKey(node)
      const place = (!nextPlace || this.replaced.has(key)) && this.remembered.get(key)
      if (place) this.move(node, place[0], place[1])
      else rest.push(node)
    }
    unplaced.length = 0
    if (!nextPlace && rest.length === total) {
      this.arrange()
      return
    }
    // Include cards still waiting for a place: startOf and putNear see them too.
    const { box } = graph
    let lowest = 0
    if (rest.length > 1 && !nextPlace) {
      for (let at = 0; at < graph.nodeCount; at++) {
        const node = graph.order[at]!
        if (graph.parent[node] === NONE)
          lowest = Math.max(lowest, box[node * 4 + 1]! + box[node * 4 + 3]! + CARD_GAP)
      }
    }
    let last = NONE
    for (const node of rest) {
      const owner = this.ownerOf(node)
      if (owner !== NONE && graph.isLive(owner)) {
        const at = owner * 4
        const x = graph.box[at]! + graph.box[at + 2]! + COLUMN_GAP
        this.putNear(node, x, graph.box[at + 1]!, STEPS_REACH)
      } else if (nextPlace) {
        // Somebody chose this place, so the card can cover others. The next card goes below it.
        const { x, y } = nextPlace
        this.move(node, onGrid(x), onGrid(y))
        nextPlace = { x, y: y + box[node * 4 + 3]! + CARD_GAP }
      } else {
        // A unique lowest card of this kind wins startOf and leaves no obstacles below.
        if (
          last !== NONE &&
          last !== node &&
          kindOf(graph.look[last * 2]!) === kindOf(graph.look[node * 2]!)
        )
          this.move(node, onGrid(box[last * 4]!), onGrid(lowest))
        else this.putNear(node, ...this.startOf(node))
      }
      const bottom = box[node * 4 + 1]! + box[node * 4 + 3]! + CARD_GAP
      last = bottom > lowest && this.pointers.has(node) ? node : NONE
      lowest = Math.max(lowest, bottom)
    }
    if (rest.length) this.nextPlace = null
  }

  /** The column where cards of a kind are. */
  private startOf(node: number): [number, number] {
    const { graph } = this
    const kind = kindOf(graph.look[node * 2]!)
    let x = 0
    if (kind === EVENT) x = FRAME_WIDTH + COLUMN_GAP * 2
    else if (kind === GROUP) x = FRAME_WIDTH + CARD_WIDTH * 2 + COLUMN_GAP * 4
    let y = 0
    for (let at = 0; at < graph.nodeCount; at++) {
      const other = graph.order[at]!
      if (other === node || kindOf(graph.look[other * 2]!) !== kind || !this.pointers.has(other))
        continue
      const bottom = graph.box[other * 4 + 1]! + graph.box[other * 4 + 3]! + CARD_GAP
      if (bottom <= y) continue
      x = graph.box[other * 4]!
      y = bottom
    }
    return [x, y]
  }

  /** Moves a card down until it covers nothing, or not at all if that is out of reach. */
  private putNear(node: number, x: number, top: number, reach = Infinity): void {
    const { graph } = this
    const { box, order } = graph
    const width = box[node * 4 + 2]!
    const height = Math.max(box[node * 4 + 3]!, FRAME_HEADER)
    x = onGrid(x)
    let y = top
    for (let isFree = false; !isFree && y - top <= reach;) {
      isFree = true
      for (let at = 0; at < graph.nodeCount; at++) {
        const other = order[at]! * 4
        if (order[at] === node || graph.parent[order[at]!] !== NONE) continue
        if (x >= box[other]! + box[other + 2]! + 20 || box[other]! >= x + width + 20) continue
        if (y >= box[other + 1]! + box[other + 3]! + 20 || box[other + 1]! >= y + height + 20)
          continue
        y = box[other + 1]! + box[other + 3]! + CARD_GAP
        isFree = false
      }
    }
    this.move(node, x, onGrid(y - top <= reach ? y : top))
  }

  /**
   * Arranges all cards the way things happen: what the entity always has, the events that triggers,
   * their steps, and then the groups they add and remove. Most wires run to the right that way, and
   * each card is about as high as what leads to it.
   */
  arrange(): void {
    this.room.forget()
    const { graph } = this
    const { box, order } = graph
    const groups: number[] = []
    const events: number[] = []
    const steps = new Map<number, number[]>()
    let defaults = NONE
    for (let at = 0; at < graph.nodeCount; at++) {
      const node = order[at]!
      const kind = kindOf(graph.look[node * 2]!)
      if (kind === DEFAULTS) defaults = node
      else if (kind === GROUP) groups.push(node)
      else if (kind === EVENT) events.push(node)
      else if (kind !== COMPONENT) {
        const owner = this.ownerOf(node)
        const others = steps.get(owner)
        if (others) others.push(node)
        else steps.set(owner, [node])
      }
    }
    // Columns are as high as they need to be for a picture that is a bit wider than high.
    let total = 0
    for (const node of groups) total += box[node * 4 + 2]! * box[node * 4 + 3]!
    for (const node of events) total += (box[node * 4 + 3]! + CARD_GAP) * CARD_WIDTH * 2
    const limit = Math.max(900, Math.sqrt(total) * 1.1)
    let left = 0
    let right = 0
    let y = 0
    if (defaults !== NONE) {
      this.move(defaults, 0, 0)
      left = right = box[defaults * 4 + 2]! + COLUMN_GAP
    }
    /** Puts a card with all its steps, and returns how far down they go. */
    const put = (node: number, x: number, top: number): number => {
      this.move(node, x, top)
      right = Math.max(right, x + box[node * 4 + 2]!)
      let bottom = top + box[node * 4 + 3]!
      let next = top
      for (const step of steps.get(node) ?? []) {
        const stepBottom = put(step, x + CARD_WIDTH + COLUMN_GAP, next)
        next = stepBottom + CARD_GAP
        bottom = Math.max(bottom, stepBottom)
      }
      steps.delete(node)
      return bottom
    }
    /** Puts cards below each other, in as many columns as they need. */
    const fill = (nodes: readonly number[], gap: number): void => {
      y = 0
      for (const node of nodes) {
        if (y && y + box[node * 4 + 3]! > limit) {
          left = right + gap
          y = 0
        }
        y = put(node, left, y) + CARD_GAP
      }
    }
    /** How high the cards are that lead to one, without those that have no place yet. */
    const sourceOf = (node: number, isPlaced: (from: number) => boolean): number => {
      let sum = 0
      let count = 0
      let wire = graph.firstWire[leftPin(graph.firstRow[node]!)]!
      for (; wire !== NONE; wire = graph.nextWire[wire * 2 + 1]!) {
        const from = graph.wireFrom(wire) >> 1
        if (!isPlaced(graph.nodeOfRow(from))) continue
        sum += graph.pinY(rightPin(from))
        count++
      }
      return count ? sum / count : Infinity
    }
    const sources = new Float64Array(graph.nodeEnd)
    const sort = (nodes: number[], isPlaced: (from: number) => boolean): void => {
      for (const node of nodes) sources[node] = sourceOf(node, isPlaced)
      nodes.sort((a, b) => {
        const first = sources[a]!
        const second = sources[b]!
        return first === second ? graph.tag[a]! - graph.tag[b]! : first - second
      })
    }
    sort(events, from => graph.parent[from] === defaults && defaults !== NONE)
    fill(events, COLUMN_GAP)
    if (events.length) left = right + COLUMN_GAP * 1.5
    sort(groups, from => graph.parent[from] === NONE)
    fill(groups, COLUMN_GAP / 2)
    // What components mention.
    left = right + COLUMN_GAP
    fill([...steps.values()].flat(), COLUMN_GAP)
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

const onGrid = (value: number) => Math.round(value / 20) * 20
const countOf = (count: number, noun: string) => `${count} ${noun}${count === 1 ? '' : 's'}`

/** Whether the game has something with this name, so nobody has to define it. */
const isBuiltIn = (name: string) => name.startsWith('minecraft:')

/** What an event definition consists of, next to what it is for. */
const isPartOfTrigger = (key: string) => key === 'event' || key === 'target'
