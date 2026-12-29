import { FRAME, isRight, kindOf, leftPin, NONE, pinRow } from '@salpland/catena/graph'
import {
  ARRAY,
  changesFor,
  Edits,
  type JsonEdit,
  OBJECT,
  STRING,
  type Tape
} from '@salpland/json-source/tape'
import type { Changes } from '@salpland/pegea/document'
import type { FlowDocument } from './flowDocument'
import {
  ADD_LINK,
  COMPONENT,
  DEFAULTS,
  EVENT,
  EVENT_LINK,
  FIRE,
  GROUP,
  GROUP_IN,
  legalTypes,
  MENTIONED,
  REMOVE_LINK,
  REMOVES,
  ADDS,
  RESPOND,
  STEPS
} from './kinds'

/** A place in a component that can trigger an event, as its schema declares it. */
export interface EventSlot {
  /** Keys from the component down, with `*` for the items of a list. */
  readonly path: readonly string[]
  readonly title: string
  /** Takes `{ "event": ... }`, not only the name. */
  readonly isDefinition: boolean
}

/** What a new wire needs to know from the user first. */
export interface Question {
  /** Which slot of a component triggers the event, or which component of a frame does. */
  readonly kind: 'slot' | 'component'
  /** Without one, it is about the components that the entity always has. */
  readonly node: number
  readonly event: string
  /** What the event does if it has to be added first. */
  readonly creates?: object
  /** The wire that gets another start, which goes once there is an answer. */
  readonly replaces?: number
}

export interface ConnectOptions {
  /** Removes the group instead of adding it, where both are possible. */
  readonly removes?: boolean
}

/** What a row holds that can be typed in its place. */
export interface RowValue {
  readonly kind: 'name' | 'event' | 'weight' | 'text' | 'number' | 'boolean'
  readonly value: string | number | boolean
}

/** Cards on the clipboard, in the same form as in an entity file. */
export interface FlowClip {
  components?: Record<string, unknown>
  component_groups?: Record<string, unknown>
  events?: Record<string, unknown>
}

const SECTIONS: Partial<Record<number, keyof FlowClip>> = {
  [COMPONENT]: 'components',
  [GROUP]: 'component_groups',
  [EVENT]: 'events'
}

/** Everything a graph can do to its file. Each action returns the changes of a single undo step. */
export class FlowActions {
  constructor(readonly flow: FlowDocument) {}

  private get tape(): Tape {
    return this.flow.tape
  }

  legalTypes(pin: number): number {
    return legalTypes(this.flow.graph.pinType(pin), isRight(pin))
  }

  /** The event of another entity is not one that this file can trigger on itself. */
  canTarget(to: number): boolean {
    const { graph } = this.flow
    const target = graph.nodeOfRow(pinRow(to))
    return (
      kindOf(graph.look[target * 2]!) !== MENTIONED ||
      !graph.strings.text(graph.detail[graph.firstRow[target]!]!).startsWith('on ')
    )
  }

  /** Whether a wire of legal types makes sense: it is not there yet, and there is somebody to ask. */
  canConnect(from: number, to: number): boolean {
    const { flow } = this
    const { graph } = flow
    if (flow.isBroken || !this.canTarget(to)) return false
    if (graph.findWire(from, to) !== NONE) return false
    if (graph.pinType(from) === EVENT_LINK) {
      const row = pinRow(from)
      const entry = flow.entryOfRow(row)
      const component = flow.entryOf(graph.nodeOfRow(row))
      if (
        this.tape.kind(entry) === STRING &&
        flow.scalarOwner(
          this.tape.keyText(component),
          this.tape.keyText(entry),
          this.tape.parent(entry)
        )
      )
        return false
    }
    return (
      graph.pinType(from) !== FIRE ||
      kindOf(graph.look[graph.nodeOfRow(pinRow(from)) * 2]!) !== DEFAULTS ||
      this.tape.childCount(graph.tag[graph.nodeOfRow(pinRow(from))]!) > 0
    )
  }

  /** The name of the event or the component group that a pin on the left belongs to. */
  private nameOf(pin: number): string {
    const { graph } = this.flow
    const row = pinRow(pin)
    return graph.strings.text(graph.label[row]!)
  }

