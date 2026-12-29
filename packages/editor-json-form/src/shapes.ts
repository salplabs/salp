import type { Names, Tape } from '@salpland/json-source/tape'
import { isSuggested, propertyOf, titleOf, type FormProperty, type FormSchema } from './formSchema'

const NO_PROPERTY = -1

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
  /** The place of a member by the number of its name, as far as anybody asked. */
  private readonly places = new Map<number, number>()
  private readonly properties: readonly FormProperty[]
  private readonly members: FormSchema[] = []
  /** The last group that was looked at in which a member was there. */
  private readonly seen: Int32Array
  private look = 0
  private query = ''
  private matching: number[] = []

  constructor(
    readonly schema: FormSchema,
    private readonly names: Names
  ) {
    const { properties } = schema
    this.properties = properties
    this.seen = new Int32Array(properties.length)
    for (let index = 0; index < properties.length; index++) {
      const property = properties[index]!
      const isOffered = isSuggested(property)
      if (isOffered) this.suggested.push(index)
      if (property.required) this.required.push(index)
      if (isOffered || property.required) this.shown.push(index)
    }
  }

  private placeOf(key: number): number {
    let place = this.places.get(key)
    if (place === undefined) {
      const property = propertyOf(this.schema, this.names.text(key))
      place = property ? this.properties.indexOf(property) : NO_PROPERTY
      this.places.set(key, place)
    }
    return place
  }

  /** What a member has to look like, or an item for -1. */
  member(key: number): FormSchema | null {
    if (key < 0) return this.schema.items
    const place = this.placeOf(key)
    return place === NO_PROPERTY
      ? (this.schema.dynamic?.schema ?? null)
      : (this.members[place] ??= this.properties[place]!.schema)
  }

  /** Remembers which members a group has, for {@link has}. */
  visit(tape: Tape, group: number): void {
    this.look++
    const end = tape.after(group)
    for (let at = group + 1; at < end; at = tape.after(at)) {
      const place = this.placeOf(tape.key(at))
      if (place !== NO_PROPERTY) this.seen[place] = this.look
    }
  }

  /** Whether the group that was visited last has a member. */
  has(place: number): boolean {
    return this.seen[place] === this.look
  }

  /** The members worth offering whose name contains what somebody is looking for. */
  search(query: string): readonly number[] {
    if (query !== this.query) {
      this.query = query
      const name = query.replaceAll(' ', '_')
      this.matching = this.suggested.filter(index => {
        const property = this.properties[index]!
        return (
          property.name.toLowerCase().includes(name) ||
          !!titleOf(property)?.toLowerCase().includes(query)
        )
      })
    }
    return this.matching
  }
}

/** The kinds of groups that a form has met. */
export class Shapes {
  private readonly shapes = new WeakMap<FormSchema, Shape>()
  private last: Shape | null = null

  constructor(private readonly names: Names) {}

  of(schema: FormSchema): Shape {
    if (this.last?.schema === schema) return this.last
    let shape = this.shapes.get(schema)
    if (!shape) this.shapes.set(schema, (shape = new Shape(schema, this.names)))
    return (this.last = shape)
  }
}
