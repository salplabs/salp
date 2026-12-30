import type { Tape } from '@salpland/json-source/tape'
import type { Strings } from '@salpland/columns'
import { isSuggested, titleOf, type FormProperty, type FormSchema } from './formSchema'

/**
 * What a form keeps asking about one kind of group. A file has thousands of groups, but only a few
 * kinds of them, so each question is answered once per kind.
 */
export class Shape {
  /** The members that have to be there, and those worth offering, by their place in the schema. */
  readonly required: number[] = []
  readonly suggested: number[] = []
  /** Both of them, for those who want to see everything. */
  readonly shown: number[] = []
  /** The names of the members, as the numbers that the tape has for them. */
  private readonly keys: Int32Array
  /** The same numbers in their order, to find one in a few steps, and the places of these. */
  private readonly sorted: Int32Array
  private readonly places: Uint16Array

  constructor(
    readonly schema: FormSchema,
    private readonly shapes: Shapes
  ) {
    const { properties } = schema
    this.keys = new Int32Array(properties.length)
    for (let index = 0; index < properties.length; index++) {
      const property = properties[index]!
      this.keys[index] = shapes.names.id(property.name)
      const isOffered = isSuggested(property)
      if (isOffered) this.suggested.push(index)
      if (property.required) this.required.push(index)
      if (isOffered || property.required) this.shown.push(index)
    }
    const { keys } = this
    this.places = Uint16Array.from(keys.keys()).sort((a, b) => keys[a]! - keys[b]!)
    this.sorted = keys.toSorted()
  }

  /** The listed member with a name. */
  property(key: number): FormProperty | undefined {
    const { sorted } = this
    let at = 0
    for (let rest = sorted.length; rest > 1;) {
      const half = rest >> 1
      if (sorted[at + half]! <= key) at += half
      rest -= half
    }
    return sorted[at] === key ? this.schema.properties[this.places[at]!] : undefined
  }

  /** What a member has to look like, or an item for -1. */
  member(key: number): FormSchema | null {
    if (key < 0) return this.schema.items
    return this.property(key)?.schema ?? this.schema.dynamic?.schema ?? null
  }

  /** Remembers which members a group has, for {@link has}. */
  visit(tape: Tape, group: number): void {
    this.shapes.visit(tape, group)
  }

  /** Whether the group that was visited last has a member. */
  has(place: number): boolean {
    return this.shapes.has(this.keys[place]!)
  }

  matches(index: number, name: RegExp, title: RegExp): boolean {
    const property = this.schema.properties[index]!
    if (name.test(property.name)) return true
    const label = titleOf(property)
    return !!label && title.test(label)
  }
}

/** The kinds of groups that a form has met. */
export class Shapes {
  private readonly shapes = new WeakMap<FormSchema, Shape>()
  /** For each name, the last group that was looked at with such a member. */
  private seen = new Int32Array(0)
  private look = 0

  constructor(readonly names: Strings) {}

  of(schema: FormSchema): Shape {
    let shape = this.shapes.get(schema)
    if (!shape) this.shapes.set(schema, (shape = new Shape(schema, this)))
    return shape
  }

  visit(tape: Tape, group: number): void {
    const { size } = this.names
    if (size > this.seen.length) this.seen = new Int32Array(size + (size >> 1))
    const { seen } = this
    const look = ++this.look
    const end = tape.after(group)
    for (let at = group + 1; at < end; at = tape.after(at)) seen[tape.key(at)] = look
  }

  has(key: number): boolean {
    return this.seen[key] === this.look
  }
}