  connect(from: number, to: number, options: ConnectOptions = {}): Changes | Question | null {
    const { graph } = this.flow
    const type = graph.pinType(from)
    if (!((legalTypes(type, true) >> graph.pinType(to)) & 1) || !this.canConnect(from, to))
      return null
    const name = this.nameOf(to)
    const isGroup = graph.pinType(to) === GROUP_IN
    const entry = this.flow.entryOfRow(pinRow(from))
    const edits = new Edits(this.tape)
    if (type === RESPOND) {
      if (isGroup) this.changeGroup(edits, entry, name, options.removes === true)
      else this.trigger(edits, entry, name)
    } else if (type === ADD_LINK || type === REMOVE_LINK) this.addName(edits, entry, name)
    else if (type === EVENT_LINK) this.retarget(edits, entry, name)
    else {
      const node = graph.nodeOfRow(pinRow(from))
      const kind = kindOf(graph.look[node * 2]!) === COMPONENT ? 'slot' : 'component'
      if (!isGroup) return { kind, node, event: name }
      // Only events can change groups, so there has to be one between the two.
      const removes = options.removes === true
      const [space, rest] = name.includes(':')
        ? (name.split(':', 2) as [string, string])
        : ['', name]
      const event = this.freeName(
        'events',
        `${space && `${space}:`}${removes ? 'remove' : 'add'}_${rest}`
      )
      return {
        kind,
        node,
        event,
        creates: { [removes ? 'remove' : 'add']: { component_groups: [name] } }
      }
    }
    return edits.isEmpty ? null : edits.finish()
  }

  /** Adds or removes a group in an event or a step. */
  private changeGroup(edits: Edits, block: number, name: string, removes: boolean): void {
    const existing = this.tape.named(block, removes ? 'remove' : 'add')
    if (existing === NONE)
      edits.append(block, removes ? 'remove' : 'add', { component_groups: [name] })
    else this.addName(edits, existing, name)
  }

  /** Adds a name to `{ "component_groups": [...] }` or its short forms, unless it is there. */
  private addName(edits: Edits, response: number, name: string): void {
    const { tape, flow } = this
    const list = flow.groupList(response)
    const kind = tape.kind(list)
    if (kind === ARRAY) {
      for (let at = list + 1; at < tape.after(list); at = tape.after(at))
        if (tape.string(at) === name) return
      edits.append(list, null, name)
    } else if (kind === STRING) {
      const first = tape.string(list)!
      if (first !== name) edits.replace(list, first ? [first, name] : [name])
    } else if (kind === OBJECT) edits.append(list, 'component_groups', [name])
    else edits.replace(list, [name])
  }

  /** Triggers an event. An event has room for one, and for as many as it likes in a sequence. */
  private trigger(edits: Edits, block: number, name: string): void {
    const { tape } = this
    if (tape.named(block, 'trigger') === NONE) {
      edits.append(block, 'trigger', name)
      return
    }
    const sequence = tape.named(block, 'sequence')
    if (sequence !== NONE && tape.kind(sequence) === ARRAY)
      edits.append(sequence, null, { trigger: name })
    else edits.append(block, 'sequence', [{ trigger: name }])
  }

  /** Has something that triggers an event trigger another one, on this entity. */
  private retarget(edits: Edits, definition: number, name: string): void {
    const { tape } = this
    if (tape.kind(definition) === STRING) {
      edits.replace(definition, name)
      return
    }
    edits.replace(tape.named(definition, 'event'), name)
    const target = tape.named(definition, 'target')
    if (target !== NONE && tape.string(target) !== 'self') edits.replace(target, 'self')
  }

