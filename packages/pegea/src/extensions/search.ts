import { countBefore, MarkBuffer, MarkSet } from '../marks/markSet'
import { mapPosition, type Change } from '../model/changes'
import type { Update } from '../model/document'
import { createSelection, mainRange, rangeFrom, rangeTo } from '../model/selection'
import type { EditorView } from '../view/editorView'
import { defineColor, defineMark, markValue, OUTLINE, paintOf } from '../view/palette'
import { LOOK_AHEAD, Matcher, WINDOW, type SearchQuery } from './matcher'
import { VisibleMarks } from '../features/visibleMarks'

const MATCH = markValue(defineMark({ place: 'text', paint: paintOf(defineColor('match')) }), 0)
const SELECTED = markValue(
  defineMark({ place: 'text', paint: paintOf(defineColor('match-selected'), OUTLINE) }),
  0
)

/** How long a part of the search may take before the page gets its turn. */
const SLICE_MS = 1
/** After an edit during a search, it starts over once typing pauses for this long. */
const RESTART_MS = 150
/** More matches than this are only looked for where the user goes. */
const MOST_MATCHES = 100_000
/** More changed text than this is searched in the background. */
const LARGEST_EDIT = 1 << 18
/** More carets than this are of no use, but would slow every key down. */
const MOST_CARETS = 10_000
/** Replacements this close to each other become one change once there are many. */
const FEW_REPLACEMENTS = 1000
const NEAR = 64

interface Match {
  readonly from: number
  readonly to: number
}

const found = new MarkBuffer()

/**
 * Finds text and keeps its places up to date. What is visible comes first, then everything else in
 * the background. After that, an edit only has its own lines searched again.
 */
export class Search {
  private matcher = new Matcher({ text: '' })
  private readonly matches = new MarkSet()
  private readonly selected = new MarkSet()
  /** Matches that are visible but not known to `matches` yet. */
  private readonly near: VisibleMarks
  /** Matches that start before this are known. Beyond the text, there are no others. */
  private knownTo = 0
  private pending = new MarkBuffer()
  private timer: ReturnType<typeof setTimeout> | undefined
  private readonly cleanups: (() => void)[]
  private readonly scopes: { from: number; to: number }[] = []
  get hasSelection(): boolean {
    return this.scopes.length > 0
  }
  private current: SearchQuery = { text: '' }
  /** Called when there are more or fewer matches, or another one is selected. */
  onChange: (() => void) | undefined

  constructor(private readonly view: EditorView) {
    for (const range of view.model.selection.ranges) {
      const from = rangeFrom(range),
        to = rangeTo(range)
      if (from < to) this.scopes.push({ from, to })
    }
    this.cleanups = [
      view.showMarks(this.matches),
      view.showMarks(this.selected),
      view.model.subscribe(update => this.updated(update))
    ]
    this.near = new VisibleMarks(view, (from, to, marks) => {
      const start = Math.max(from, this.knownTo)
      if (start >= to) return
      this.matcher.find(view.model.text, start, to, marks)
      marks.value.fill(MATCH, 0, marks.length)
    })
  }

  get query(): SearchQuery {
    return this.current
  }

  set query(query: SearchQuery) {
    const old = this.current
    this.current = query
    this.matcher = new Matcher(query, query.inSelection ? this.scopes : undefined)
    // The replacement does not change what is found.
    if (
      old.text === query.text &&
      !old.inSelection === !query.inSelection &&
      !old.isRegex === !query.isRegex &&
      !old.matchesCase === !query.matchesCase &&
      !old.wholeWord === !query.wholeWord
    ) {
      this.changed()
      return
    }
    this.restart()
  }

  /** What is wrong with a regular expression. */
  get error(): string | undefined {
    return this.matcher.error
  }

  /** How many matches are known, which is all of them once the search `isComplete`. */
  get count(): number {
    return this.matches.length || this.pending.length
  }

  get isComplete(): boolean {
    return this.knownTo > this.view.model.text.length
  }

  /** Whether there are too many matches to count them. */
  get isCapped(): boolean {
    return !this.isComplete && this.matches.length > 0
  }

  /** Which match is selected, starting at 1, or 0. */
  get index(): number {
    const range = mainRange(this.view.model.selection)
    const from = rangeFrom(range)
    const match = from < this.knownTo ? this.matches.nearest(from, 1) : null
    return match?.from === from && match.to === rangeTo(range)
      ? countBefore(this.matches, from) + 1
      : 0
  }

  dispose(): void {
    this.replacement++
    clearTimeout(this.timer)
    this.near.dispose()
    for (const cleanup of this.cleanups) cleanup()
  }

  /** Selects the match behind the selection or in front of it, going around at the end. */
  go(direction: -1 | 1): boolean {
    const range = mainRange(this.view.model.selection)
    const match =
      direction > 0
        ? this.after(rangeTo(range), rangeTo(range) > rangeFrom(range))
        : this.before(rangeFrom(range))
    if (match) this.select(match)
    return !!match
  }

