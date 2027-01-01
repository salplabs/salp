import { createSignal, runWithOwner, type Accessor } from '@solidjs/signals'
import { Cell } from '~/shared/cell'
import { createLifetime, type Lifetime } from '~/shared/owner'
import { documentPathSuffix, normalizeDocumentPath } from '~/workbench/editor/documentIdentity'
import { createRetainedViewState } from '~/workbench/editor/retainedViewState'

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue }
type TabStateDefinition<T> = {
  version: number
  create: () => T
  /**
   * What the tab shows, as `kind:path`. The next tab with the same starts where the text of this
   * one was left.
   */
  place?: string
}
/** Closed files whose place in the text is remembered. */
const MOST_PLACES = 200
export type SerializedTabState = { version: number; value: JsonValue }
/** The part of a state that only the editor knows while it is open. */
type TextPlace = { textSelection?: unknown; textScroll: unknown }
/** The parts of a state that change without the store being told. Only the open editor knows them. */
const PLACES = ['textSelection', 'textScroll', 'jsonForm']
type Entry = {
  version?: number
  place?: string
  lifetime: Lifetime
  object: boolean
  read: Accessor<unknown>
  snapshot(): unknown
  replace(value: unknown): void
}

/** Retained canonical drafts and native publications outlive the panes borrowing them. */
export class TabStateStore {
  private readonly lifetime = createLifetime()
  private readonly entries = new Map<string, Entry>()
  private readonly pending = new Map<string, SerializedTabState>()
  private readonly editors = new Map<string, () => Record<string, unknown>>()
  /** The oldest is first. */
  private readonly places = new Map<string, TextPlace>()
  private readonly inventory = this.lifetime.run(() => {
    const [revision, advance] = createSignal(0)
    const [read, write] = createSignal<ReadonlyMap<string, Entry>>(new Map())
    return { revision, advance, read, write }
  })
  readonly revision = this.inventory.revision
  readonly read = this.inventory.read

  private publish(): void {
    runWithOwner(null, () => {
      this.inventory.advance(previous => previous + 1)
      this.inventory.write(new Map(this.entries))
    })
  }

  private createEntry(create: () => unknown, definition?: Pick<Entry, 'version' | 'place'>): Entry {
    const lifetime = createLifetime(this.lifetime.owner)
    try {
      return lifetime.run(() => {
        const initial = create()
        if (initial !== null && typeof initial === 'object') {
          const retained = createRetainedViewState(() => initial as Record<string, unknown>)
          return {
            version: definition?.version,
            place: definition?.place,
            lifetime,
            object: true,
            read: () => retained.state,
            snapshot: retained.snapshot,
            replace: next => retained.replace(next as Record<string, unknown>)
          }
        }
        const draft = new Cell(initial)
        return {
          version: definition?.version,
          place: definition?.place,
          lifetime,
          object: false,
          read: () => draft.value,
          snapshot: () => draft.now,
          replace: next => draft.set(next)
        }
      })
    } catch (error) {
      lifetime.dispose()
      throw error
    }
  }

  /**
   * Lets an open editor keep a part of the state, such as its selection, that is only read when
   * someone needs it. So moving the caret or scrolling does no work here. The returned function
   * saves that part and has to run while the editor can still tell it.
   */
  connect(tabId: string, read: () => Record<string, unknown>): () => void {
    this.editors.set(tabId, read)
    return () => {
      if (this.editors.get(tabId) !== read) return
      this.entries.get(tabId)?.replace(this.snapshotOf(tabId))
      this.editors.delete(tabId)
    }
  }

  private snapshotOf(tabId: string): unknown {
    const value = this.entries.get(tabId)?.snapshot()
    const read = this.editors.get(tabId)
    return read && value && typeof value === 'object' ? { ...value, ...read() } : value
  }

  /** Native query. Command code reads current() before the next graph settlement. */
  get<T>(tabId: string): T | undefined {
    return this.read().get(tabId)?.read() as T | undefined
  }
  current<T>(tabId: string): T | undefined {
    return this.snapshotOf(tabId) as T | undefined
  }

  snapshotReader<T>(tabId: string): () => Readonly<T> | undefined {
    const entry = this.entries.get(tabId)
    // A session keeps reading its own entry, also after another one took its place.
    return () =>
      (this.entries.get(tabId) === entry ? this.snapshotOf(tabId) : entry?.snapshot()) as
        | Readonly<T>
        | undefined
  }