  /** Has a wire remove a group instead of adding it, or the other way round. */
  flip(wire: number): Changes | null {
    const { flow } = this
    const { graph } = flow
    const style = graph.wireStyle(wire)
    if ((style !== ADDS && style !== REMOVES) || flow.isBroken) return null
    const name = this.tape.string(flow.entryOfWire(wire))!
    const from = pinRow(graph.wireFrom(wire))
    const response = flow.entryOfRow(from)
    const block = this.tape.parent(response)
    const other = this.tape.named(block, style === ADDS ? 'remove' : 'add')
    const list = flow.groupList(response)
    const isOnly = this.tape.kind(list) !== ARRAY || this.tape.childCount(list) === 1
    const edits = new Edits(this.tape)
    if (isOnly && other === NONE) {
      edits.rename(response, style === ADDS ? 'remove' : 'add')
      return edits.finish()
    }
    // Both happen in the same object, where a comma belongs to only one of them.
    const removed = this.disconnect(wire)
    if (!removed) return null
    if (!isOnly || other < response) {
      this.changeGroup(edits, block, name, style === ADDS)
      return [...edits.finish(), ...removed].sort((a, b) => a.from - b.from)
    }
    this.addName(edits, other, name)
    return [...edits.finish(), ...removed].sort((a, b) => a.from - b.from)
  }

  // Values that are edited on their card

  /** What can be typed in the place of a row, or null if there is more to it than one value. */
  valueOf(row: number): RowValue | null {
    const { flow, tape } = this
    const { graph } = flow
    if (flow.isBroken) return null
    const node = graph.nodeOfRow(row)
    const kind = kindOf(graph.look[node * 2]!)
    const entry = flow.entryOfRow(row)
    if (entry === NONE) return null
    if (!graph.indexOfRow(row)) {
      if (kind === EVENT || kind === GROUP) return { kind: 'name', value: tape.keyText(entry) }
      return kind === COMPONENT ? scalarOf(tape, entry) : null
    }
    const type = graph.pinType(leftPin(row) + 1)
    if (type === EVENT_LINK) {
      const event = tape.kind(entry) === STRING ? entry : tape.named(entry, 'event')
      return { kind: 'event', value: tape.string(event) ?? '' }
    }
    if (type === RESPOND) {
      const weight = tape.named(entry, 'weight')
      const isRandom = tape.keyText(tape.parent(entry)) === 'randomize'
      if (weight === NONE) return isRandom ? { kind: 'weight', value: 1 } : null
      return tape.kind(weight) <= ARRAY
        ? null
        : { kind: 'weight', value: Number(tape.value(weight)) }
    }
    return scalarOf(tape, entry)
  }

  setValue(row: number, value: string | number | boolean): Changes | null {
    const { flow, tape } = this
    const current = this.valueOf(row)
    if (!current || current.value === value) return null
    const entry = flow.entryOfRow(row)
    if (current.kind === 'name') return this.rename(flow.graph.nodeOfRow(row), String(value).trim())
    const edits = new Edits(tape)
    if (current.kind === 'event') {
      if (!String(value).trim()) return null
      const event = tape.kind(entry) === STRING ? entry : tape.named(entry, 'event')
      edits.replace(event, String(value).trim())
    } else if (current.kind === 'weight') {
      const weight = tape.named(entry, 'weight')
      if (weight === NONE) edits.append(entry, 'weight', value)
      else edits.replace(weight, value)
    } else edits.replace(entry, value)
    return edits.finish()
  }

  /** Applies what somebody did in a form for a part of the file. */
  edit(edit: JsonEdit): Changes | null {
    return changesFor(this.tape, edit)
  }

  // Copies

  /** The cards as a part of a file, to be put on the clipboard. */
  copy(nodes: readonly number[]): FlowClip | null {
    const { flow, tape } = this
    const clip: FlowClip = {}
    const chosen = new Set(nodes)
    for (const node of nodes) {
      const section = SECTIONS[kindOf(flow.graph.look[node * 2]!)]
      if (!section || flow.isBroken) continue
      // A frame takes its components along.
      if (section === 'components' && chosen.has(flow.graph.parent[node]!)) continue
      const entry = flow.entryOf(node)
      ;(clip[section] ??= {})[tape.keyText(entry)] = tape.value(entry)
    }
    return Object.keys(clip).length ? clip : null
  }