  /** Replaces the selected match and goes to the next one, or only goes there. */
  replace(): boolean {
    const { model, options } = this.view
    if (options.readOnly) return false
    const range = mainRange(model.selection)
    const from = rangeFrom(range)
    const match = this.after(from)
    if (!match) return false
    if (match.from !== from || match.to !== rangeTo(range)) {
      this.select(match)
      return true
    }
    const insert = this.insertFor(from, match.to)
    if (insert === undefined) return false
    if (!model.edit({ exact: true, changes: [{ ...match, insert: model.text.create(insert) }] }))
      return false
    // An empty match must not be found in the same place again.
    const next = this.after(from + insert.length, match.from === match.to)
    if (next) this.select(next)
    return true
  }

  private replacement = 0

  /** Large replacements prepare in slices and publish one undoable edit. */
  replaceAll(): number | Promise<number> {
    const { model, options } = this.view
    const { matcher } = this
    if (options.readOnly || matcher.isEmpty) return 0
    const { text } = model
    const job = ++this.replacement
    const all = new MarkBuffer()
    const inserts: string[] = []
    const changes: Change[] = []
    let scope = 0,
      cursor = 0,
      count = 0
    const step = (): number | Promise<number> => {
      if (
        this.replacement !== job ||
        this.matcher !== matcher ||
        this.view.model !== model ||
        model.text !== text ||
        this.view.options.readOnly
      )
        return 0
      const end = performance.now() + 2
      do {
        all.clear()
        inserts.length = 0
        cursor = matcher.find(
          text,
          cursor,
          text.length <= WINDOW ? text.length + 1 : cursor + 8192,
          all,
          inserts
        )
        count += all.length
        const joinsNear = count > FEW_REPLACEMENTS
        for (let index = 0; index < all.length;) {
          const from = all.from[index]!
          while (this.current.inSelection && this.scopes[scope]!.to < from) scope++
          const boundary = this.current.inSelection ? this.scopes[scope]!.to : text.length
          let to = all.to[index]!
          let insert = inserts[index++]!
          while (
            joinsNear &&
            index < all.length &&
            all.from[index]! < boundary &&
            all.from[index]! - to < NEAR
          ) {
            insert += text.slice(to, all.from[index]!) + inserts[index]!
            to = all.to[index++]!
          }
          changes.push({ from, to, insert: text.create(insert) })
        }
        if (cursor > text.length)
          return changes.length && model.edit({ exact: true, changes }) ? count : 0
      } while (performance.now() < end)
      return new Promise<void>(resolve => setTimeout(resolve)).then(step)
    }
    return step()
  }

  selectAll(): boolean {
    const { model } = this.view
    const all = new MarkBuffer()
    if (this.isComplete) this.matches.collect(0, model.text.length, all)
    else
      for (let at = 0; at <= model.text.length && all.length < MOST_CARETS;)
        at = this.matcher.find(model.text, at, at + WINDOW, all)
    if (!all.length) return false
    const { from } = this.after(rangeFrom(mainRange(model.selection)))!
    let main = 0
    const ranges = Array.from({ length: Math.min(all.length, MOST_CARETS) }, (_, index) => {
      if (all.from[index] === from) main = index
      return { anchor: all.from[index]!, head: all.to[index]! }
    })
    model.select(createSelection(ranges, main))
    return true
  }

  private select({ from, to }: Match): void {
    this.view.model.select({ ranges: [{ anchor: from, head: to }], main: 0 })
    this.view.reveal()
  }

  private insertFor(from: number, to: number): string | undefined {
    const inserts: string[] = []
    found.clear()
    this.matcher.find(this.view.model.text, from, Math.max(to, from + 1), found, inserts)
    return found.length && found.from[0] === from && found.to[0] === to ? inserts[0] : undefined
  }

  /** The first match that starts at a position or behind it, or else the first of all. */
  private after(position: number, skipsEmpty = false): Match | null {
    const { text } = this.view.model
    for (const start of position ? [position, 0] : [0]) {
      let at = start
      for (let match = this.matches.nearest(at, 1); match; match = this.matches.nearest(at, 1)) {
        if (match.to > match.from || !skipsEmpty || match.from !== position) return match
        at = match.from + 1
      }
      for (at = Math.max(at, this.knownTo); at <= text.length;) {
        found.clear()
        at = this.matcher.find(text, at, at + WINDOW, found)
        if (found.length) return { from: found.from[0]!, to: found.to[0]! }
      }
    }
    return null
  }

