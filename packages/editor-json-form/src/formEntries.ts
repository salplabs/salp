import type { FormDocument } from './formDocument'
import { isVector } from './control'
import { typeOf } from './formText'
import { FIELD } from './rows'
import { grown } from '@salplabs/columns'
import { ARRAY, Edits, NONE, type Tags, type Tape } from '@salplabs/json-source/tape'
import type { FormSchema } from './formSchema'
import { Kinds, type Kind, type Shape } from './shapes'

/** What a form remembers about a value, wherever the value goes. */
const OPEN = 1
const SELECTED = 2
const WANTED = 4

/** Numbers go to other values once theirs are gone, so a handle also says which time it is. */
const HANDLE = 2 ** 24

/** So many groups with new schemas are listed one by one. */
export const MOST_GROUPS = 8

/** State attached to tape entries across edits, including entries without visible rows. */
export class FormEntries {
  private readonly kinds: Kinds
  constructor(
    readonly tape: Tape,
    readonly tags: Tags
  ) {
    this.kinds = new Kinds(tape.strings)
  }

  /** Goes up when another row is active or something else is selected. */
  selectionVersion = 0
  selectedCount = 0
  private flags = new Uint8Array(64)
  /** The entry of every number that a value got. */
  entries = new Int32Array(64)
  /** How many values had the number before. */
  private uses = new Int32Array(64)
  /** What the language server said about it, if that was anything. */
  readonly models: (Kind | undefined)[] = []
  /** The version of the text that the model is an answer for. */
  private modelVersions = new Int32Array(64)
  private readonly spare: number[] = []
  private idCount = 0

  // Numbers for values that the form has something to say about

  private idOf(entry: number): number {
    let id = this.tags.of(entry)
    if (id !== NONE) return id
    id = this.spare.pop() ?? this.idCount++
    if (id === this.flags.length) {
      this.flags = grown(this.flags, id * 2)
      for (const name of ['entries', 'uses', 'modelVersions'] as const)
        this[name] = grown(this[name], id * 2)
    }
    this.flags[id] = 0
    this.models[id] = undefined
    this.modelVersions[id] = -1
    this.entries[id] = entry
    this.tags.set(entry, id)
    return id
  }

  private readonly release = (id: number): void => {
    if (this.flags[id]! & SELECTED) this.selectedCount--
    this.flags[id] = 0
    this.setKind(id, undefined)
    this.entries[id] = NONE
    this.uses[id]!++
    this.spare.push(id)
  }

  /** A number that stays with a value for as long as there is one, and never means another. */
  handleOf(entry: number): number {
    const id = this.idOf(entry)
    return this.uses[id]! * HANDLE + id
  }

  /** Where the value of a handle is now, or {@link NONE}. */
  entryOf(handle: number): number {
    if (handle < 0) return NONE
    const id = handle % HANDLE
    return this.uses[id] === (handle - id) / HANDLE ? this.entries[id]! : NONE
  }

  private hasFlag(entry: number, flag: number): boolean {
    const id = this.tags.of(entry)
    return id !== NONE && (this.flags[id]! & flag) !== 0
  }

  isOpen(entry: number): boolean {
    return this.hasFlag(entry, OPEN)
  }

  open(entry: number): void {
    // A new number can come with a new array.
    const id = this.idOf(entry)
    this.flags[id]! |= OPEN
  }

  close(entry: number): void {
    const id = this.tags.of(entry)
    if (id !== NONE) this.flags[id]! &= ~OPEN
  }

  /** An explicit reorder carries the original handles with the moved entries. */
  private moved: ReturnType<Tags['reordered']> | null = null

  move(form: Pick<FormDocument, 'apply'>, entry: number, to: number): boolean {
    const { tape } = this
    const edits = new Edits(tape)
    const move = edits.move(tape.parent(entry), tape.indexOf(entry), to)
    if (!move) return false
    this.moved = this.tags.reordered(move)
    try {
      return form.apply(edits.finish())
    } finally {
      this.moved = null
    }
  }

  follow(isWhole: boolean): boolean {
    const moved = isWhole ? null : this.moved
    this.tags.follow(isWhole, this.entries, this.release, moved)
    this.moved = null
    return !!moved
  }

  private setKind(id: number, kind: Kind | undefined): void {
    const old = this.models[id]
    this.models[id] = kind
    if (old) this.kinds.release(old)
  }

  /** What the members of a group have to look like, which the group around it may have declared. */
  shapeOf(entry: number, declared: Shape | null): Shape | null {
    const id = this.tags.of(entry)
    let kind = id === NONE ? undefined : this.models[id]
    if (!kind || kind.isList !== (this.tape.kind(entry) === ARRAY)) return declared
    if (kind.isList) {
      const around = declared?.schema.items ? declared : null
      if (kind.declared !== around)
        this.setKind(id, (kind = this.kinds.take(kind.source, true, around)))
    }
    return kind.shape
  }