  /**
   * Adds a copy. Events and groups whose names are taken get new ones, also where the copy mentions
   * them. A component stays what it is, so a frame that has it already keeps its own.
   */
  paste(clip: FlowClip, frame: number): Changes | null {
    const { flow, tape } = this
    if (flow.isBroken || flow.entity === NONE) return null
    const events = new Map<string, string>()
    const groups = new Map<string, string>()
    for (const [names, section] of [
      [events, 'events'],
      [groups, 'component_groups']
    ] as const) {
      // A new name must not be one of the others in the copy either.
      const taken = new Set(Object.keys(clip[section] ?? {}))
      for (const name of [...taken]) {
        const next = this.freeName(section, name, taken)
        if (next === name) continue
        names.set(name, next)
        taken.add(next)
      }
    }
    const edits = new Edits(tape)
    const missing: [string, unknown][] = []
    for (const section of ['components', 'component_groups', 'events'] as const) {
      const isComponents = section === 'components'
      const container = isComponents && frame !== NONE ? flow.entryOf(frame) : this.section(section)
      const members: [string, unknown][] = []
      for (const [name, value] of Object.entries(clip[section] ?? {})) {
        if (isComponents && container !== NONE && tape.named(container, name) !== NONE) continue
        const next = (section === 'events' ? events : groups).get(name)
        members.push([
          isComponents ? name : (next ?? name),
          renamed(flow, value, events, groups, section, name)
        ])
      }
      if (!members.length) continue
      if (container === NONE) missing.push([section, Object.fromEntries(members)])
      else if (tape.kind(container) === OBJECT) edits.appendAll(container, members)
    }
    if (missing.length) edits.appendAll(flow.entity, missing)
    return edits.isEmpty ? null : edits.finish()
  }

  /** Whether something in a slot would be replaced. */
  isSlotUsed(component: number, slot: EventSlot): boolean {
    let entry = this.flow.entryOf(component)
    for (const key of slot.path) {
      if (key === '*') {
        // A list always has room for another item, but a single object can be in its place.
        if (this.tape.kind(entry) === ARRAY) return false
        continue
      }
      entry = this.tape.named(entry, key)
      if (entry === NONE) return false
    }
    return this.tape.kind(entry) !== OBJECT || this.tape.named(entry, 'event') !== NONE
  }

  /** Whether a wire starts in a slot, so that there is nothing to do to get it there. */
  isInSlot(wire: number, component: number, slot: EventSlot): boolean {
    const { flow, tape } = this
    const event = flow.entryOfWire(wire)
    const contains = (entry: number) => entry <= event && event < tape.after(entry)
    let entry = flow.entryOf(component)
    for (const key of slot.path) {
      // It can be any item of a list, and a single object can be in the place of a list.
      if (key === '*' && tape.kind(entry) === ARRAY) return contains(entry)
      if (key !== '*') entry = tape.named(entry, key)
      if (entry === NONE) return false
    }
    if (tape.kind(entry) === OBJECT) entry = tape.named(entry, 'event')
    return entry === event
  }

  /** Answers a question: a slot triggers the event, with everything on the way there. */
  answer({ event, creates }: Question, component: number, slot: EventSlot): Changes | null {
    if (this.flow.isBroken) return null
    const edits = new Edits(this.tape)
    this.fill(edits, this.flow.entryOf(component), slot, event)
    if (edits.isEmpty) return null
    if (creates) this.addTo(edits, 'events', event, creates)
    return edits.finish()
  }

  /** A missing default section can be created, but an existing frame must hold an object. */
  canAddTrigger(frame: number, name?: string): boolean {
    const { flow, tape } = this
    if (flow.isBroken || flow.entity === NONE) return false
    if (frame !== NONE && (!flow.graph.isLive(frame) || !flow.graph.hasFlag(frame, FRAME)))
      return false
    const container = flow.containerOf(frame)
    if (container === NONE) return frame === NONE
    return (
      tape.kind(container) === OBJECT &&
      (name === undefined || tape.named(container, name) === NONE)
    )
  }

