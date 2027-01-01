import { ARRAY, NONE, OBJECT, TapeReader, type Span, type Tape } from '@salplabs/json-source/tape'
import type { EditorDocument, Update } from '@salplabs/pegea/document'
import { collectPreviewTranslationKeys } from '~/shared/preview/previewTranslationModel'
import type { DocumentResource } from '~/workbench/resources/editorResources'
import {
  displayDialogueText,
  parseDialogueModel,
  type DialogueDiagnostic,
  type DialogueScene
} from '../model'
import {
  allSceneTransitions,
  normalizeScene,
  validateScene,
  validateTargets
} from '../model/dialogueModel'
import { reconcileScenes, sceneRows, type SceneRows } from './dialogueRows'

export type RowPatch = { at: number; remove: number; rows: SceneRows[] }
export type SceneItem = {
  index: number
  entry: number
  scene: DialogueScene
  row: SceneRows
  tag: string
  text: string
  keys: string[]
  links: ReturnType<typeof allSceneTransitions>
  issues: DialogueDiagnostic[]
}
export type SceneChange = { removed: SceneItem[]; changed: Set<SceneItem> }
/** What one edit did to the list, over all places it changed. */
type Batch = {
  removed: SceneItem[]
  fresh: Set<SceneItem>
  /** Tags whose scenes and references need another look. */
  affected: Set<string>
  /** Whether these tags and translation keys were in use before. */
  tags: Map<string, boolean>
  keys: Map<string, boolean>
}

function add(map: Map<string, Set<SceneItem>>, tag: string, item: SceneItem) {
  let group = map.get(tag)
  if (!group) map.set(tag, (group = new Set()))
  group.add(item)
}
function drop(map: Map<string, Set<SceneItem>>, tag: string, item: SceneItem) {
  const group = map.get(tag)
  if (group?.delete(item) && !group.size) map.delete(tag)
}

/** A live index over one editor. Tape entries are offsets, while row owners survive moves.
 * History keeps only the rows replaced by a gesture, keyed by its resource transaction. */