  /** What the group around a value says about it, by going there from the outside. */
  declaredAt(entry: number): Shape | null {
    const parent = entry === NONE ? NONE : this.tape.parent(entry)
    return parent === NONE ? null : (this.shapeAt(parent)?.member(this.tape.key(entry)) ?? null)
  }

  /** What the members of a group have to look like. */
  shapeAt(entry: number): Shape | null {
    return this.shapeOf(entry, this.declaredAt(entry))
  }

  /** What a value has to look like. */
  schemaAt(entry: number): FormSchema | null {
    return this.declaredAt(entry)?.schema ?? null
  }

  /** False when this entry and its ancestors were already requested. */
  private request(entry: number, version: number, handles: number[]): boolean {
    const { tape } = this
    if (entry === NONE || tape.kind(entry) > ARRAY) return true
    const id = this.idOf(entry)
    if (this.flags[id]! & WANTED) return false
    if (this.modelVersions[id] === version) return true
    this.flags[id]! |= WANTED
    handles.push(this.uses[id]! * HANDLE + id)
    return true
  }

  wanted(
    form: Pick<FormDocument, 'rows' | 'root' | 'showsMembers'>,
    version: number,
    first: number,
    last: number
  ): number[] {
    const { rows } = form
    const { tape } = this
    const handles: number[] = []
    for (let at = form.root; at !== NONE; at = tape.parent(at)) this.request(at, version, handles)
    let parent = NONE
    for (let row = Math.max(0, first); row <= last && row < rows.count; row++) {
      if (rows.kind[row] === FIELD && form.showsMembers(row))
        this.request(rows.entry[row]!, version, handles)
      if (rows.parent[row] === parent) continue
      parent = rows.parent[row]!
      for (let up = parent; up !== NONE; up = rows.parent[up]!) {
        if (!this.request(rows.entry[up]!, version, handles)) break
      }
    }
    for (let i = 0; i < handles.length; i++) this.flags[handles[i]! % HANDLE]! &= ~WANTED
    return handles
  }

  install(
    handles: readonly number[],
    models: readonly (FormSchema | null)[],
    version: number
  ): number[] {
    const groups: number[] = []
    handles.forEach((handle, index) => {
      const entry = this.entryOf(handle)
      if (entry === NONE) return
      const id = this.tags.of(entry)
      this.modelVersions[id] = version
      const model = models[index]
      const source = model && (model.properties.length || model.dynamic) ? model : undefined
      const isList = this.tape.kind(entry) === ARRAY
      const old = this.models[id]
      // Most answers say the same again.
      if (old?.source === source && (!old || old.isList === isList)) return
      this.setKind(id, source && this.kinds.take(source, isList, null))
      if (groups.length <= MOST_GROUPS) groups.push(entry)
    })
    return groups
  }

  /** What the language server said may not be true any more. It stays until there is an answer. */
  outdate(): void {
    this.modelVersions.fill(-1)
  }

  isMarked(entry: number): boolean {
    return this.hasFlag(entry, SELECTED)
  }

  setSelected(entry: number, isSelected: boolean): void {
    if (this.hasFlag(entry, SELECTED) === isSelected) return
    const id = this.idOf(entry)
    this.selectionVersion++
    this.flags[id]! ^= SELECTED
    this.selectedCount += isSelected ? 1 : -1
  }

  clearSelection(): void {
    if (!this.selectedCount) return
    for (let id = 0; id < this.idCount; id++) this.flags[id]! &= ~SELECTED
    this.selectionVersion++
    this.selectedCount = 0
  }

  /** Without a starting value, commands take the whole selection. Edits take compatible peers. */
  chosen(entry = NONE, size = 0, comments?: Tape['comments']): number[] {
    const { tape } = this
    if (entry !== NONE && (this.selectedCount <= 1 || !this.isMarked(entry))) return [entry]
    const type = entry === NONE ? null : typeOf(tape, entry)
    const chosen: number[] = []
    for (let id = 0; id < this.idCount; id++)
      if (this.flags[id]! & SELECTED) chosen.push(this.entries[id]!)
    chosen.sort((a, b) => a - b)
    let end = 0
    let count = 0
    for (let i = 0; i < chosen.length; i++) {
      const at = chosen[i]!
      if (at < end) continue
      if (type && at !== entry) {
        // A selected ancestor would replace the value being edited.
        if (at < entry && tape.after(at) > entry) continue
        if (typeOf(tape, at) !== type || this.schemaAt(at)?.readOnly) continue
        if (size && !isVector(tape, at, size, comments)) continue
      }
      chosen[count++] = at
      end = tape.after(at)
    }
    chosen.length = count
    return chosen
  }
}