  /** Answers a question with a component that the frame does not have yet. */
  answerWithNew(
    question: Question,
    name: string,
    slot: EventSlot,
    starter: unknown
  ): Changes | null {
    const { flow, tape } = this
    if (!this.canAddTrigger(question.node, name)) return null
    const container = flow.containerOf(question.node)
    const edits = new Edits(tape)
    const definition = slot.isDefinition
      ? { event: question.event, target: 'self' }
      : question.event
    const value = merged(starter, wrap(slot.path, definition))
    if (!slot.isDefinition && slot.path.at(-1) === 'spawn_event') {
      let parent = value
      for (const key of slot.path.slice(0, -1)) {
        if (!parent || typeof parent !== 'object') break
        parent = (parent as Record<string, unknown>)[key === '*' ? '0' : key]
      }
      if (parent && typeof parent === 'object' && flow.scalarOwner(name, 'spawn_event', parent))
        return null
    }
    if (container === NONE) this.addTo(edits, 'components', name, value)
    else edits.append(container, name, value)
    if (question.creates) this.addTo(edits, 'events', question.event, question.creates)
    return edits.finish()
  }

  private fill(edits: Edits, component: number, slot: EventSlot, event: string): void {
    const { tape } = this
    let entry = component
    let value: unknown = slot.isDefinition ? { event, target: 'self' } : event
    for (let index = 0; index < slot.path.length; index++) {
      const key = slot.path[index]!
      const isList = key === '*'
      // A single object can stand in for a list of one.
      if (isList && tape.kind(entry) === OBJECT) continue
      if (
        !slot.isDefinition &&
        index === slot.path.length - 1 &&
        this.flow.scalarOwner(tape.keyText(component), key, entry)
      )
        return
      const next = isList ? NONE : tape.named(entry, key)
      const fits = isList ? tape.kind(entry) === ARRAY : tape.kind(entry) === OBJECT
      if (next !== NONE && fits) {
        entry = next
        continue
      }
      value = wrap(slot.path.slice(index + 1), value)
      if (fits) edits.append(entry, isList ? null : key, value)
      else edits.replace(entry, isList ? [value] : { [key]: value })
      return
    }
    if (tape.kind(entry) === OBJECT && slot.isDefinition) {
      const existing = tape.named(entry, 'event')
      if (existing === NONE) {
        edits.append(entry, 'event', event)
      } else this.retarget(edits, entry, event)
    } else edits.replace(entry, value)
  }

  /** Removes what a wire stands for, and what makes no sense without it. */
  disconnect(wire: number): Changes | null {
    const { flow, tape } = this
    const { graph } = flow
    const entry = flow.entryOfWire(wire)
    if (entry === NONE || flow.isBroken) return null
    const edits = new Edits(tape)
    const response = flow.entryOfRow(pinRow(graph.wireFrom(wire)))
    const style = graph.wireStyle(wire)
    if (style === ADDS || style === REMOVES) {
      const list = flow.groupList(response)
      const isLast = tape.kind(list) !== ARRAY || tape.childCount(list) === 1
      const isAll = list === response || tape.childCount(response) === 1
      if (!isLast) edits.remove(entry)
      else if (isAll) edits.remove(response)
      else edits.remove(list)
    } else this.removeTrigger(edits, response, entry)
    return edits.finish()
  }

  /** An event definition goes as a whole, unless there is more in it. */
  private removeTrigger(edits: Edits, definition: number, event: number): void {
    const { tape } = this
    edits.remove(
      tape.kind(definition) === OBJECT && hasOther(tape, definition) ? event : definition
    )
  }

  /**
   * Gives a wire other ends. Null means that both parts of the edit are in the same place, so that
   * the wire has to be removed before a new one is drawn.
   */
  rewire(wire: number, from: number, to: number): Changes | Question | null {
    if (from === this.flow.graph.wireFrom(wire)) {
      const redirected = this.redirect(wire, to)
      if (redirected) return redirected
    }
    const added = this.connect(from, to)
    if (!added) return null
    if ('kind' in added) return { ...added, replaces: wire }
    const removed = this.disconnect(wire)
    if (!removed) return null
    const changes = [...removed, ...added].sort((a, b) => a.from - b.from || a.to - b.to)
    // Commas belong to both sides, so parts that touch each other do not count as separate.
    for (let at = 1; at < changes.length; at++)
      if (changes[at]!.from <= changes[at - 1]!.to) return null
    return changes
  }