export class DialogueSource {
  readonly tape: Tape
  readonly items: SceneItem[] = []
  readonly scenes: DialogueScene[] = []
  readonly owners = new Map<object, SceneItem>()
  readonly tags = new Map<string, Set<SceneItem>>()
  readonly incoming = new Map<string, Set<SceneItem>>()
  readonly keys = new Map<string, number>()
  readonly targets: { label: string; value: string }[] = []
  private query = ''
  private matches: SceneItem[] = []
  filter(query: string) {
    if (this.query !== query) {
      const candidates = this.query && query.includes(this.query) ? this.matches : this.items
      this.query = query
      this.matches = query
        ? candidates.filter(item => item.tag.includes(query) || item.text.includes(query))
        : []
    }
    return query ? this.matches : this.items
  }
  private targetIndex(index: number) {
    let lo = 0,
      hi = this.targets.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (this.first(this.targets[mid]!.value)!.index < index) lo = mid + 1
      else hi = mid
    }
    return lo
  }
  readonly problems = new Set<SceneItem>()
  readonly listeners = new Set<(change: SceneChange) => void>()
  fileIssues: DialogueDiagnostic[] = []
  format = ''
  list = NONE
  external = false
  tagRevision = 0
  keyRevision = 0
  issueRevision = 0
  private readonly history = new WeakMap<object, { before: RowPatch[]; after: RowPatch[] }>()
  private pending?: RowPatch[]
  private undo?: object
  private redo?: object
  /** Nobody can edit the scenes until the text can be read again. */
  isBroken: boolean
  private readonly reader: TapeReader
  constructor(
    readonly document: EditorDocument,
    private readonly resource?: DocumentResource
  ) {
    this.reader = new TapeReader(document, (isWhole, changes) => this.follow(isWhole, changes))
    this.tape = this.reader.shared.tape
    this.isBroken = this.tape.isBroken || !this.tape.count
    this.readHeader()
    // Build in file order. No reconciliation, temporary copies or dependency
    // invalidation are needed until the first edit.
    if (this.list !== NONE) {
      for (
        let entry = this.list + 1;
        entry < this.tape.after(this.list);
        entry = this.tape.after(entry)
      ) {
        const item = this.read(entry, this.items.length, true)
        const value = item.scene.scene_tag
        if (!this.tags.has(value)) this.targets.push({ label: value || 'Untitled scene', value })
        item.row = sceneRows(item.scene)
        this.items.push(item)
        this.scenes.push(item.scene)
        this.attach(item)
      }
      for (const item of this.items) this.checkTargets(item)
    }
  }
  /** Lets edits of the file wait until {@link resume}. */
  pause() {
    this.reader.pause()
  }
  get isPaused() {
    return this.reader.isPaused
  }
  /** Takes in all edits since {@link pause} at once. */
  resume() {
    this.reader.resume()
  }
  dispose() {
    this.reader.dispose()
    this.listeners.clear()
  }
  private readHeader() {
    const t = this.tape
    const root = t.count && !t.isBroken ? 0 : NONE
    const definition = t.named(root, 'minecraft:npc_dialogue')
    const list = t.named(definition, 'scenes')
    this.list = list !== NONE && t.kind(list) === ARRAY ? list : NONE
    const version = t.named(root, 'format_version')
    this.format = t.string(version) ?? ''
    const header =
      root === NONE || t.kind(root) !== OBJECT
        ? null
        : {
            format_version: version === NONE ? undefined : t.value(version),
            ...(definition === NONE
              ? {}
              : {
                  'minecraft:npc_dialogue':
                    t.kind(definition) !== OBJECT
                      ? null
                      : { scenes: list === NONE || this.list !== NONE ? [] : null }
                })
          }
    this.fileIssues = parseDialogueModel(header).diagnostics
    this.issueRevision++
  }
  private entries(first = this.list + 1, end = this.tape.after(this.list)) {
    const entries: number[] = []
    if (this.list !== NONE)
      for (let at = first; at < end; at = this.tape.after(at)) entries.push(at)
    return entries
  }
  first(tag: string) {
    let first: SceneItem | undefined
    const group = this.tags.get(tag)
    if (group) for (const item of group) if (!first || item.index < first.index) first = item
    return first
  }
  private attach(item: SceneItem) {
    this.owners.set(item.row.id, item)
    add(this.tags, item.scene.scene_tag, item)
    for (const link of item.links) add(this.incoming, link.target, item)
    for (const key of item.keys) this.keys.set(key, (this.keys.get(key) ?? 0) + 1)
  }
  private checkTargets(item: SceneItem) {
    validateTargets(item.scene, item.index, this.tags, item.issues, item.links)
    if (item.issues.length) {
      this.problems.add(item)
      this.issueRevision++
    }
  }
  private read(entry: number, index: number, initial = false): SceneItem {
    const raw = this.tape.value(entry)
    const scene = normalizeScene(raw)
    const rich =
      typeof scene.text === 'object' ||
      typeof scene.npc_name === 'object' ||
      scene.buttons?.some(b => typeof b.name === 'object' || typeof b.url === 'object')
    const keys = rich
      ? collectPreviewTranslationKeys([
          scene.npc_name,
          scene.text,
          ...(scene.buttons ?? []).flatMap(b => [b.name, b.url])
        ])
      : []
    const item: SceneItem = {
      entry,
      index,
      scene,
      row: undefined!,
      keys,
      links: allSceneTransitions(scene),
      issues: [],
      tag: scene.scene_tag.toLowerCase(),
      text: displayDialogueText(scene.text).toLowerCase()
    }
    validateScene(scene, raw, index, initial && this.tags.has(scene.scene_tag), item.issues)
    return item
  }
  /** First scene starting at or after this tape entry. */
  private lower(entry: number) {
    let lo = 0,
      hi = this.items.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (this.items[mid]!.entry < entry) lo = mid + 1
      else hi = mid
    }
    return lo
  }
  edit(changes: Update['changes'], patches: RowPatch[]) {
    if (!changes.length) return
    this.pending = patches
    try {
      this.document.edit({ changes })
    } finally {
      this.pending = undefined
    }
  }
  /** Rows from the history, unless a scene elsewhere was taken for one of them meanwhile. */
  private kept(patches?: RowPatch[]) {
    return patches?.every(({ rows }) =>
      rows.every(row => {
        const at = this.owners.get(row.id)?.index
        return at === undefined || patches.some(p => at >= p.at && at < p.at + p.remove)
      })
    )
      ? patches
      : undefined
  }
  private follow(isWhole: boolean, changes: readonly Span[]) {
    const undo = this.resource?.history.peekUndo()?.transaction
    const redo = this.resource?.history.peekRedo()?.transaction
    let patches = isWhole ? undefined : this.pending
    if (undo === this.undo && redo === this.redo) {
      // The entries around the text took this change in, as when it is formatted on save.
      // Undoing them now takes several steps, which the kept rows do not fit.
      if (undo) this.history.delete(undo)
      if (redo) this.history.delete(redo)
    } else if (!isWhole && patches && undo) {
      let delta = 0
      const before = patches.map(({ at, remove, rows }) => {
        const inverse = {
          at: at + delta,
          remove: rows.length,
          rows: this.items.slice(at, at + remove).map(item => item.row)
        }
        delta += rows.length - remove
        return inverse
      })
      this.history.set(undo, { before, after: patches })
    } else if (!isWhole && redo && redo === this.undo)
      patches = this.kept(this.history.get(redo)?.before)
    else if (!isWhole && undo && undo === this.redo)
      patches = this.kept(this.history.get(undo)?.after)
    this.undo = undo
    this.redo = redo
    this.external = !patches
    const t = this.tape
    const wasBroken = this.isBroken
    this.isBroken = t.isBroken || !t.count
    if (t.isBroken) {
      if (!wasBroken) this.notify([], new Set())
      return
    }
    if (isWhole) {
      this.readHeader()
      this.replaceAt(0, this.items.length, this.entries())
      return
    }
    const { container, first, end, isSameShape, grown: growth } = t.damage
    if (
      wasBroken ||
      this.list === NONE ||
      container < this.list ||
      container >= t.after(this.list)
    ) {
      const previous = this.list
      this.readHeader()
      if (
        !wasBroken &&
        previous !== NONE &&
        this.list !== NONE &&
        container !== NONE &&
        (end <= this.list || first >= t.after(this.list))
      ) {
        if (previous !== this.list)
          for (const item of this.items) item.entry += this.list - previous
        this.notify([], new Set())
        return
      }
      this.replaceAt(0, this.items.length, this.entries(), patches)
      return
    }
    if (container !== this.list) {
      const index = this.lower(container + 1) - 1
      const entry = this.items[index]!.entry
      if (growth) for (let i = index + 1; i < this.items.length; i++) this.items[i]!.entry += growth
      this.replaceAt(index, 1, [entry], patches)
      return
    }
    // Disjoint leaf replacements (notably a rename and all references) share a
    // damage envelope. Only visit the scenes at the actual changes.
    if (isSameShape && changes.length > 1 && !patches) {
      const indices = new Set<number>()
      let delta = 0
      for (const change of changes) {
        const index = this.lower(t.entryAt(change.from + delta) + 1) - 1
        delta += change.insert.length - (change.to - change.from)
        if (index < 0 || t.end(this.items[index]!.entry) < change.to + delta) {
          indices.clear()
          break
        }
        indices.add(index)
      }
      if (indices.size) {
        this.replaceAll(batch => {
          for (const index of indices) this.replace(batch, index, 1, [this.items[index]!.entry])
        })
        return
      }
    }
    if (
      isSameShape &&
      changes.length > 1 &&
      patches?.every(p => p.remove === 1 && p.rows.length === 1)
    ) {
      const single = patches
      this.replaceAll(batch => {
        for (const patch of single)
          this.replace(batch, patch.at, 1, [this.items[patch.at]!.entry], [patch])
      })
      return
    }
    const start = this.lower(first),
      stop = this.lower(end - growth)
    if (growth) for (let i = stop; i < this.items.length; i++) this.items[i]!.entry += growth
    if (patches && patches.length > 1) {
      // A deletion and its incoming references can be far apart. Tape offsets
      // between the edits shift, but the scenes and their owners stay intact.
      let at = start,
        entry = first
      const spans: number[][] = []
      for (const patch of patches) {
        while (at < patch.at) {
          this.items[at++]!.entry = entry
          entry = t.after(entry)
        }
        const entries: number[] = []
        for (let i = 0; i < patch.rows.length; i++) {
          entries.push(entry)
          entry = t.after(entry)
        }
        spans.push(entries)
        at += patch.remove
      }
      while (at < stop) {
        this.items[at++]!.entry = entry
        entry = t.after(entry)
      }
      const spread = patches
      this.replaceAll(batch => {
        for (let i = spread.length - 1; i >= 0; i--) {
          const patch = spread[i]!
          this.replace(batch, patch.at, patch.remove, spans[i]!, [patch])
        }
      })
      return
    }
    this.replaceAt(start, stop - start, this.entries(first, end), patches)
  }
  private replaceAt(start: number, count: number, entries: number[], patches?: RowPatch[]) {
    this.replaceAll(batch => this.replace(batch, start, count, entries, patches))
  }
  /** Scenes check each other, so all of them are in place before any is checked. */
  private replaceAll(replace: (batch: Batch) => void) {
    const batch: Batch = {
      removed: [],
      fresh: new Set(),
      affected: new Set(),
      tags: new Map(),
      keys: new Map()
    }
    replace(batch)
    this.settle(batch)
  }
  private replace(
    batch: Batch,
    start: number,
    count: number,
    entries: number[],
    patches?: RowPatch[]
  ) {
    const removed = this.items.slice(start, start + count)
    const added = entries.map((entry, i) => this.read(entry, start + i))
    let rows: SceneRows[]
    if (!removed.length && !patches?.length) rows = added.map(item => sceneRows(item.scene))
    else if (patches) {
      rows = removed.map(item => item.row)
      for (let i = patches.length - 1; i >= 0; i--) {
        const p = patches[i]!
        rows.splice(p.at - start, p.remove, ...p.rows)
      }
    } else
      rows = reconcileScenes(
        removed.map(item => item.scene),
        removed.map(item => item.row),
        added.map(item => item.scene)
      )
    const reordered =
      count !== added.length ||
      removed.some((item, i) => item.scene.scene_tag !== added[i]?.scene.scene_tag)
    const touched = new Set<string>()
    if (reordered) {
      for (const item of removed) touched.add(item.scene.scene_tag)
      for (const item of added) touched.add(item.scene.scene_tag)
      for (const tag of touched) {
        const owner = this.first(tag)
        if (owner) this.targets.splice(this.targetIndex(owner.index), 1)
      }
      this.tagRevision++
    }
    if (this.query) {
      let lo = 0,
        hi = this.matches.length
      while (lo < hi) {
        const mid = (lo + hi) >>> 1
        if (this.matches[mid]!.index < start) lo = mid + 1
        else hi = mid
      }
      let end = lo
      while (end < this.matches.length && this.matches[end]!.index < start + count) end++
      this.matches.splice(
        lo,
        end - lo,
        ...added.filter(item => item.tag.includes(this.query) || item.text.includes(this.query))
      )
    }
    const remember = (item: SceneItem) => {
      const tag = item.scene.scene_tag
      if (!batch.tags.has(tag)) batch.tags.set(tag, this.tags.has(tag))
      if (reordered) batch.affected.add(tag)
      for (const key of item.keys) if (!batch.keys.has(key)) batch.keys.set(key, this.keys.has(key))
    }
    for (const item of removed) {
      batch.removed.push(item)
      remember(item)
      this.owners.delete(item.row.id)
      drop(this.tags, item.scene.scene_tag, item)
      for (const link of item.links) drop(this.incoming, link.target, item)
      for (const key of item.keys) {
        const n = this.keys.get(key)!
        if (n === 1) this.keys.delete(key)
        else this.keys.set(key, n - 1)
      }
      if (this.problems.delete(item)) this.issueRevision++
    }
    this.items.splice(start, count, ...added)
    this.scenes.splice(start, count, ...added.map(item => item.scene))
    if (count !== added.length) {
      for (let i = start + added.length; i < this.items.length; i++) {
        const item = this.items[i]!
        item.index = i
        for (const issue of item.issues) issue.sceneIndex = i
      }
      if (this.problems.size) this.issueRevision++
    }
    added.forEach((item, i) => {
      item.row = rows[i] ?? sceneRows(item.scene)
      remember(item)
      this.attach(item)
      batch.fresh.add(item)
    })
    for (const value of touched) {
      const owner = this.first(value)
      if (!owner) continue
      const target = { label: value || 'Untitled scene', value }
      if (!this.targets.length || this.first(this.targets.at(-1)!.value)!.index < owner.index)
        this.targets.push(target)
      else this.targets.splice(this.targetIndex(owner.index), 0, target)
    }
  }
  /** Checks what an edit touched and tells everyone. */
  private settle({ removed, fresh, affected, tags, keys }: Batch) {
    const changed = new Set(fresh)
    for (const [key, had] of keys) if (had !== this.keys.has(key)) this.keyRevision++
    for (const [tag, had] of tags)
      if (had !== this.tags.has(tag) || this.tags.get(tag)?.size !== 1) affected.add(tag)
    for (const tag of affected) {
      for (const item of this.tags.get(tag) ?? []) changed.add(item)
      for (const item of this.incoming.get(tag) ?? []) changed.add(item)
    }
    for (const item of changed) {
      const duplicate = this.first(item.scene.scene_tag) !== item
      if (duplicate || !fresh.has(item)) {
        this.problems.delete(item)
        item.issues = []
        validateScene(item.scene, this.tape.value(item.entry), item.index, duplicate, item.issues)
        this.issueRevision++
      }
      this.checkTargets(item)
    }
    this.notify(removed, changed)
  }
  private notify(removed: SceneItem[], changed: Set<SceneItem>) {
    for (const listener of this.listeners) listener({ removed, changed })
  }
}
