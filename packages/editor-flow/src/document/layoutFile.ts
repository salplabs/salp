import { Strings } from '@salpland/catena/graph'
import type { Changes, EditorDocument, Update } from '@salpland/pegea/document'
import type { FlowPositions } from './flowDocument'
import { ARRAY, Edits, NONE, OBJECT, Tape } from '@salpland/json-source/tape'

export const FLOW_LAYOUT_FILE = 'salp/flow-layouts.json'
const VERSION = 3
/** Each of them is looked for among all cards. */
const MOST_MOVED = 16

/**
 * The file with the places of all cards, one entry per entity file. All open editors share it. It is
 * read and written entry by entry, so moving a card changes a few characters.
 */
export class FlowLayoutFile {
  private readonly tape: Tape
  private readonly stop: () => void
  private readonly listeners = new Set<() => void>()

  constructor(readonly document: EditorDocument) {
    this.tape = new Tape(document.text, new Strings())
    this.stop = document.subscribe(update => this.follow(update))
  }

  /** Runs after the file has changed, whoever changed it. */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  dispose(): void {
    this.stop()
    this.listeners.clear()
  }

  private follow({ after, changes }: Update): void {
    if (!changes.length) return
    this.tape.update(after, changes)
    this.listeners.forEach(listener => listener())
  }

  private get isEmpty(): boolean {
    const { text } = this.document
    const { tape } = this
    // A broken tape keeps entries from the last successful parse.
    if (tape.text === text && !tape.isBroken && tape.count) return false
    return !text.length || !text.toString().trim()
  }

  private get version(): number {
    const { tape } = this
    const entry = tape.count && tape.kind(0) === OBJECT ? tape.named(0, 'version') : NONE
    return entry === NONE ? 0 : Number(tape.source(entry))
  }

  /** Why the file cannot be read. Nothing may be written to it then, because that would lose it. */
  get error(): string | null {
    if (this.isEmpty) return null
    const { tape } = this
    if (tape.isBroken || !tape.count) return 'The Flow layout file is not valid JSON.'
    const { version } = this
    if (version && version !== VERSION)
      return 'The Flow layout file is from another version of Salp.'
    const layouts = tape.kind(0) === OBJECT ? tape.named(0, 'layouts') : NONE
    return version && layouts !== NONE && tape.kind(layouts) === OBJECT
      ? null
      : 'The Flow layout file has an unknown format.'
  }

  private entry(key: string): number {
    const { tape } = this
    return tape.named(tape.named(0, 'layouts'), key)
  }

  /** What the file says about an entity, as text, to see whether it has changed. */
  sourceOf(key: string): string {
    if (this.isEmpty || this.error) return ''
    const entry = this.entry(key)
    return entry === NONE ? '' : this.tape.source(entry)
  }

  read(key: string): FlowPositions | null {
    if (this.isEmpty || this.error) return null
    const entry = this.entry(key)
    return entry === NONE ? null : this.layoutOf(entry)
  }

  private layoutOf(entry: number): FlowPositions {
    const { tape } = this
    const places = new Map<string, readonly [number, number]>()
    const cards = tape.named(entry, 'cards')
    if (cards !== NONE && tape.kind(cards) === OBJECT)
      for (let at = cards + 1; at < tape.after(cards); at = tape.after(at)) {
        const place = this.placeOf(at)
        if (place) places.set(tape.keyText(at), place)
      }
    const collapsed = tape.named(entry, 'collapsed')
    return {
      places,
      collapsed: new Set(
        collapsed !== NONE && tape.kind(collapsed) === ARRAY
          ? (tape.value(collapsed) as string[])
          : []
      )
    }
  }

  private placeOf(entry: number): [number, number] | null {
    const { tape } = this
    if (tape.kind(entry) !== ARRAY || tape.childCount(entry) !== 2) return null
    const x = Number(tape.source(entry + 1))
    const y = Number(tape.source(entry + 2))
    return Number.isFinite(x) && Number.isFinite(y) ? [x, y] : null
  }

  /**
   * What has to change for an entry to say this, or to be gone. There are no changes if it is so
   * already.
   */
  write(key: string, layout: FlowPositions | null): Changes {
    const { tape, document } = this
    if (this.error) return []
    const { isEmpty } = this
    if (!layout) {
      const entry = isEmpty ? NONE : this.entry(key)
      if (entry === NONE) return []
      const edits = new Edits(tape)
      edits.remove(entry)
      return edits.finish()
    }
    if (isEmpty) {
      // Written by the same code as everything that comes later.
      const { text } = document
      // A broken tape still points into the previous layout, even for indentation.
      const source = tape.count ? new Tape(text, new Strings()) : tape
      const layouts = { [key]: printed(layout) }
      const whole = new Edits(source).print({ version: VERSION, layouts }, '')
      return [{ from: 0, to: text.length, insert: text.create(`${whole}\n`) }]
    }
    const edits = new Edits(tape)
    const entry = this.entry(key)
    if (entry === NONE || tape.kind(entry) !== OBJECT) {
      if (entry === NONE) edits.append(tape.named(0, 'layouts'), key, printed(layout))
      else edits.replace(entry, printed(layout))
      return edits.finish()
    }
    this.writeCards(edits, entry, layout)
    const part = tape.named(entry, 'collapsed')
    const collapsed = [...layout.collapsed]
    if (part === NONE) {
      if (collapsed.length) edits.append(entry, 'collapsed', collapsed)
    } else if (JSON.stringify(tape.value(part)) !== JSON.stringify(collapsed))
      edits.replace(part, collapsed)
    return edits.finish()
  }

  /** The same for a few cards that have only moved, or null if there is more to write. */
  move(key: string, places: ReadonlyMap<string, readonly [number, number]>): Changes | null {
    const { tape } = this
    if (places.size > MOST_MOVED || this.isEmpty || this.error) return null
    const entry = this.entry(key)
    const cards = entry === NONE ? NONE : tape.named(entry, 'cards')
    if (cards === NONE || tape.kind(cards) !== OBJECT) return null
    const edits = new Edits(tape)
    for (const [name, place] of places) {
      const at = tape.named(cards, name)
      if (at === NONE) return null
      const before = this.placeOf(at)
      if (!before || before[0] !== place[0] || before[1] !== place[1]) edits.replace(at, place)
    }
    return edits.finish()
  }

  private writeCards(edits: Edits, entry: number, { places }: FlowPositions): void {
    const { tape } = this
    const cards = tape.named(entry, 'cards')
    if (cards === NONE || tape.kind(cards) !== OBJECT) {
      if (cards === NONE) edits.append(entry, 'cards', Object.fromEntries(places))
      else edits.replace(cards, Object.fromEntries(places))
      return
    }
    const missing = new Map(places)
    const moved: [entry: number, place: readonly [number, number]][] = []
    let isStale = false
    for (let at = cards + 1; at < tape.after(cards); at = tape.after(at)) {
      const name = tape.keyText(at)
      const place = missing.get(name)
      if (!place) {
        isStale = true
        continue
      }
      missing.delete(name)
      const before = this.placeOf(at)
      if (!before || before[0] !== place[0] || before[1] !== place[1]) moved.push([at, place])
    }
    if (isStale) {
      edits.replace(cards, Object.fromEntries(places))
      return
    }
    for (const [at, place] of moved) edits.replace(at, place)
    if (missing.size) edits.appendAll(cards, [...missing])
  }
}

function printed({ places, collapsed }: FlowPositions): Record<string, unknown> {
  const cards = Object.fromEntries(places)
  return collapsed.size ? { cards, collapsed: [...collapsed] } : { cards }
}