  /** Has a wire end at another pin, and leaves everything around it as it is. */
  redirect(wire: number, to: number): Changes | null {
    const { flow } = this
    const { graph } = flow
    const from = graph.wireFrom(wire)
    const isLegal = (legalTypes(graph.pinType(from), true) >> graph.pinType(to)) & 1
    if (!isLegal || flow.entryOfWire(wire) === NONE || !this.canConnect(from, to)) return null
    const edits = new Edits(this.tape)
    const style = graph.wireStyle(wire)
    if (style === ADDS || style === REMOVES) edits.replace(flow.entryOfWire(wire), this.nameOf(to))
    else this.retarget(edits, flow.entryOfRow(pinRow(from)), this.nameOf(to))
    return edits.finish()
  }

  // Cards

  /** A name that nothing in the section has yet, and that is not taken by something else. */
  freeName(
    section: 'events' | 'component_groups',
    base: string,
    taken?: ReadonlySet<string>
  ): string {
    const container = this.section(section)
    const isFree = (name: string) => container === NONE || this.tape.named(container, name) === NONE
    if (isFree(base)) return base
    let index = 2
    while (!isFree(`${base}_${index}`) || taken?.has(`${base}_${index}`)) index++
    return `${base}_${index}`
  }

  private section(name: string): number {
    return this.tape.named(this.flow.entity, name)
  }

  /** Adds an event or a component group, or a component to the default ones. */
  addMember(
    section: 'events' | 'component_groups' | 'components',
    name: string,
    value: unknown
  ): Changes | null {
    const { flow, tape } = this
    if (flow.isBroken || flow.entity === NONE) return null
    const container = this.section(section)
    if (
      container !== NONE &&
      (tape.kind(container) !== OBJECT || tape.named(container, name) !== NONE)
    )
      return null
    const edits = new Edits(tape)
    this.addTo(edits, section, name, value)
    return edits.finish()
  }

  private addTo(edits: Edits, section: string, name: string, value: unknown): void {
    const container = this.section(section)
    if (container === NONE) edits.append(this.flow.entity, section, { [name]: value })
    else edits.append(container, name, value)
  }

  /** Adds a component to a group, or to those that the entity always has. */
  addComponent(frame: number, name: string, value: unknown): Changes | null {
    const container = this.flow.entryOf(frame)
    if (
      this.flow.isBroken ||
      this.tape.kind(container) !== OBJECT ||
      this.tape.named(container, name) !== NONE
    )
      return null
    const edits = new Edits(this.tape)
    edits.append(container, name, value)
    return edits.finish()
  }

  /** The event or step behind a row, for responses that are added to it. */
  blockOf(row: number): number {
    const { graph } = this.flow
    const node = graph.nodeOfRow(row)
    const kind = kindOf(graph.look[node * 2]!)
    if (kind === EVENT) return this.flow.entryOf(node)
    if (kind !== STEPS) return NONE
    for (let at = row; at >= graph.firstRow[node]!; at--)
      if (graph.pinType(at * 2 + 1) === RESPOND) return this.flow.entryOfRow(at)
    return NONE
  }

  /** Adds a response to an event or a step. */
  addResponse(row: number, name: string, value: unknown): Changes | null {
    const block = this.blockOf(row)
    if (block === NONE || this.flow.isBroken || this.tape.named(block, name) !== NONE) return null
    const edits = new Edits(this.tape)
    edits.append(block, name, value)
    return edits.finish()
  }

  /** Adds a step to a card of steps. */
  addStep(node: number): Changes | null {
    const list = this.flow.entryOf(node)
    if (this.flow.isBroken || this.tape.kind(list) !== ARRAY) return null
    const hasWeight =
      this.tape.after(list) > list + 1 && this.tape.named(list + 1, 'weight') !== NONE
    const edits = new Edits(this.tape)
    edits.append(list, null, hasWeight ? { weight: 1 } : {})
    return edits.finish()
  }

