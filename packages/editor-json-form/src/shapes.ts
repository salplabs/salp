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
  readonly keys: Int32Array
  /** The same numbers in their order, to find one in a few steps, and the places of these. */
  private readonly sorted: Int32Array
  private readonly places: Uint16Array

  constructor(
    readonly schema: FormSchema,
    names: Strings
  ) {
    const { properties } = schema
    this.keys = new Int32Array(properties.length)
    for (let index = 0; index < properties.length; index++) {
      const property = properties[index]!
      this.keys[index] = names.id(property.name)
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

  constructor(private readonly names: Strings) {}

  of(schema: FormSchema): Shape {
    let shape = this.shapes.get(schema)
    if (!shape) this.shapes.set(schema, (shape = new Shape(schema, this.names)))
    return shape
  }
}