  getOrCreate<T>(tabId: string, definition: TabStateDefinition<T>): T {
    const existing = this.entries.get(tabId)
    if (existing) return existing.read() as T
    const serialized = this.pending.get(tabId)
    this.pending.delete(tabId)
    const entry = this.createEntry(
      () =>
        serialized?.version === definition.version
          ? structuredClone(serialized.value)
          : this.withPlace(definition.create(), definition.place),
      definition
    )
    this.entries.set(tabId, entry)
    this.publish()
    return entry.read() as T
  }

  private withPlace(value: unknown, place = ''): unknown {
    const left = this.places.get(place)
    return left && value && typeof value === 'object' ? { ...value, ...left } : value
  }

  /** Where the user is in every tab. Reads only that, so it is ready before the page is gone. */
  openPlaces(): Record<string, object> {
    const places: Record<string, object> = {}
    const add = (id: string, value: unknown) => {
      const parts = Object.entries(value ?? {}).filter(([key]) => PLACES.includes(key))
      if (parts.length) places[id] = Object.fromEntries(parts)
    }
    for (const [id, { value }] of this.pending) add(id, value)
    for (const id of this.entries.keys()) add(id, this.snapshotOf(id))
    return places
  }

  private rememberPlace(tabId: string): void {
    const place = this.entries.get(tabId)?.place
    if (!place) return
    const left = placeIn(this.snapshotOf(tabId))
    if (!left) return
    this.places.delete(place)
    this.places.set(place, left)
    if (this.places.size > MOST_PLACES) this.places.delete(this.places.keys().next().value!)
  }

  set<T>(tabId: string, value: T): void {
    const existing = this.entries.get(tabId)
    const object = value !== null && typeof value === 'object'
    if (existing && existing.object === object) existing.replace(value)
    else {
      const entry = this.createEntry(() => value, existing)
      this.entries.set(tabId, entry)
      existing?.lifetime.dispose()
    }
    this.publish()
  }

  mutate<T>(tabId: string, edit: (draft: T) => void): void {
    const entry = this.entries.get(tabId)
    if (!entry) return
    // Portable drafts are copied by the retained owner; opaque handles stay borrowed.
    const current = entry.snapshot()
    const next = (entry.object ? copy(current) : current) as T
    edit(next)
    entry.replace(next)
    this.publish()
  }

  remove(tabId: string): void {
    this.rememberPlace(tabId)
    this.release(tabId)
  }

  private release(tabId: string) {
    const entry = this.entries.get(tabId)
    this.entries.delete(tabId)
    this.pending.delete(tabId)
    this.editors.delete(tabId)
    this.publish()
    entry?.lifetime.dispose()
  }

  /** Ends the current state and lets the next one of the same tab start with its value. */
  handOver(tabId: string): void {
    const state = this.serialize(tabId)
    if (!state) return
    // The place belongs to the new path now.
    this.release(tabId)
    this.seed({ [tabId]: state })
  }

  /** Closed files keep their place when they or their folder are renamed. */
  movePlaces(from: string, to: string): void {
    for (const [place, left] of [...this.places]) {
      const path = place.indexOf(':') + 1
      const suffix = documentPathSuffix(place.slice(path), from)
      if (suffix === null) continue
      this.places.delete(place)
      this.places.set(place.slice(0, path) + normalizeDocumentPath(to + suffix), left)
    }
  }

  clear(): void {
    this.places.clear()
    const entries = [...this.entries.values()]
    this.entries.clear()
    this.pending.clear()
    this.editors.clear()
    this.publish()
    const errors: unknown[] = []
    for (const entry of entries) {
      try {
        entry.lifetime.dispose()
      } catch (error) {
        errors.push(error)
      }
    }
    if (errors.length === 1) throw errors[0]
    if (errors.length) throw new AggregateError(errors, 'Could not release tab state')
  }
  serialize(tabId: string): SerializedTabState | null {
    const version = this.entries.get(tabId)?.version
    if (version === undefined) return null
    return { version, value: this.snapshotOf(tabId) as JsonValue }
  }

  snapshot(): Record<string, SerializedTabState> {
    const result = Object.fromEntries(this.pending)
    for (const id of this.entries.keys()) {
      const value = this.serialize(id)
      if (value) result[id] = value
    }
    return result
  }
  seed(snapshot: Record<string, SerializedTabState>): void {
    for (const [id, value] of Object.entries(snapshot)) this.pending.set(id, value)
    this.publish()
  }
}

function placeIn(value: unknown): TextPlace | null {
  const { textSelection, textScroll } = (value ?? {}) as Partial<TextPlace>
  return textScroll ? { textSelection, textScroll } : null
}

function copy<T>(value: T): T {
  if (Array.isArray(value)) return value.map(copy) as T
  if (!value || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype)
    return value
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, copy(item)])) as T
}