  /** Renames an event or a group with everything in the file that mentions it. */
  rename(node: number, name: string): Changes | null {
    const { flow, tape } = this
    const { graph } = flow
    const kind = kindOf(graph.look[node * 2]!)
    const entry = flow.entryOf(node)
    if (
      flow.isBroken ||
      !name ||
      (kind !== EVENT && kind !== GROUP) ||
      tape.keyText(entry) === name
    )
      return null
    if (tape.named(tape.parent(entry), name) !== NONE) return null
    const edits = new Edits(tape)
    edits.rename(entry, name)
    if (flow.cardOf(tape.keyText(entry), kind === GROUP) === node)
      for (
        let wire = graph.firstWire[leftPin(graph.firstRow[node]!)]!;
        wire !== NONE;
        wire = graph.nextWire[wire * 2 + 1]!
      ) {
        const mention = flow.entryOfWire(wire)
        if (mention !== NONE) edits.replace(mention, name)
      }
    return edits.finish()
  }

  /**
   * Deletes cards, and what mentions the events and groups among them, so that nothing in the file
   * refers to something that is gone.
   */
  remove(nodes: readonly number[]): Changes | null {
    const { flow, tape } = this
    const { graph } = flow
    if (flow.isBroken) return null
    const removed: number[] = []
    for (const node of nodes) {
      const kind = kindOf(graph.look[node * 2]!)
      if (kind !== DEFAULTS && kind !== MENTIONED) removed.push(flow.entryOf(node))
    }
    const pins = nodes
      .filter(node => {
        const kind = kindOf(graph.look[node * 2]!)
        const isNamed = kind === EVENT || kind === GROUP
        return isNamed && flow.cardOf(tape.keyText(flow.entryOf(node)), kind === GROUP) === node
      })
      .map(node => leftPin(graph.firstRow[node]!))
    removed.push(...this.mentions(pins))
    return this.removeEntries(removed)
  }

  /** Removes what all wires at a pin stand for. */
  disconnectAll(pin: number): Changes | null {
    const { flow } = this
    const { graph } = flow
    const wire = graph.firstWire[pin]!
    if (wire === NONE || flow.isBroken) return null
    if (!isRight(pin)) return this.removeEntries(this.mentions([pin]))
    const style = graph.wireStyle(wire)
    return style === ADDS || style === REMOVES
      ? this.removeEntries([flow.entryOfRow(pinRow(pin))])
      : this.disconnect(wire)
  }

  /** What has to go for nothing to refer to some events and groups. */
  private mentions(pins: readonly number[]): number[] {
    const { flow, tape } = this
    const { graph } = flow
    const mentions: { entry: number; response: number; style: number }[] = []
    for (const pin of pins)
      for (let wire = graph.firstWire[pin]!; wire !== NONE; wire = graph.nextWire[wire * 2 + 1]!) {
        const entry = flow.entryOfWire(wire)
        if (entry === NONE) continue
        const response = flow.entryOfRow(pinRow(graph.wireFrom(wire)))
        mentions.push({ entry, response, style: graph.wireStyle(wire) })
      }
    // Lists that lose all of their names go as a whole.
    const lists = new Map<number, number>()
    for (const { response, style } of mentions)
      if (style === ADDS || style === REMOVES) lists.set(response, (lists.get(response) ?? 0) + 1)
    return mentions.map(({ entry, response, style }) => {
      if (style !== ADDS && style !== REMOVES)
        return tape.kind(response) !== OBJECT || !hasOther(tape, response) ? response : entry
      const list = flow.groupList(response)
      const count = tape.kind(list) === ARRAY ? tape.childCount(list) : 1
      if (lists.get(response)! < count) return entry
      return list === response || tape.childCount(response) === 1 ? response : list
    })
  }

  /** Removes entries, leaving out those in others that are removed as well. */
  removeEntries(entries: readonly number[]): Changes | null {
    const { tape } = this
    const sorted = [...new Set(entries)].sort((a, b) => a - b)
    const kept: number[] = []
    let end = 0
    for (const entry of sorted) {
      if (entry < end) continue
      kept.push(entry)
      end = tape.after(entry)
    }
    if (!kept.length) return null
    const groups = new Map<number, number[]>()
    for (const entry of kept) {
      const parent = tape.parent(entry)
      const siblings = groups.get(parent)
      if (siblings) siblings.push(entry)
      else groups.set(parent, [entry])
    }
    const edits = new Edits(tape)
    for (const [parent, siblings] of groups) edits.removeAll(parent, siblings)
    return edits.finish()
  }

