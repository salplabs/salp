import { ARRAY, NONE } from '@salplabs/json-source/tape'
import type { FormEntries } from './formEntries'
import type { FormOptions } from './formDocument'

/** What opens by itself in a file that nobody has opened before: about as much as a screen shows. */
const FIRST_ROWS = 60

/** The portion of the JSON tree that stays open as edits move its entries. */
export class FormTree {
  private base: string
  readonly outermost: string | undefined
  private baseHandle = NONE
  /** The group that a paged form shows. */
  page: string
  private pageHandle = NONE
  /** Nothing has been opened yet, because there was nothing. */
  private isFresh: boolean
  /** The form shows more than it has started with. */
  isWide = false

  constructor(
    private readonly values: FormEntries,
    options: FormOptions
  ) {
    this.base = options.root ?? ''
    this.outermost = options.outermost
    this.page = options.page ?? this.base
    this.isFresh = !options.open
    if (options.open) this.openAll(options.open)
    else this.openFirst()
    if (this.outermost !== undefined && !options.isPaged) this.openAll([this.base])
  }

  /** The value that the form is for, wherever it goes. */
  findBase(): number {
    const { base, baseHandle } = this
    const { tape } = this.values
    if (!base) return tape.count ? 0 : NONE
    let entry = this.values.entryOf(baseHandle)
    // Something with the same name takes its place, but the next item of a list is another value.
    if (entry !== NONE || (baseHandle !== NONE && /\/\d+(\/|$)/.test(base))) return entry
    entry = tape.find(base)
    if (entry !== NONE) this.baseHandle = this.values.handleOf(entry)
    return entry
  }

  widen(root: number): void {
    const { tape } = this.values
    const around = tape.parent(root)
    this.base = tape.pointer(around)
    this.baseHandle = this.values.handleOf(around)
    this.isFresh = false
    this.isWide = true
    this.values.open(around)
  }

  enter(entry: number): void {
    this.page = this.values.tape.pointer(entry)
    this.pageHandle = NONE
  }

  root(isPage: boolean): number {
    const top = this.findBase()
    if (!isPage || top === NONE) return top
    const { tape } = this.values
    let entry = this.values.entryOf(this.pageHandle)
    // findAll stops at the closest surviving ancestor if the page is gone.
    if (entry === NONE) {
      tape.findAll([this.page], at => {
        entry = at
      })
      if (entry < top || entry >= tape.after(top)) entry = top
      else if (entry !== top && tape.kind(entry) > ARRAY) entry = tape.parent(entry)
    }
    this.pageHandle = this.values.handleOf(entry)
    this.page = tape.pointer(entry)
    return entry
  }

  /** Opens a group and everything around it. */
  openAround(entry: number): void {
    for (let at = entry; at !== NONE; at = this.values.tape.parent(at)) this.values.open(at)
  }

  private openAll(pointers: readonly string[]): void {
    this.values.tape.findAll(pointers, (entry, isThere) => {
      if (isThere && this.values.tape.kind(entry) <= ARRAY) this.values.open(entry)
    })
  }

  /** Opens groups level by level, as long as everything fits on a screen. */
  openFirst(): void {
    if (!this.isFresh) return
    const { tape } = this.values
    const root = this.findBase()
    if (root === NONE || tape.kind(root) > ARRAY) return
    this.isFresh = false
    let count = tape.childCount(root)
    const waiting = [root]
    for (let next = 0; next < waiting.length; next++) {
      const group = waiting[next]!
      for (let at = group + 1; at < tape.after(group); at = tape.after(at)) {
        if (tape.kind(at) > ARRAY || tape.after(at) === at + 1) continue
        const inner = tape.childCount(at)
        if (count + inner > FIRST_ROWS) continue
        count += inner
        this.values.open(at)
        waiting.push(at)
      }
    }
  }
}