  private before(position: number): Match | null {
    const { text } = this.view.model
    for (const start of position <= text.length ? [position, text.length + 1] : [position]) {
      for (let at = start; at > this.knownTo; at -= WINDOW) {
        found.clear()
        this.matcher.find(text, Math.max(this.knownTo, at - WINDOW), at, found)
        const last = found.length - 1
        if (last >= 0) return { from: found.from[last]!, to: found.to[last]! }
      }
      const match = this.matches.nearest(start, -1)
      if (match) return match
    }
    return null
  }

  private restart(): void {
    // Navigation must never use hits from the previous text while the new scan yields.
    this.matches.clear()
    clearTimeout(this.timer)
    this.timer = undefined
    this.knownTo = 0
    this.pending.clear()
    this.scannedTo = 0
    if (this.matcher.isEmpty) this.knownTo = Infinity
    else this.scan()
    this.near.refresh()
    this.changed()
  }
  private scannedTo = 0

  /** Searches for a few milliseconds. The rest follows when the page had its turn. */
  private readonly scan = (): void => {
    const isFirst = !this.scannedTo
    this.timer = undefined
    const { text } = this.view.model
    const { pending } = this
    // Leave the first frame to visible matches on large documents.
    const opening = isFirst && text.length > WINDOW * 4
    const end = opening ? 0 : performance.now() + SLICE_MS
    do this.scannedTo = this.matcher.find(text, this.scannedTo, this.scannedTo + WINDOW, pending)
    while (
      this.scannedTo <= text.length &&
      pending.length < MOST_MATCHES &&
      performance.now() < end
    )
    if (this.scannedTo <= text.length && pending.length < MOST_MATCHES)
      // A zero-delay task can run before the browser paints the first matches.
      this.timer = setTimeout(this.scan, opening ? 16 : 0)
    else {
      this.knownTo = this.scannedTo > text.length ? Infinity : this.scannedTo
      const { length } = pending
      pending.value.fill(MATCH, 0, length)
      this.matches.set(
        pending.from.subarray(0, length),
        pending.to.subarray(0, length),
        pending.value.subarray(0, length)
      )
      // Many matches would otherwise stay in memory twice.
      this.pending = new MarkBuffer()
      this.near.refresh()
    }
    if (!isFirst) this.changed()
  }

  private changed(): void {
    const { selected } = this
    if (this.index) {
      const range = mainRange(this.view.model.selection)
      const from = rangeFrom(range)
      const to = rangeTo(range)
      const old = selected.nearest(0, 1)
      if (old?.from !== from || old.to !== to) selected.set([from], [to], [SELECTED])
    } else if (selected.length) selected.clear()
    this.onChange?.()
  }

  private updated({ before, after, changes }: Update): void {
    if (changes.length && this.scopes.length) {
      // Both lists are sorted. Map the endpoints in a single pass, even on replace-all.
      let i = 0,
        shift = 0
      const map = (point: number, right: boolean) => {
        while (i < changes.length) {
          const change = changes[i]!
          if (change.from > point || (change.from === point && change.to > point)) break
          // Of what ends at the start of a scope, only text put in right there becomes part of it.
          if (change.to > point || (!right && change.from === point))
            return change.from + shift + (right ? change.insert.length : 0)
          shift += change.insert.length + change.from - change.to
          i++
        }
        return point + shift
      }
      for (const scope of this.scopes) {
        scope.from = map(scope.from, false)
        scope.to = map(scope.to, true)
      }
    }
    if (this.matcher.isEmpty) return
    if (!changes.length) {
      if (before === after) this.changed()
      return
    }
    if (!this.knownTo) {
      // The search is still going through a text that is no longer current.
      clearTimeout(this.timer)
      this.timer = setTimeout(() => this.restart(), RESTART_MS)
      return this.near.refresh()
    }
    if (this.knownTo !== Infinity) this.knownTo = mapPosition(this.knownTo, changes, 1)
    let size = 0
    for (const { insert } of changes) size += insert.length
    if (size > LARGEST_EDIT || changes.length > FEW_REPLACEMENTS) return this.restart()
    const reach = this.matcher.spansLines ? LOOK_AHEAD : 0
    let shift = 0
    let searchedTo = 0
    for (const { from, to, insert } of changes) {
      const start = from + shift
      const end = start + insert.length
      shift += insert.length - (to - from)
      const first = Math.max(searchedTo, after.lineStart(after.lineAt(Math.max(0, start - reach))))
      const last = after.lineEnd(after.lineAt(Math.min(after.length, end + reach))) + 1
      searchedTo = Math.min(last, this.knownTo)
      if (first >= searchedTo) continue
      found.clear()
      this.matcher.find(after, first, searchedTo, found)
      found.value.fill(MATCH, 0, found.length)
      this.matches.replace(first, searchedTo, found)
    }
    if (this.knownTo !== Infinity) this.near.refresh()
    this.changed()
  }
}

export { escapeForSearch, type SearchQuery } from './matcher'