  /** Moves components to another group. Those that it has already stay where they are. */
  moveComponents(nodes: readonly number[], frame: number): Changes | null {
    const { flow, tape } = this
    const container = flow.entryOf(frame)
    if (flow.isBroken || !flow.graph.hasFlag(frame, FRAME) || tape.kind(container) !== OBJECT)
      return null
    const moved = nodes
      .filter(
        node =>
          kindOf(flow.graph.look[node * 2]!) === COMPONENT && flow.graph.parent[node] !== frame
      )
      .map(node => flow.entryOf(node))
      .filter(entry => tape.named(container, tape.keyText(entry)) === NONE)
      .sort((a, b) => a - b)
    if (!moved.length) return null
    const edits = new Edits(tape)
    edits.appendAll(
      container,
      moved.map(entry => [tape.keyText(entry), edits.copy(entry)] as const)
    )
    const groups = new Map<number, number[]>()
    for (const entry of moved) {
      const parent = tape.parent(entry)
      groups.set(parent, [...(groups.get(parent) ?? []), entry])
    }
    for (const [parent, siblings] of groups) edits.removeAll(parent, siblings)
    return edits.finish()
  }
}

function hasOther(tape: Tape, definition: number): boolean {
  for (let at = definition + 1; at < tape.after(definition); at = tape.after(at))
    if (!['event', 'target', 'filters'].includes(tape.keyText(at))) return true
  return false
}

/** The value with everything around it that a path asks for. */
function wrap(path: readonly string[], value: unknown): unknown {
  return path.reduceRight<unknown>(
    (inner, key) => (key === '*' ? [inner] : { [key]: inner }),
    value
  )
}

/** A starter value of a component with a slot put into it. */
function merged(starter: unknown, value: unknown): unknown {
  const isObject = (part: unknown): part is Record<string, unknown> =>
    !!part && typeof part === 'object' && !Array.isArray(part)
  if (!isObject(starter) || !isObject(value)) return value
  const result = { ...starter }
  for (const [key, part] of Object.entries(value)) result[key] = merged(result[key], part)
  return result
}

function scalarOf(tape: Tape, entry: number): RowValue | null {
  if (tape.kind(entry) === STRING) return { kind: 'text', value: tape.string(entry)! }
  if (tape.kind(entry) <= ARRAY) return null
  const value = tape.value(entry)
  if (typeof value === 'boolean') return { kind: 'boolean', value }
  return typeof value === 'number' ? { kind: 'number', value } : null
}

/** A value that mentions events and groups by their new names. */
function renamed(
  flow: FlowDocument,
  value: unknown,
  events: ReadonlyMap<string, string>,
  groups: ReadonlyMap<string, string>,
  section: keyof FlowClip,
  name: string
): unknown {
  const path: (string | null)[] = []
  function visit(item: unknown, component: string | null, key = '', parent?: object): unknown {
    if (typeof item === 'string') {
      if (component && flow.isScalarSlot(component, path)) {
        if (parent && flow.scalarOwner(component, key, parent)) return item
        return events.get(item) ?? item
      }
      if (key === 'event' || key === 'trigger') {
        const target = (parent as { target?: unknown } | undefined)?.target
        if (key === 'event' && typeof target === 'string' && target !== 'self') return item
        return events.get(item) ?? item
      }
      // Short forms of add and remove contain group names directly.
      if (key === 'component_groups' || key === 'add' || key === 'remove')
        return groups.get(item) ?? item
      return item
    }
    if (!item || typeof item !== 'object') return item
    if (Array.isArray(item)) {
      path.push(null)
      const result = item.map(child =>
        visit(child, component, typeof child === 'string' ? key : '', item)
      )
      path.pop()
      return result
    }
    return Object.fromEntries(
      Object.entries(item).map(([field, child]) => {
        path.push(field)
        const result = visit(child, component, field, item)
        path.pop()
        return [field, result]
      })
    )
  }
  if (section === 'component_groups' && value && typeof value === 'object' && !Array.isArray(value))
    return Object.fromEntries(
      Object.entries(value).map(([field, child]) => [field, visit(child, field)])
    )
  return visit(value, section === 'components' ? name : null)
}
