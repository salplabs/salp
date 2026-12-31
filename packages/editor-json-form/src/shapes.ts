import type { Strings } from '@salplabs/columns'
import {
  emptyFormSchema,
  isSuggested,
  titleOf,
  type FormProperty,
  type FormSchema
} from './formSchema'

/**
 * What a form keeps asking about the members that one kind of group can have. A file has thousands
 * of groups, but only a few kinds of them, so each question is answered once per kind.
 */
export class Members {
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
  /** The shapes of the members by their places, as far as the file has them. */
  private readonly shapes: Shape[] = []
  private other: Shape | undefined

  constructor(
    private readonly schema: FormSchema,
    private readonly names: Strings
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

  /** The place of a listed member, or -1. */
  private placeOf(key: number): number {
    const { sorted } = this
    let at = 0
    for (let rest = sorted.length; rest > 1;) {
      const half = rest >> 1
      if (sorted[at + half]! <= key) at += half
      rest -= half
    }
    return sorted[at] === key ? this.places[at]! : -1
  }

  /** The listed member with a name. */
  property(key: number): FormProperty | undefined {
    return this.schema.properties[this.placeOf(key)]
  }

  /** What a member has to look like. */
  of(key: number): Shape | null {
    const place = this.placeOf(key)
    const { schema, names } = this
    if (place >= 0)
      return (this.shapes[place] ??= new Shape(schema.properties[place]!.schema, names))
    return schema.dynamic && (this.other ??= new Shape(schema.dynamic.schema, names))
  }

  matches(index: number, name: RegExp, title: RegExp): boolean {
    const property = this.schema.properties[index]!
    if (name.test(property.name)) return true
    const label = titleOf(property)
    return !!label && title.test(label)
  }
}

/**
 * A schema in one form. It leads to those of its members and items, so going from a group to what
 * is in it takes no search for what is known about a schema.
 */
export class Shape {
  constructor(
    readonly schema: FormSchema,
    private readonly names: Strings,
    private known?: Members,
    private items?: Shape
  ) {}

  get members(): Members {
    return (this.known ??= new Members(this.schema, this.names))
  }

  /** What a member has to look like, or an item for -1. */
  member(key: number): Shape | null {
    const { items, properties, dynamic } = this.schema
    if (key < 0) return items && (this.items ??= new Shape(items, this.names))
    return properties.length || dynamic ? this.members.of(key) : null
  }
}

/** What the language server said about some groups that are all alike. */
export interface Kind {
  /** What it said: about the group, or about the items if the group is a list. */
  readonly source: FormSchema
  readonly isList: boolean
  /** What the group around the lists says about them, if that is something about their items. */
  readonly declared: Shape | null
  readonly members: Members
  readonly shape: Shape
  /** How many groups there are, and the place among all kinds. */
  uses: number
  at: number
}

/**
 * The kinds of groups that a form has right now. Every group holds on to its own, and a kind goes
 * with the last of them. There are only a few, so a new group finds its kind by looking at all.
 */
export class Kinds {
  private readonly all: Kind[] = []

  constructor(private readonly names: Strings) {}

  get count(): number {
    return this.all.length
  }

  take(source: FormSchema, isList: boolean, declared: Shape | null): Kind {
    const { all, names } = this
    let members: Members | undefined
    for (let at = 0; at < all.length; at++) {
      const kind = all[at]!
      if (kind.source !== source) continue
      if (kind.isList === isList && kind.declared === declared) {
        kind.uses++
        return kind
      }
      members = kind.members
    }
    members ??= new Members(source, names)
    const shape = isList
      ? listOf(source, declared, members, names)
      : new Shape(source, names, members)
    const kind = { source, isList, declared, members, shape, uses: 1, at: all.length }
    all.push(kind)
    return kind
  }

  release(kind: Kind): void {
    if (--kind.uses) return
    const last = this.all.pop()!
    if (last === kind) return
    this.all[kind.at] = last
    last.at = kind.at
  }
}

/**
 * A list whose items have the members of `source`, and everything else of what the group around the
 * list says about them, such as choices for those that are texts.
 */
function listOf(source: FormSchema, declared: Shape | null, members: Members, names: Strings) {
  const { properties, dynamic } = source
  const items = declared ? { ...declared.schema.items!, properties, dynamic } : source
  const list = declared
    ? { ...declared.schema, items }
    : emptyFormSchema({ types: ['array'], items })
  return new Shape(list, names, undefined, new Shape(items, names, members))
}
