import {
  ARRAY,
  changesFor,
  commaAfter,
  Edits,
  type JsonEdit,
  NONE,
  OBJECT,
  STRING,
  Tape,
  TapeReader,
  type Tags
} from '@salplabs/json-source/tape'
import { grown, Strings } from '@salplabs/columns'
import { singleSelection, type Changes, type EditorDocument } from '@salplabs/pegea/document'
import { controlFor, GROUP, isVector, LIST, TEXT } from './control'
import { propertyOf, type FormJsonType, type FormProperty, type FormSchema } from './formSchema'
import { lineOf, typeOf, type ValueType } from './formText'
import { humanizeKey, jsonValueType, schemaValueTypes, starterValue } from './formValues'
import {
  validateDynamicKey,
  type FormFix,
  type FormIssue,
  type FormIssueSeverity
} from './formValidation'
import { ABSENT, COMMENT, FIELD, PROBLEM, Rows } from './rows'
import { notesIn } from './transformerComment'
import { Kinds, type Kind, type Shape } from './shapes'
import { entryBehind, literalPattern, scanText } from './textSearch'

/** What a form remembers about a value, wherever the value goes. */
const OPEN = 1
const SELECTED = 2
/** The search found a setting that this group doesn't have. */
const OFFERS = 4
const WANTED = 8

/** Numbers go to other values once theirs are gone, so a handle also says which time it is. */
const HANDLE = 2 ** 24

/** What opens by itself in a file that nobody has opened before: about as much as a screen shows. */
const FIRST_ROWS = 60
/** More than this offered at once hides what was found in the file. */
const MOST_OFFERS = 200
/** So many groups with new schemas are listed one by one. */
const MOST_GROUPS = 8

export interface FormOptions {
  /** Standalone JSONC editors show comments. Embedded property forms can omit them. */
  readonly comments?: boolean
  /** The part of the file that the form shows. */
  readonly root?: string
  /**
   * How far {@link FormDocument.widen} can go from the root. The root of such a form has a row of its
   * own, so that somebody can go to it and on to what is around it.
   */
  readonly outermost?: string
  /** Shows one group at a time instead of a tree. */
  readonly isPaged?: boolean
  /** Groups that were open the last time. */
  readonly open?: readonly string[]
  /** The group that a paged form starts with. */
  readonly page?: string
  /** The values of the outermost group can change, but none can come or go. */
  readonly isRootFixed?: boolean
  readonly showsAll?: boolean
  /** What the value is called if it is no group. */
  readonly rootLabel?: string
}

export interface Candidate {
  readonly name: string
  readonly schema: FormSchema | null
}

/** What a row shows, wherever it goes. An absent setting is known by its owner and name. */
export interface Place {
  readonly handle: number
  /** Which comment before or behind the start of the value it is, or its end. */
  readonly comment?: { readonly nth: number; readonly isAfter: boolean; readonly line: number }
  readonly name: string | null
  /** Which problem of the outermost group it is, counted from 1, or 0. */
  readonly problem: number
}

/**
 * The lines of a form for a file, or a part of it. It follows every edit of the text, whoever makes
 * it. A value that changes leaves all lines where they are, and anything else lists only the group
 * again in which it happened.
 */
export class FormDocument {
  /** Shared with everything else that shows the document. */
  readonly tape: Tape
  /** The comments of the file, if this form shows them. */
  readonly comments: Tape['comments'] | undefined
  readonly rows = new Rows()
  /** The group whose members are listed, or the value itself if it is none. */
  root = NONE
  /** The row that commands are for, or {@link NONE}. */
  active = NONE
  /** Goes up when another row is active or something else is selected. */
  selectionVersion = 0
  selectedCount = 0
  problems: readonly FormIssue[] = []
  query = ''
  isReadonly = false
  /** Lists every setting that the file could have, not only those that it has. */
  showsAll: boolean
  isPaged: boolean
  /** The form shows more than it has started with. */
  isWide = false
  /** The value that somebody edits, which a search keeps showing until that is over. */
  held = NONE

  private readonly reader: TapeReader
  /** The numbers that values got. */
  private readonly tags: Tags
  private readonly strings: Strings
  private readonly kinds: Kinds
  private readonly labels: string[] = []
  /** Where rows go while a single group is listed, and the row that the first one will have. */
  private readonly part = new Rows()
  private target = this.rows
  private offset = 0
  private base: string
  private readonly outermost: string | undefined
  private baseHandle = NONE
  private readonly isRootFixed: boolean
  private readonly rootLabel: string | undefined
  /** The group that a paged form shows. */
  private page: string
  private pageHandle = NONE
  private place: Place | null = null

  private flags = new Uint8Array(64)
  /** The entry of every number that a value got. */
  private entries = new Int32Array(64)
  /** How many values had the number before. */
  private uses = new Int32Array(64)
  /** What the language server said about it, if that was anything. */
  private readonly models: (Kind | undefined)[] = []
  /** The version of the text that the model is an answer for. */
  private modelVersions = new Int32Array(64)
  private readonly spare: number[] = []
  private idCount = 0

  private issues: ReadonlyMap<string, readonly FormIssue[]> = new Map()
  /** The values with problems in the order of the file, and the number of each. */
  private problemEntries = new Int32Array(0)
  private problemHandles: number[] = []
  private found: Problem[] = []
  /** The problems came while the text was broken. */
  private isUnplaced = false

  /** What somebody is looking for, the way it is compared. */
  private needle = ''
  private namePattern = /(?:)/
  private titlePattern = /(?:)/
  /** How many matches come before each entry, so that a group knows at once what is inside. */
  private matches: Int32Array | null = null
  private ownMatch = new Uint8Array(0)
  /** The numbers of some entries that an edit brings into another order. */
  private moved: { first: number; ids: Int32Array } | null = null
  /** Nothing has been opened yet, because there was nothing. */
  private isFresh: boolean
  private wasBroken: boolean
  private readonly listeners = new Set<(isSameShape: boolean) => void>()

  constructor(
    readonly document: EditorDocument,
    options: FormOptions = {}
  ) {
    this.base = options.root ?? ''
    this.outermost = options.outermost
    this.isRootFixed = !!options.isRootFixed
    this.rootLabel = options.rootLabel
    this.isPaged = !!options.isPaged
    this.showsAll = !!options.showsAll
    this.page = options.page ?? this.base
    this.reader = new TapeReader(document, isWhole => this.follow(isWhole))
    const { shared, tags } = this.reader
    this.tags = tags
    this.tape = shared.tape
    this.strings = shared.strings
    this.kinds = new Kinds(shared.strings)
    this.comments = options.comments ? shared.tape.comments : undefined
    this.wasBroken = this.isBroken
    this.isFresh = !options.open
    if (options.open) this.openAll(options.open)
    else this.openFirst()
    if (this.hasRootRow) this.openAll([this.base])
    this.list()
  }

  /** Runs after the form has followed an edit. Lines stay where they are if only values changed. */
  subscribe(listener: (isSameShape: boolean) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  dispose(): void {
    this.reader.dispose()
    this.listeners.clear()
  }

  /** Nobody looks at the form, so edits of the text can wait. */
  pause(): void {
    this.reader.pause()
  }

  /** Follows the text again, with everything that has happened to it in the meantime as one edit. */
  resume(): void {
    this.reader.resume()
  }

  get isBroken(): boolean {
    return this.tape.isBroken || !this.tape.count
  }

  get canEdit(): boolean {
    return !this.isReadonly && !this.isBroken
  }

  private changed(isSameShape: boolean): void {
    this.listeners.forEach(listener => listener(isSameShape))
  }

  // Following the text

  /** After an edit, or after more of them than the tape has kept track of. */
  private follow(isWhole: boolean): void {
    const { tape, tags, wasBroken, comments } = this
    this.wasBroken = this.isBroken
    if (tape.isBroken && !isWhole) {
      this.changed(wasBroken)
      return
    }
    const { container, first, isSameShape, grown, grownComments } = tape.damage
    const moved = isWhole ? null : this.moved
    if (moved)
      for (let at = 0; at < moved.ids.length; at++) tags.set(moved.first + at, moved.ids[at]!)
    else for (let at = 0; at < tags.lostCount; at++) this.release(tags.lost[at]!)
    tags.lostCount = 0
    this.moved = null
    if (isWhole || moved || !isSameShape)
      tags.locate(this.entries, isWhole ? 0 : (moved?.first ?? first))
    if (
      isSameShape &&
      !isWhole &&
      !(comments && tape.commentsChanged) &&
      !moved &&
      !this.query &&
      !wasBroken &&
      !this.hasOtherVectors()
    ) {
      this.changed(true)
      return
    }
    // The file has loaded only now.
    if (this.isFresh) this.openFirst()
    const hasSameProblems = this.followProblems()
    if (this.needle) this.search()
    const isPart =
      hasSameProblems && !isWhole && !wasBroken && container !== NONE && this.canListPart
    if (isPart) this.listGroup(container, grown, comments ? grownComments : 0)
    else this.list()
    this.changed(false)
  }

  /** Whether a list has become numbers that share a row, or stopped being that. */
  private hasOtherVectors(): boolean {
    const { tape, rows } = this
    const { container, first, end } = tape.damage
    for (let at = container; at !== NONE && at < end; at = at < first ? first : at + 1) {
      if (tape.kind(at) !== ARRAY || tape.after(at) - at > 5) continue
      const row = rows.of(at)
      if (row === NONE || !this.isOpen(at) || tape.after(at) === at + 1) continue
      if (!this.isPaged && this.listsMembers(row) === this.isVector(at, rows.shape[row]!))
        return true
    }
    return false
  }

  private isVector(entry: number, shape: Shape | null): boolean {
    return isVector(this.tape, entry, shape && shape.schema, this.comments)
  }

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

  private release(id: number): void {
    if (this.flags[id]! & SELECTED) this.selectedCount--
    this.flags[id] = 0
    this.setKind(id, undefined)
    this.entries[id] = NONE
    this.uses[id]!++
    this.spare.push(id)
  }

  /** A number that stays with a value for as long as there is one, and never means another. */
  private handleOf(entry: number): number {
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

  private setFlag(entry: number, flag: number): void {
    // A new number can come with a new array.
    const id = this.idOf(entry)
    this.flags[id]! |= flag
  }

  // What is open

  isOpen(entry: number): boolean {
    return this.hasFlag(entry, OPEN)
  }

  private openAll(pointers: readonly string[]): void {
    this.tape.findAll(pointers, (entry, isThere) => {
      if (isThere && this.tape.kind(entry) <= ARRAY) this.setFlag(entry, OPEN)
    })
  }

  /** Opens groups level by level, as long as everything fits on a screen. */
  private openFirst(): void {
    const { tape } = this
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
        this.setFlag(at, OPEN)
        waiting.push(at)
      }
    }
  }

  setOpen(entry: number, isOpen: boolean, isDeep = false): void {
    if (entry === NONE || this.tape.kind(entry) > ARRAY) return
    const { tape } = this
    const end = isDeep ? tape.after(entry) : entry + 1
    if (isDeep && isOpen && entry === this.root && !this.isPaged && !this.query)
      this.rows.reserve(end - entry + (this.comments?.count ?? 0))
    for (let at = entry; at < end; at++) {
      if (tape.kind(at) > ARRAY) continue
      if (isOpen) this.setFlag(at, OPEN)
      else if (this.tags.of(at) !== NONE) this.flags[this.tags.of(at)]! &= ~OPEN
    }
    this.relistGroup(entry)
  }

  openPointers(): readonly string[] {
    const open: number[] = []
    for (let at = 0; at < this.tape.count; at++) if (this.hasFlag(at, OPEN)) open.push(at)
    return this.tape.pointers(open)
  }

  setShowsAll(showsAll: boolean): void {
    if (showsAll === this.showsAll) return
    this.showsAll = showsAll
    this.relist()
  }

  // Pages

  get pagePointer(): string {
    return this.page
  }

  /** The value that the form is for, wherever it goes. */
  private findBase(): number {
    const { base, tape, baseHandle } = this
    if (!base) return tape.count ? 0 : NONE
    let entry = this.entryOf(baseHandle)
    // Something with the same name takes its place, but the next item of a list is another value.
    if (entry !== NONE || (baseHandle !== NONE && /\/\d+(\/|$)/.test(base))) return entry
    entry = tape.find(base)
    if (entry !== NONE) this.baseHandle = this.handleOf(entry)
    return entry
  }

  /** The root is the first row, and not only what is around all rows. */
  private get hasRootRow(): boolean {
    return this.outermost !== undefined && !this.isPaged
  }

  /** Whether there is a group around the root that the form can show as well. */
  get canWiden(): boolean {
    const { outermost, tape, root } = this
    if (!this.hasRootRow || this.isBroken || this.query || root === NONE) return false
    const top = tape.find(outermost!)
    return top !== NONE && isWithin(tape, root, top)
  }

  /** Shows the group around the root as well, with everything else as it is. */
  widen(): boolean {
    if (!this.canWiden) return false
    const { tape } = this
    const around = tape.parent(this.root)
    this.base = tape.pointer(around)
    this.baseHandle = this.handleOf(around)
    this.isFresh = false
    this.isWide = true
    this.setFlag(around, OPEN)
    this.relist()
    return true
  }

  /** The page is the outermost one. */
  get isAtTop(): boolean {
    return !this.isPaged || this.root === this.findBase()
  }

  setPaged(isPaged: boolean): void {
    if (isPaged === this.isPaged) return
    this.isPaged = isPaged
    // The row that somebody looks at stays on the screen.
    if (!isPaged) this.openAround(this.root)
    else if (this.active !== NONE) {
      this.page = this.tape.pointer(this.ownerOf(this.active))
      this.pageHandle = NONE
    }
    this.relist()
  }

  /** Opens a group and everything around it. */
  private openAround(entry: number): void {
    for (let at = entry; at !== NONE; at = this.tape.parent(at)) this.setFlag(at, OPEN)
  }

  /** Shows a group as the page. */
  enter(entry: number): void {
    if (this.tape.kind(entry) > ARRAY) return
    this.page = this.tape.pointer(entry)
    this.pageHandle = NONE
    this.place = null
    this.query = ''
    this.search()
    this.relist()
  }

  /** Goes to the group around the page, with the page as its active row. */
  leave(): boolean {
    if (this.isAtTop || this.root === NONE) return false
    const { root, tape } = this
    this.enter(tape.parent(root))
    this.activate(this.rows.of(root))
    return true
  }

  // Schemas

  private setKind(id: number, kind: Kind | undefined): void {
    const old = this.models[id]
    this.models[id] = kind
    if (old) this.kinds.release(old)
  }

  /** What the members of a group have to look like, which the group around it may have declared. */
  private shapeOf(entry: number, declared: Shape | null): Shape | null {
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
  private declaredAt(entry: number): Shape | null {
    const parent = entry === NONE ? NONE : this.tape.parent(entry)
    return parent === NONE ? null : (this.shapeAt(parent)?.member(this.tape.key(entry)) ?? null)
  }

  /** What the members of a group have to look like. */
  shapeAt(entry: number): Shape | null {
    return this.shapeOf(entry, this.declaredAt(entry))
  }

  /** The same for the group in a row. */
  shapeOfRow(row: number): Shape | null {
    return this.shapeOf(this.rows.entry[row]!, this.rows.shape[row]!)
  }

  /** What a value has to look like. */
  schemaAt(entry: number): FormSchema | null {
    return this.declaredAt(entry)?.schema ?? null
  }

  /**
   * The handles of groups whose members are on the screen or lead there, and whose schema is
   * unknown or belongs to an older text. Schemas can depend on values.
   */
  wanted(first: number, last: number): number[] {
    const { rows, tape } = this
    const { version } = this.document
    const handles: number[] = []
    const want = (entry: number) => {
      if (entry === NONE || tape.kind(entry) > ARRAY) return
      const id = this.idOf(entry)
      if (this.modelVersions[id] === version || this.flags[id]! & WANTED) return
      this.flags[id]! |= WANTED
      handles.push(this.uses[id]! * HANDLE + id)
    }
    if (this.isBroken || this.root === NONE) return []
    for (let at = this.root; at !== NONE; at = tape.parent(at)) want(at)
    let parent = NONE
    for (let row = Math.max(0, first); row <= last && row < rows.count; row++) {
      if (rows.kind[row] === FIELD && this.showsMembers(row)) want(rows.entry[row]!)
      if (rows.parent[row] === parent) continue
      parent = rows.parent[row]!
      for (let up = parent; up !== NONE; up = rows.parent[up]!) {
        const owner = rows.entry[up]!
        if (this.hasFlag(owner, WANTED)) break
        want(owner)
      }
    }
    for (let i = 0; i < handles.length; i++) this.flags[handles[i]! % HANDLE]! &= ~WANTED
    return handles
  }

  /**
   * What the language server said about some groups, or about the items of those that are lists. They
   * may be gone by now.
   */
  setModels(
    handles: readonly number[],
    models: readonly (FormSchema | null)[],
    version: number,
    issues?: ReadonlyMap<string, readonly FormIssue[]>
  ): void {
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
    if (!groups.length) {
      if (issues) this.setIssues(issues)
      return
    }
    if (this.needle) this.countMatches()
    if (issues) {
      // A standalone schema answer can contain diagnostics for the same document.
      this.issues = issues
      this.findProblems()
      this.relist()
      return
    }
    if (!this.canListPart || groups.length > MOST_GROUPS) this.list()
    else for (const group of groups) this.listGroup(group)
    this.changed(false)
  }

  /** What the language server said may not be true any more. It stays until there is an answer. */
  outdate(): void {
    this.modelVersions.fill(-1)
  }

  // Problems

  setIssues(issues: ReadonlyMap<string, readonly FormIssue[]>): void {
    this.issues = issues
    const { problems, problemEntries, listedProblems } = this
    this.findProblems()
    if (
      problems.length === this.problems.length &&
      problemEntries.every((entry, at) => entry === this.problemEntries[at]) &&
      problems.every((issue, at) => isSameIssue(issue, this.problems[at]!))
    )
      return
    // Rows of problems know them by their numbers, which can be others now.
    if (listedProblems || this.listedProblems) this.relist()
    else this.changed(false)
  }

  /**
   * Problems stay with their values, and go with them. Returns false if they are not in the same
   * order any more.
   */
  private followProblems(): boolean {
    if (this.isUnplaced) {
      this.findProblems()
      return false
    }
    const { problemHandles, problemEntries } = this
    let isSame = true
    let last = 0
    for (let at = 0; at < problemHandles.length; at++) {
      const entry = this.entryOf(problemHandles[at]!)
      isSame &&= entry >= last
      last = problemEntries[at] = entry
    }
    if (isSame) return true
    const { found } = this
    found.forEach((problem, at) => (problem.entry = problemEntries[at]!))
    this.placeProblems(found.filter(({ entry }) => entry !== NONE))
    return false
  }

  private findProblems(): void {
    const found: Problem[] = []
    this.isUnplaced = this.isBroken
    // Something that is missing is a problem of whatever should have it.
    if (!this.isBroken && this.issues.size)
      this.tape.findAll(this.issues.keys(), (entry, _, pointer) => {
        for (const issue of this.issues.get(pointer)!) found.push({ entry, issue, pointer })
      })
    this.placeProblems(found)
  }

  private placeProblems(found: Problem[]): void {
    found.sort((a, b) => a.entry - b.entry)
    this.found = found
    this.problems = found.map(({ issue }) => issue)
    this.problemEntries = Int32Array.from(found, ({ entry }) => entry)
    this.problemHandles = found.map(({ entry }) => this.handleOf(entry))
  }

  /** How many of the problems have rows of their own. */
  private get listedProblems(): number {
    const { root } = this
    if (root === NONE || this.query || this.hasRootRow || !this.problemEntries.length) return 0
    return this.firstProblem(root + 1) - this.firstProblem(root)
  }

  /**
   * The numbers of the problems that a row has, those of numbers that share it included. What is
   * wrong inside a group belongs to other rows.
   */
  problemsOf(row: number): number[] {
    const { rows } = this
    if (rows.kind[row] === PROBLEM) return [rows.detail[row]!]
    if (rows.kind[row] !== FIELD) return []
    const entry = rows.entry[row]!
    const end = this.isVector(entry, rows.shape[row]!) ? this.tape.after(entry) : entry + 1
    const first = this.firstProblem(entry)
    return Array.from({ length: this.firstProblem(end) - first }, (_, at) => first + at)
  }

  /** Says which number a problem is about, if the row has several. */
  partOf(row: number, problem: number): string {
    const part = this.problemEntries[problem]! - this.rows.entry[row]!
    return part ? `Number ${part}: ` : ''
  }

  messageOf(row: number, problem: number): string {
    return this.partOf(row, problem) + this.problems[problem]!.message
  }

  /** Everything that is wrong in a row, for who can't see the lines under it. */
  messagesOf(row: number): string {
    return this.problemsOf(row)
      .map(problem => this.messageOf(row, problem))
      .join(' ')
  }

  /** How bad the worst problem of a row is, or null if it has none. */
  severityOf(row: number): FormIssueSeverity | null {
    if (!this.problems.length) return null
    const found = this.problemsOf(row).map(problem => this.problems[problem]!.severity)
    return SEVERITIES.find(severity => found.includes(severity)) ?? null
  }

  /** The fixes for a problem, by its number. */
  fixesOf(problem: number): readonly FormFix[] {
    return (this.canEdit && this.problems[problem]?.fixes) || []
  }

  /** Uses a fix that was offered for a part of a row, if it is still offered. */
  fixPart(row: number, part: string, title: string): void {
    for (const problem of this.problemsOf(row)) {
      const fix = this.fixesOf(problem).find(fix => fix.title === title)
      if (fix && this.partOf(row, problem) === part) return void this.fix(problem, fix)
    }
  }

  /** Uses a fix for a problem. Its value may have moved since the server looked. */
  fix(problem: number, { edit }: FormFix): boolean {
    const { tape } = this
    let entry = this.problemEntries[problem]!
    const known = this.found[problem]!.pointer.split('/')
    const path = edit.pointer.split('/')
    let depth = 0
    for (let at = entry; at > 0; at = tape.parent(at)) depth++
    let shared = 0
    while (shared < depth && path[shared + 1] === known[shared + 1]) shared++
    for (; depth > shared; depth--) entry = tape.parent(entry)
    const pointer = [tape.pointer(entry), ...path.slice(shared + 1)].join('/')
    return this.edit({ ...edit, pointer })
  }

  /** The number of the first problem at an entry or behind it. */
  private firstProblem(entry: number): number {
    let low = 0
    let high = this.problemEntries.length
    while (low < high) {
      const middle = (low + high) >> 1
      if (this.problemEntries[middle]! < entry) low = middle + 1
      else high = middle
    }
    return low
  }

  /** How many problems there are in a group, without its own. */
  problemsInside(entry: number): number {
    return this.firstProblem(this.tape.after(entry)) - this.firstProblem(entry + 1)
  }

  /** The value that has a problem, by its number. */
  problemEntry(index: number): number {
    return this.problemEntries[index] ?? NONE
  }

  /** The value with the next problem behind a row, starting again at the top. */
  nextProblem(): number {
    const { active } = this
    let last = NONE
    if (active !== NONE) {
      const own = this.problemsOf(active).at(-1) ?? NONE
      last = Math.max(this.rows.entry[active]!, this.problemEntry(own))
    }
    const next = this.problemEntry(this.firstProblem(last + 1))
    return next === NONE ? this.problemEntry(0) : next
  }

  // Search

  setQuery(query: string): void {
    if (query === this.query) return
    this.query = query
    this.search()
    this.relist()
  }

  private search(): void {
    this.needle = this.query.trim().toLowerCase()
    if (!this.needle) {
      this.clearOffers()
      this.matches = null
      this.ownMatch = new Uint8Array(0)
      return
    }
    const { tape, strings, needle } = this
    const { count, text } = tape
    if (this.ownMatch.length < count) this.ownMatch = new Uint8Array(count + (count >> 3))
    else this.ownMatch.fill(0)
    const own = this.ownMatch
    const literal = literalPattern(needle)
    const pattern = new RegExp(literal, 'gi')
    const look = (letter?: string) => {
      let entry = 0
      let next = 0
      scanText(text, needle, (piece, offset, before) => {
        for (;;) {
          let at = Math.max(0, next - offset)
          if (letter) at = piece.indexOf(letter, at)
          else {
            pattern.lastIndex = at
            at = pattern.test(piece) ? pattern.lastIndex - needle.length : NONE
          }
          if (at < 0 || (at += offset) >= before) return
          entry = entryBehind(tape, entry, at)
          if (entry === count) next = text.length
          else if (tape.memberStart(entry) > at) next = at + 1
          else {
            own[entry] = 1
            next = tape.kind(entry) <= ARRAY ? tape.start(entry) + 1 : tape.end(entry)
          }
        }
      })
    }
    // A single letter is almost everywhere, and a pattern takes longer to find the next one.
    if (needle.length > 1 || needle > '~') look()
    else for (const letter of new Set([needle, needle.toUpperCase()])) look(letter)
    this.namePattern = new RegExp(literal.replaceAll(' ', '_'), 'i')
    this.titlePattern = new RegExp(literal, 'i')
    const held = this.entryOf(this.held)
    if (held !== NONE) own[held] = 1
    // Names look different in a form, but there are only a few hundred of them: 1 is found, 2 is not.
    const names = new Uint8Array(strings.size)
    for (let at = 0; at < count; at++) {
      const key = tape.key(at)
      if (key < 0) continue
      names[key] ||= this.titlePattern.test(this.labelOf(key)) ? 1 : 2
      if (names[key] === 1) own[at] = 1
    }
    this.countMatches()
  }

  /** Settings that somebody may be looking for, and how many matches there are up to each value. */
  private countMatches(): void {
    const { tape, tags, ownMatch, flags } = this
    const { count } = tape
    this.findOffers()
    if (!this.matches || this.matches.length <= count)
      this.matches = new Int32Array(count + 1 + (count >> 3))
    const { matches } = this
    let sum = 0
    for (let at = 0; at < count; at++) {
      const id = tags.of(at)
      if (ownMatch[at] || (id !== NONE && flags[id]! & OFFERS)) sum++
      matches[at + 1] = sum
    }
  }

  private clearOffers(): void {
    for (let id = 0; id < this.idCount; id++) this.flags[id]! &= ~OFFERS
  }

  /**
   * Finds groups that could have a setting with such a name. If that is true for too many of them,
   * only those around the active row offer theirs.
   */
  private findOffers(): void {
    this.clearOffers()
    if (!this.canEdit) return
    let offers = 0
    for (let id = 0; id < this.idCount; id++) {
      const at = this.entries[id]!
      if (at === NONE || !this.models[id]) continue
      const found = this.offersOf(at)
      if (!found) continue
      this.flags[id]! |= OFFERS
      offers += found
      if (offers > MOST_OFFERS) break
    }
    if (offers <= MOST_OFFERS) return
    this.clearOffers()
    const { tape, place } = this
    let entry = place ? this.entryOf(place.handle) : 0
    if (entry === NONE) entry = 0
    for (let at = entry; at !== NONE; at = tape.parent(at)) {
      const id = this.tags.of(at)
      if (id !== NONE && this.models[id] && this.offersOf(at)) this.flags[id]! |= OFFERS
    }
  }

  private offersOf(owner: number): number {
    const { tape } = this
    const kind = this.models[this.tags.of(owner)]
    if (!kind || kind.isList || tape.kind(owner) !== OBJECT) return 0
    const { members } = kind
    const places = members.suggested
    if (!places.length) return 0
    tape.visit(owner)
    let count = 0
    for (let i = 0; i < places.length; i++) {
      const place = places[i]!
      if (
        !tape.has(members.keys[place]!) &&
        members.matches(place, this.namePattern, this.titlePattern)
      )
        count++
    }
    return count
  }

  // Listing

  /** Lists everything again, for example after it has become read-only. */
  relist(): void {
    this.list()
    this.changed(false)
  }

  /** Rows of a tree can be listed group by group. */
  private get canListPart(): boolean {
    return !this.isPaged && !this.matches && !this.base && this.root === 0 && this.canEdit
  }

  private relistGroup(group: number): void {
    if (this.canListPart) this.listGroup(group)
    else this.list()
    this.changed(false)
  }

  /**
   * Lists the members of one group again, and leaves everything else where it is. If the file has
   * `grown` in there, whatever is behind the group moves along.
   */
  private listGroup(group: number, grown = 0, addedComments = 0): void {
    const { tape, rows, part } = this
    if (group === this.root) {
      this.list()
      return
    }
    const row = rows.of(group)
    let end: number
    if (row === NONE) {
      if (!grown && !addedComments) return
      // Nobody sees it, but its place is known from the last row before it.
      end = 0
    } else {
      const first = row + 1
      end = rows.after(row)
      part.clear()
      const isListed = tape.kind(group) <= ARRAY && this.isOpen(group)
      if (isListed && !this.isVector(group, rows.shape[row]!)) {
        this.comment = this.comments?.lowerBound(tape.start(group)) ?? 0
        this.target = part
        this.offset = first
        const depth = rows.depth[row]! + 1
        this.listMembers(group, this.shapeOfRow(row), depth, row, false)
        this.target = rows
        this.offset = 0
      }
      rows.splice(first, end, part)
      end = first + part.count
      part.shape.fill(null, 0, part.count)
    }
    if (addedComments) {
      const after = tape.end(group)
      const ranges = this.comments!
      const limit = ranges.lowerBound(after) - addedComments
      // A trailing annotation belongs to the row above the splice, but follows its children in source.
      for (let i = row; i !== NONE; i = rows.parent[i]!)
        if (~rows.detail[i]! >= limit) rows.detail[i]! -= addedComments
      for (let i = end; i < rows.count; i++) {
        const detail = rows.detail[i]!
        if (rows.kind[i] === COMMENT && detail >= limit) rows.detail[i]! += addedComments
        else if (rows.kind[i] === FIELD && ~detail >= limit) rows.detail[i]! -= addedComments
      }
    }
    if (grown) {
      const { entry, count } = rows
      for (let at = end; at < count; at++) if (entry[at]! > group) entry[at]! += grown
    }
    this.active = this.findPlace()
  }

  private list(): void {
    const { tape, rows } = this
    const before = rows.count
    rows.clear()
    const { isPaged, query } = this
    this.root = this.findBase()
    if (this.root === NONE) {
      rows.release(before)
      this.active = NONE
      return
    }
    const isSearch = !!this.matches
    if (isPaged && !isSearch) this.root = this.findPage()
    const isGroup = tape.kind(this.root) <= ARRAY
    const declared = this.declaredAt(this.root)
    this.comment = this.root ? (this.comments?.lowerBound(tape.start(this.root)) ?? 0) : 0
    this.readHead()
    if (!query && !this.root) this.commentsBefore(tape.start(0), 0, 0, NONE)
    if (this.hasRootRow) this.listRoot(declared)
    else if (!isGroup) this.add(this.root, 0, NONE, 0, declared)
    else {
      const first = this.firstProblem(this.root)
      for (let at = 0; at < this.listedProblems; at++)
        rows.add(PROBLEM, this.root, 0, NONE, first + at, null)
      if (isPaged && isSearch) this.listMatches(this.root, declared)
      else this.listMembers(this.root, this.shapeOf(this.root, declared), 0, NONE, false)
    }
    if (!query && !this.root) this.commentsBefore(Infinity, 0, 0, NONE)
    rows.release(before)
    this.active = this.findPlace()
  }

  private listRoot(declared: Shape | null): void {
    const { tape, root } = this
    const row = this.add(root, 0, NONE, root ? tape.indexOf(root) : 0, declared)
    if (tape.kind(root) > ARRAY || this.isVector(root, declared)) return
    if (this.matches || this.isOpen(root))
      this.listMembers(root, this.shapeOf(root, declared), 1, row, false)
  }

  private findPage(): number {
    const { tape } = this
    const top = this.root
    const base = tape.pointer(top)
    let entry = this.entryOf(this.pageHandle)
    // A page that is gone leads to what was around it.
    while (entry === NONE) {
      entry = tape.find(this.page)
      if (entry !== NONE && tape.kind(entry) > ARRAY && this.page !== base) entry = NONE
      if (entry === NONE) this.page = this.page.slice(0, this.page.lastIndexOf('/'))
      if (!this.page.startsWith(base)) {
        this.page = base
        entry = top
        break
      }
    }
    this.pageHandle = this.handleOf(entry)
    this.page = tape.pointer(entry)
    return entry
  }

  /** A single forward merge with the tape. Jump past folded subtrees without walking their comments. */
  private comment = 0

  /** The comment with the statements for a build, and its lines that say something else. */
  private head: { readonly index: number; readonly notes: readonly string[] } | null = null

  private readHead(): void {
    this.head = null
    const { comments, tape } = this
    if (!comments) return
    const { text } = tape
    for (let index = 0; index < comments.count && comments.start(index) < tape.start(0); index++) {
      const comment = text.slice(comments.start(index), comments.end(index))
      const notes = comment.startsWith('/*') ? notesIn(comment) : null
      if (notes) this.head = { index, notes }
      // Only comments for the linter can be above it.
      if (notes || !comment.includes('salp-ignore')) return
    }
  }

  private commentsBefore(until: number, owner: number, depth: number, parent: number): void {
    const { tape, target } = this
    const ranges = this.comments
    if (!ranges) return
    const { text } = tape
    while (this.comment < ranges.count && ranges.start(this.comment) < until) {
      const i = this.comment++
      const notes = this.head?.index === i ? this.head.notes : null
      if (notes?.length === 0) continue
      const breaks = ranges.multiline(i)
        ? text.lineAt(ranges.end(i)) - text.lineAt(ranges.start(i))
        : 0
      const lines = notes ? notes.length - 1 : breaks
      target.add(COMMENT, owner, depth, parent, i, null)
      // Continuations point back to the first row. No line strings are allocated here.
      for (let n = 1; n <= lines; n++) target.add(COMMENT, owner, depth, parent, -n, null)
    }
  }

  commentIndex(row: number): number {
    const { kind, detail } = this.rows
    const value = detail[row]!
    if (kind[row] === FIELD) return value < 0 ? ~value : NONE
    return kind[row] !== COMMENT ? NONE : value < 0 ? detail[row + value]! : value
  }

  commentLine(row: number): string {
    const ranges = this.comments!
    const i = this.commentIndex(row)
    const { text } = this.document
    const from = ranges.start(i)
    const part = this.rows.kind[row] === COMMENT ? Math.max(0, -this.rows.detail[row]!) : 0
    if (this.head?.index === i) return this.head.notes[part]!.slice(0, 512)
    if (!ranges.multiline(i)) return text.slice(from, Math.min(from + 512, ranges.end(i))).trimEnd()
    const line = text.lineAt(from) + part
    const start = part ? text.lineStart(line) : from
    return text.slice(start, Math.min(start + 512, text.lineEnd(line), ranges.end(i))).trim()
  }

  private listMembers(
    owner: number,
    shape: Shape | null,
    depth: number,
    parent: number,
    isWhole: boolean
  ): void {
    const { tape, matches, isPaged } = this
    const end = tape.after(owner)
    const comments = !matches && this.comments?.count ? this.comments : null
    let index = 0
    for (let at = owner + 1; at < end; at = tape.after(at), index++) {
      const isFound = !matches || matches[tape.after(at)]! > matches[at]!
      if (!isFound && !isWhole) continue
      if (
        comments &&
        this.comment < comments.count &&
        comments.start(this.comment) < tape.start(at)
      )
        this.commentsBefore(tape.start(at), owner, depth, parent)
      const member = shape && shape.member(tape.key(at))
      const row = this.add(at, depth, parent, index, member)
      if (
        tape.kind(at) <= ARRAY &&
        !isPaged &&
        !this.isVector(at, member) &&
        ((matches && this.hasInnerMatch(at)) || this.isOpen(at))
      ) {
        const isAll = isWhole || (!!matches && !!this.ownMatch[at])
        this.listMembers(at, this.shapeOf(at, member), depth + 1, row, isAll)
      }
      if (!comments || this.comment >= comments.count) continue
      const stop = tape.end(at)
      if (comments.start(this.comment) < stop) this.comment = comments.lowerBound(stop)
      if (
        this.comment >= comments.count ||
        !comments.trailing(this.comment) ||
        isPaged ||
        tape.key(at) < 0
      )
        continue
      const next = tape.after(at)
      const start = comments.start(this.comment)
      if (start < (next < end ? tape.memberStart(next) : tape.end(owner) - 1))
        this.target.detail[row - this.offset] = ~this.comment++
    }
    if (comments && this.comment < comments.count && comments.start(this.comment) < tape.end(owner))
      this.commentsBefore(tape.end(owner), owner, depth, parent)
    if (tape.kind(owner) === OBJECT) this.listAbsent(owner, shape, depth, parent)
  }

  private hasInnerMatch(entry: number): boolean {
    const matches = this.matches!
    return matches[this.tape.after(entry)]! > matches[entry + 1]! || this.hasFlag(entry, OFFERS)
  }

  /** Settings that have to be there, and those that somebody is looking for. */
  private listAbsent(owner: number, shape: Shape | null, depth: number, parent: number): void {
    if (!shape?.schema.properties.length || !this.canEdit || shape.schema.readOnly) return
    const isSearch = !!this.matches
    if (isSearch && !this.hasFlag(owner, OFFERS)) return
    const { members } = shape
    const places = isSearch ? members.suggested : this.showsAll ? members.shown : members.required
    if (!places.length) return
    this.tape.visit(owner)
    for (let i = 0; i < places.length; i++) {
      const place = places[i]!
      if (
        !this.tape.has(members.keys[place]!) &&
        (!isSearch || members.matches(place, this.namePattern, this.titlePattern))
      )
        this.target.add(ABSENT, owner, depth, parent, place, shape)
    }
  }

  /** All matches one below the other, wherever they are. */
  private listMatches(owner: number, declared: Shape | null): void {
    const { tape, matches, ownMatch } = this
    const shape = this.shapeOf(owner, declared)
    const end = tape.after(owner)
    let index = 0
    for (let at = owner + 1; at < end; at = tape.after(at), index++) {
      if (matches![tape.after(at)] === matches![at]) continue
      const member = shape && shape.member(tape.key(at))
      if (ownMatch[at]) this.add(at, 0, NONE, index, member)
      if (tape.kind(at) <= ARRAY) this.listMatches(at, member)
    }
    if (tape.kind(owner) === OBJECT) this.listAbsent(owner, shape, 0, NONE)
  }

  private add(
    entry: number,
    depth: number,
    parent: number,
    index: number,
    shape: Shape | null
  ): number {
    return this.offset + this.target.add(FIELD, entry, depth, parent, index, shape)
  }

  // The active row and the selection

  /** Makes a row the one that commands are for. */
  activate(row: number): void {
    if (row < 0 || row >= this.rows.count) row = NONE
    if (this.active !== row) this.selectionVersion++
    this.active = row
    if (row === NONE) this.place = null
    else this.place = this.placeAt(row)
  }

  /** What to remember of a row in order to find it after any edit. */
  placeAt(row: number): Place {
    const { rows } = this
    if (rows.kind[row] === COMMENT) return this.placeOfComment(row)
    const entry = rows.entry[row]!
    return {
      handle: this.handleOf(entry),
      name: rows.kind[row] === ABSENT ? this.nameOf(row) : null,
      problem: rows.kind[row] === PROBLEM ? row + 1 : 0
    }
  }

  /** Comments have no numbers, so they are counted from the value before them or around them. */
  private placeOfComment(row: number): Place {
    const { rows, tape } = this
    const ranges = this.comments!
    const index = this.commentIndex(row)
    const start = ranges.start(index)
    const owner = rows.entry[row]!
    const end = tape.after(owner)
    let entry = owner
    for (let at = owner + 1; at < end && tape.memberStart(at) < start; at = tape.after(at))
      entry = at
    const isAfter = start >= tape.end(entry)
    const nth = index - ranges.lowerBound(isAfter ? tape.end(entry) : tape.start(entry))
    const line = Math.max(0, -rows.detail[row]!)
    return { handle: this.handleOf(entry), name: null, problem: 0, comment: { nth, isAfter, line } }
  }

  private rowOfComment(place: Place, entry: number): number {
    const { rows, tape } = this
    const { nth, isAfter, line } = place.comment!
    const index = nth + this.comments!.lowerBound(isAfter ? tape.end(entry) : tape.start(entry))
    const row = this.rowWithComment(index)
    if (row === NONE) return NONE
    // Behind the last one there, the same number belongs to a comment of another value.
    const found = this.placeOfComment(row)
    if (found.handle !== place.handle || found.comment!.isAfter !== isAfter) return NONE
    const isThere = line && row + line < rows.count && rows.kind[row + line] === COMMENT
    return isThere && rows.detail[row + line] === -line ? row + line : row
  }

  /** The first row of a comment that has rows of its own. */
  private rowWithComment(index: number): number {
    const { kind, detail, count } = this.rows
    for (let row = 0; row < count; row++)
      if (kind[row] === COMMENT && detail[row] === index) return row
    return NONE
  }

  /** The row of a place, or {@link NONE} if it is gone or in a closed group. */
  rowAt(place: Place): number {
    const { rows } = this
    const { handle, name, problem } = place
    const entry = this.entryOf(handle)
    if (entry === NONE) return NONE
    if (place.comment) return this.rowOfComment(place, entry)
    // Another one takes the place of the last.
    for (let row = Math.min(problem, rows.count) - 1; row >= 0; row--)
      if (rows.kind[row] === PROBLEM && rows.entry[row] === entry) return row
    const field = rows.of(entry)
    if (name === null) return field
    const added = this.tape.named(entry, name)
    if (added !== NONE) return rows.of(added)
    for (let row = field + 1; row < rows.count; row++)
      if (rows.kind[row] === ABSENT && rows.entry[row] === entry && this.nameOf(row) === name)
        return row
    return NONE
  }

  private findPlace(): number {
    const { place, rows } = this
    if (!place) return NONE
    const entry = this.entryOf(place.handle)
    if (entry === NONE) {
      // It was removed, so the next one takes its place.
      const next = Math.min(this.active, rows.count - 1)
      this.activate(next)
      return next
    }
    let row = this.rowAt(place)
    if (row !== NONE) {
      // It exists now.
      if (place.name !== null && rows.kind[row] === FIELD) this.activate(row)
      return row
    }
    // What is around it was closed.
    row = rows.of(entry)
    for (let up = entry; row === NONE && up > this.root;) {
      up = this.tape.parent(up)
      row = rows.of(up)
    }
    return row
  }

  isMarked(entry: number): boolean {
    return this.hasFlag(entry, SELECTED)
  }

  isSelected(row: number): boolean {
    return (
      this.selectedCount > 0 &&
      this.rows.kind[row] === FIELD &&
      this.isMarked(this.rows.entry[row]!)
    )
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

  /** Selects all fields between two rows. */
  selectRange(from: number, to: number): void {
    this.clearSelection()
    for (let row = Math.min(from, to); row <= Math.max(from, to); row++)
      if (this.rows.kind[row] === FIELD) this.setSelected(this.rows.entry[row]!, true)
  }

  /** Selects the same setting in all groups of the same kind, whether they are open or not. */
  selectAlike(entry: number): number {
    const { tape } = this
    const key = tape.key(entry)
    const outer = key < 0 ? NONE : tape.key(tape.parent(entry))
    this.clearSelection()
    if (key < 0) return 0
    const base = this.findBase()
    for (let at = base; at < tape.after(base); at++) {
      if (tape.key(at) !== key || tape.kind(at) !== tape.kind(entry)) continue
      // `value` alone means nothing. The one in `minecraft:health` does.
      if (at === entry || tape.key(tape.parent(at)) === outer) this.setSelected(at, true)
    }
    return this.selectedCount
  }

  /** What commands are for: the selection, or else the active row. Without what is inside of others. */
  targets(): number[] {
    const { rows, active } = this
    const isField = active !== NONE && rows.kind[active] === FIELD
    if (!this.selectedCount) return isField ? [rows.entry[active]!] : []
    return this.chosen(() => true)
  }

  /** The selected values that something fits, without those inside of others. */
  private chosen(fits: (entry: number) => boolean): number[] {
    const chosen: number[] = []
    for (let id = 0; id < this.idCount; id++)
      if (this.flags[id]! & SELECTED) chosen.push(this.entries[id]!)
    chosen.sort((a, b) => a - b)
    let end = 0
    return chosen.filter(entry => {
      if (entry < end || !fits(entry)) return false
      end = this.tape.after(entry)
      return true
    })
  }

  /** The values that an edit of one is for: all of its kind that are selected along with it. */
  private alongWith(entry: number, isLike: (entry: number) => boolean): number[] {
    if (!this.isMarked(entry)) return [entry]
    // A group around it would take it along.
    return this.chosen(at => at === entry || (isLike(at) && !isWithin(this.tape, entry, at)))
  }

  /** Opens everything around a value and makes it active. Returns its row. */
  reveal(entry: number, isActive = true): number {
    if (entry === NONE) return NONE
    const { tape } = this
    const isOutside = this.rows.of(entry) === NONE
    if (isOutside) {
      if (this.isPaged) this.enter(entry > 0 ? tape.parent(entry) : 0)
      else {
        this.query = ''
        this.search()
        this.openAround(tape.parent(entry))
        this.relist()
      }
    }
    let row = this.rows.of(entry)
    // The outermost group has no row, but its problems are at the top, below the first comments.
    if (row === NONE && entry === this.root) {
      const { kind, count } = this.rows
      let first = 0
      while (first < count && kind[first] === COMMENT) first++
      if (first < count && kind[first] === PROBLEM) row = first
    }
    // Numbers that share a row have none of their own.
    if (row === NONE && entry > 0) row = this.rows.of(tape.parent(entry))
    if (isActive) this.activate(row)
    return row
  }

  // What rows say

  /** Whether anything in a row is listed below it. */
  private listsMembers(row: number): boolean {
    const { parent, count } = this.rows
    return row + 1 < count && parent[row + 1] === row
  }

  /** Whether the members of a row are listed below it. */
  showsMembers(row: number): boolean {
    return (
      this.listsMembers(row) ||
      (!this.isPaged && this.hasMembers(row) && this.isOpen(this.rows.entry[row]!))
    )
  }

  hasMembers(row: number): boolean {
    const { rows, tape } = this
    const entry = rows.entry[row]!
    return (
      rows.kind[row] === FIELD &&
      tape.kind(entry) <= ARRAY &&
      !this.isVector(entry, rows.shape[row]!)
    )
  }

  /** The group that a row is in. */
  ownerOf(row: number): number {
    const entry = this.rows.entry[row]!
    if (this.rows.kind[row] === ABSENT || this.rows.kind[row] === COMMENT) return entry
    return entry === this.root ? entry : this.tape.parent(entry)
  }

  absentProperty(row: number): FormProperty {
    return this.rows.shape[row]!.schema.properties[this.rows.detail[row]!]!
  }

  /** What the value of a row has to look like. */
  schemaOf(row: number): FormSchema | null {
    return this.rows.kind[row] === ABSENT
      ? this.absentProperty(row).schema
      : (this.rows.shape[row]?.schema ?? null)
  }

  /** The name as it is in the file, or the place of an item. */
  nameOf(row: number): string {
    const { rows, tape } = this
    if (rows.kind[row] === COMMENT) return 'Comment'
    if (rows.kind[row] === ABSENT) return this.absentProperty(row).name
    const entry = rows.entry[row]!
    return tape.key(entry) < 0 ? String(rows.detail[row]!) : tape.keyText(entry)
  }

  isItem(row: number): boolean {
    const entry = this.rows.entry[row]!
    return this.rows.kind[row] === FIELD && entry > 0 && this.tape.key(entry) < 0
  }

  private labelOf(key: number): string {
    return (this.labels[key] ??= humanizeKey(this.strings.text(key)))
  }

  /** The name as people say it. */
  label(row: number): string {
    const { rows, tape } = this
    const title = this.schemaOf(row)?.title
    if (rows.kind[row] === COMMENT) return 'Comment'
    if (this.rootLabel && rows.entry[row] === this.root && rows.kind[row] === FIELD)
      return this.rootLabel
    if (rows.kind[row] === ABSENT) return title || humanizeKey(this.absentProperty(row).name)
    const entry = rows.entry[row]!
    const key = tape.key(entry)
    if (key >= 0) return title || this.labelOf(key)
    const isNameless = entry === 0 || (entry === this.root && !this.hasRootRow)
    return isNameless ? title || 'Value' : `${rows.detail[row]! + 1}`
  }

  /** The name of a value that may have no row. */
  labelAt(entry: number): string {
    const { tape } = this
    const title = this.schemaAt(entry)?.title
    if (title) return title
    if (entry <= 0) return 'File'
    const key = tape.key(entry)
    return key >= 0 ? this.labelOf(key) : `Item ${tape.indexOf(entry) + 1}`
  }

  /** Where a value is, in words. */
  pathOf(entry: number): string {
    const names: string[] = []
    for (let at = entry; at > 0; at = this.tape.parent(at)) names.unshift(this.labelAt(at))
    return names.join(' › ') || 'File'
  }

  typeOf(row: number): ValueType | null {
    if (this.rows.kind[row] === FIELD) return typeOf(this.tape, this.rows.entry[row]!)
    const type = jsonValueType(starterValue(this.schemaOf(row)))
    return type === 'integer' ? 'number' : type
  }

  control(row: number): number {
    const { rows, tape } = this
    const schema = this.schemaOf(row)
    if (rows.kind[row] === COMMENT) return TEXT
    const type = this.typeOf(row) ?? 'null'
    if (rows.kind[row] === ABSENT) return controlFor(type, schema, '')
    const entry = rows.entry[row]!
    const text = type === 'string' ? lineOf(tape, entry, 12) : ''
    return controlFor(type, schema, text, this.isVector(entry, rows.shape[row]!))
  }

  value(row: number): unknown {
    return this.rows.kind[row] === FIELD ? this.tape.value(this.rows.entry[row]!) : undefined
  }

  /** Whether the value of a row can be changed. */
  isEditable(row: number): boolean {
    return this.canEdit && !this.schemaOf(row)?.readOnly
  }

  /** Whether a value can go away, be renamed or change places. */
  isRemovable(entry: number): boolean {
    const isFixed = this.isRootFixed && this.tape.parent(entry) === this.findBase()
    return this.canEdit && entry > 0 && entry !== this.root && !isFixed
  }

  // What can be added

  /** Settings that a group could have as well, those that it needs first. */
  candidates(owner: number): Candidate[] {
    const { tape } = this
    const shape = this.shapeAt(owner)
    if (!shape || tape.kind(owner) !== OBJECT) return []
    const found: Candidate[] = []
    const { schema } = shape
    const { suggested, keys } = shape.members
    tape.visit(owner)
    for (const place of suggested)
      if (!tape.has(keys[place]!)) found.push(schema.properties[place]!)
    const { dynamic } = schema
    if (dynamic)
      for (const name of dynamic.keySuggestions)
        if (tape.named(owner, name) === NONE && !propertyOf(schema, name))
          found.push({ name, schema: dynamic.schema })
    return found
  }

  checkSettingName(owner: number, shape: FormSchema | null) {
    const handle = this.handleOf(owner)
    const exists = (name: string) => this.tape.named(this.entryOf(handle), name) !== NONE
    return (text: string) => validateDynamicKey(text, shape?.dynamic ?? null, exists)
  }

  canAdd(owner: number, row?: number): boolean {
    if (!this.canEdit || owner === NONE || this.tape.kind(owner) > ARRAY) return false
    if (this.isRootFixed && owner === this.findBase()) return false
    const schema = row === undefined ? this.schemaAt(owner) : this.schemaOf(row)
    if (this.tape.kind(owner) === ARRAY)
      return this.tape.childCount(owner) < (schema?.constraints.max_items ?? Infinity)
    return !schema?.readOnly
  }

  // Edits

  commitStarter(row: number, type?: FormJsonType): boolean {
    return this.commit(row, starterValue(this.schemaOf(row), type))
  }

  addSetting(owner: number, name: string, schema: FormSchema | null, free: boolean): boolean {
    return (
      owner !== NONE &&
      this.addMember(owner, name, schema || !free ? starterValue(schema) : this.itemStarter(owner))
    )
  }

  /** Whether a row is a property with a name that is its own. */
  hasName(row: number): boolean {
    return row !== NONE && this.rows.kind[row] === FIELD && !this.isItem(row)
  }

  get canToggleComment(): boolean {
    const { rows, active } = this
    return (
      !!this.comments &&
      active !== NONE &&
      this.selectedCount <= 1 &&
      this.isEditable(active) &&
      (rows.kind[active] === COMMENT ||
        (this.hasName(active) && this.isRemovable(rows.entry[active]!)))
    )
  }

  /** The row to focus after toggling, or an explanation for an ambiguous comment. */
  toggleComment(): number | string {
    const { tape, rows, active } = this
    if (!this.canToggleComment) return NONE
    const { text } = tape
    const entry = rows.entry[active]!
    const restore = rows.kind[active] === COMMENT
    const owner = restore ? entry : tape.parent(entry)
    const ambiguous = 'Use one complete quoted property per comment. Edit other forms in Source.'
    if (tape.kind(owner) !== OBJECT || !this.canAdd(owner))
      return 'Choose an editable object property.'
    if (this.query) return 'Clear the filter before toggling a comment.'
    // Split the wrapper between * and / so nested block terminators round trip.
    const SPLIT = '**//*/'
    const ranges = this.comments!
    if (!restore) {
      const key = tape.key(entry)
      for (let i = owner + 1; i < tape.after(owner); i = tape.after(i))
        if (i !== entry && tape.key(i) === key) return 'Resolve duplicate keys in Source first.'
      const from = tape.memberStart(entry)
      const comma = commaAfter(tape, owner, entry)
      const to = comma === NONE ? tape.end(entry) : comma + 1
      const body = text.slice(from, to)
      const changes = body.includes('*/')
        ? [{ from, to, insert: text.create('/*' + body.replaceAll('*/', SPLIT) + '*/') }]
        : [
            { from, to: from, insert: text.create('/*') },
            { from: to, to, insert: text.create('*/') }
          ]
      // A comment within the property has had a row before it.
      return this.apply(changes) ? this.rowWithComment(ranges.lowerBound(from)) : NONE
    }

    const index = this.commentIndex(active)
    const from = ranges.start(index)
    if (tape.entryAt(from + 1) !== owner) return ambiguous
    let to = ranges.end(index)
    const block = text.slice(from, from + 2) === '/*'
    if (block) {
      for (
        let i = index + 1;
        i < ranges.count && ranges.start(i) === to && text.slice(to - 3, to + 3) === SPLIT;
        i++
      )
        to = ranges.end(i)
    } else if (text.slice(to - 1, to) === '\r') to--
    let body = block
      ? text.slice(from + 2, to - 2).replaceAll(SPLIT, '*/')
      : text.slice(from + 2, to).replace(/^ /, '')
    // Parse only on explicit restore. The closing brace also catches an unterminated line comment.
    const part = new Tape('{' + body + '}', new Strings())
    if (part.isBroken || part.count < 2 || part.after(1) !== part.count) return ambiguous
    const name = part.strings.text(part.key(1))
    const schema = this.shapeAt(owner)?.schema ?? null
    if ((propertyOf(schema, name)?.schema ?? schema?.dynamic?.schema)?.readOnly)
      return 'This setting is read-only.'
    let previous = NONE
    let next = NONE
    const key = tape.strings.find(name)
    for (let i = owner + 1; i < tape.after(owner); i = tape.after(i)) {
      if (tape.key(i) === key) return 'Rename or remove the active property with this key first.'
      if (tape.memberStart(i) < from) previous = i
      else if (next === NONE) next = i
    }
    const separator = previous === NONE ? NONE : commaAfter(tape, owner, previous)
    const comma = commaAfter(part, 0, 1)
    if (separator >= to && comma !== NONE) body = body.slice(0, comma - 1) + body.slice(comma)
    if (next !== NONE && separator < from && comma === NONE) body += ','
    const changes = [{ from, to, insert: text.create(body) }]
    if (previous !== NONE && (separator === NONE || separator >= to)) {
      const at = tape.end(previous)
      changes.unshift({ from: at, to: at, insert: text.create(',') })
    }
    // Earlier siblings retain their tape positions. The restored member follows immediately.
    return this.apply(changes)
      ? this.reveal(previous === NONE ? owner + 1 : tape.after(previous))
      : NONE
  }

  /** Edits with the same group are one step for undo. */
  apply(changes: Changes | null, group?: symbol): boolean {
    if (!changes?.length || !this.canEdit) return false
    return this.document.edit({ changes, group })
  }

  undo(): void {
    this.document.history.undo(this.document, singleSelection(0))
  }

  redo(): void {
    this.document.history.redo(this.document, singleSelection(0))
  }

  edit(edit: JsonEdit, group?: symbol): boolean {
    return this.canEdit && this.apply(changesFor(this.tape, edit), group)
  }

  /** Writes a value into the active row, and into everything that is selected along with it. */
  commit(row: number, value: unknown, group?: symbol): boolean {
    const { rows, tape } = this
    if (!this.isEditable(row) || rows.kind[row] === COMMENT) return false
    if (rows.kind[row] === ABSENT)
      return this.addMember(rows.entry[row]!, this.nameOf(row), value, group)
    const entry = rows.entry[row]!
    const edits = new Edits(tape)
    const written = JSON.stringify(value)
    for (const at of this.alongWith(entry, at => tape.kind(at) === tape.kind(entry)))
      if (tape.source(at) !== written) edits.replace(at, value)
    return edits.isEmpty || this.apply(edits.finish(), group)
  }

  /** Writes one number of a row with several, in everything that is selected along with it. */
  commitPart(row: number, part: number, value: number, group?: symbol): boolean {
    const { rows, tape } = this
    if (!this.isEditable(row) || rows.kind[row] !== FIELD) return false
    const entry = rows.entry[row]!
    const edits = new Edits(tape)
    const place = 1 + part
    const isLike = (at: number) =>
      tape.kind(at) === ARRAY &&
      tape.after(at) - at === tape.after(entry) - entry &&
      tape.kind(at + place) === tape.kind(entry + place)
    for (const at of this.alongWith(entry, isLike))
      if (tape.source(at + place) !== String(value)) edits.replace(at + place, value)
    return edits.isEmpty || this.apply(edits.finish(), group)
  }

  /** What a value could be instead of what it is. */
  otherTypes(row: number): FormJsonType[] {
    const schema = this.schemaOf(row)
    if (!schema || this.rows.kind[row] !== FIELD || !this.isEditable(row)) return []
    const type = this.typeOf(row)
    return schemaValueTypes(schema).filter(
      other => other !== type && !(type === 'number' && other === 'integer')
    )
  }

  /** Adds a member to a group, or an item to a list, and makes it the active row. */
  addMember(owner: number, name: string | null, value: unknown, group?: symbol): boolean {
    if (!this.canAdd(owner) || (name !== null && this.tape.named(owner, name) !== NONE))
      return false
    const { tape } = this
    const edits = new Edits(tape)
    edits.append(owner, name, value)
    if (!this.isPaged) this.setFlag(owner, OPEN)
    const handle = this.handleOf(owner)
    if (!this.apply(edits.finish(), group)) return false
    const container = this.entryOf(handle)
    const added = tape.lastOf(container)
    if (!this.isPaged) this.setOpen(added, true)
    this.reveal(added)
    return true
  }

  /** What a new item of a list starts with. */
  itemStarter(list: number): unknown {
    const { tape } = this
    const items = this.shapeAt(list)?.schema.items ?? null
    if (items) return starterValue(items)
    // Without a schema, it is of the same kind as the last one.
    const last = tape.lastOf(list)
    if (last === NONE) return ''
    const type = typeOf(tape, last)
    return { object: {}, array: [], string: '', number: 0, boolean: false, null: null }[type]
  }

  remove(entries = this.targets()): boolean {
    const { tape } = this
    const removable = entries.filter(entry => this.isRemovable(entry))
    if (!removable.length) return false
    const edits = new Edits(tape)
    const groups = new Map<number, number[]>()
    for (const entry of removable) {
      const parent = tape.parent(entry)
      const siblings = groups.get(parent)
      if (siblings) siblings.push(entry)
      else groups.set(parent, [entry])
    }
    for (const [parent, siblings] of groups) edits.removeAll(parent, siblings)
    return this.apply(edits.finish())
  }

  duplicate(entries = this.targets()): boolean {
    const { tape } = this
    const edits = new Edits(tape)
    const taken = new Set<string>()
    for (const entry of entries) {
      if (!this.isRemovable(entry)) continue
      const isItem = tape.key(entry) < 0
      edits.insertAfter(entry, isItem ? null : this.freeName(entry, taken), edits.copy(entry))
    }
    return !edits.isEmpty && this.apply(edits.finish())
  }

  private freeName(entry: number, taken: Set<string>): string {
    const { tape } = this
    const parent = tape.parent(entry)
    const base = tape.keyText(entry).replace(/_\d+$/, '')
    let name = base
    for (let count = 2; tape.named(parent, name) !== NONE || taken.has(name); count++)
      name = `${base}_${count}`
    taken.add(name)
    return name
  }

  rename(entry: number, name: string): boolean {
    const { tape } = this
    if (!this.isRemovable(entry) || tape.key(entry) < 0 || !name) return false
    if (tape.keyText(entry) === name) return true
    if (tape.named(tape.parent(entry), name) !== NONE) return false
    const edits = new Edits(tape)
    edits.rename(entry, name)
    return this.apply(edits.finish())
  }

  /** Moves a value to another place among its siblings, with everything that is open in it. */
  moveTo(entry: number, to: number): boolean {
    const { tape } = this
    if (!this.isRemovable(entry)) return false
    const parent = tape.parent(entry)
    const from = tape.indexOf(entry)
    if (from === to || to < 0 || to >= tape.childCount(parent)) return false
    const edits = new Edits(tape)
    if (!edits.move(parent, from, to)) return false
    const members: number[] = []
    for (let at = parent + 1; at < tape.after(parent); at = tape.after(at)) members.push(at)
    const low = Math.min(from, to)
    const first = members[low]!
    const order = members.slice(low, Math.max(from, to) + 1)
    order.splice(to - low, 0, ...order.splice(from - low, 1))
    const ids: number[] = []
    for (const at of order)
      for (let inner = at; inner < tape.after(at); inner++) ids.push(this.tags.of(inner))
    this.moved = { first, ids: Int32Array.from(ids) }
    if (this.apply(edits.finish())) return true
    this.moved = null
    return false
  }

  move(delta: number): boolean {
    const [entry, ...others] = this.targets()
    if (entry === undefined || others.length || entry === this.root) return false
    return this.moveTo(entry, this.tape.indexOf(entry) + delta)
  }

  // Copies

  /**
   * The targets as JSON. Members come with their names, so that a group can take them back. A
   * simple value comes alone, unless this is the last of it and `isCut`.
   */
  copy(isCut = false): string | null {
    const { tape } = this
    const entries = this.targets()
    if (!entries.length) return null
    const edits = new Edits(tape)
    const [only] = entries
    const isSingle = entries.length === 1
    const isItem = (entry: number) => tape.key(entry) < 0
    if (isSingle && tape.kind(only!) >= STRING && (!isCut || isItem(only!)))
      return tape.string(only!) ?? tape.source(only!)
    // A list would come back as its items.
    if (isSingle && isItem(only!) && tape.kind(only!) !== ARRAY)
      return edits.print(edits.copy(only!), '')
    const print = (entry: number, indent: string) => {
      const value = edits.print(edits.copy(entry), indent)
      return isItem(entry) ? value : `${JSON.stringify(tape.keyText(entry))}: ${value}`
    }
    // Members of different groups can have the same name, and each of them counts.
    const isObject =
      !entries.some(isItem) &&
      new Set(entries.map(entry => tape.key(entry))).size === entries.length
    const lines = entries.map(entry => {
      const isWrapped = !isObject && !isItem(entry)
      return isWrapped ? `{\n    ${print(entry, '    ')}\n  }` : print(entry, '  ')
    })
    return `${isObject ? '{' : '['}\n  ${lines.join(',\n  ')}\n${isObject ? '}' : ']'}`
  }

  /**
   * Puts JSON where the user is: members into the group, items into the list, and a simple value
   * into the row. Members that exist already get the new value.
   */
  paste(source: string): boolean {
    if (this.rows.kind[this.active] === COMMENT) return false
    const { active, rows, tape } = this
    const pasted = new Tape(this.document.text.create(source), new Strings())
    const isJson = !pasted.isBroken && pasted.count > 0
    const copies = new Edits(pasted)
    // Comments come along, and everything else is written the way this file is.
    const valueOf = (at: number) =>
      pasted.kind(at) <= ARRAY && /\/[/*]/.test(pasted.source(at))
        ? copies.copy(at)
        : pasted.value(at)
    const isObject = isJson && pasted.kind(0) === OBJECT
    if (active === NONE && !isObject) return false
    const entry = active === NONE ? this.root : rows.entry[active]!
    const isSimple = !isJson || pasted.kind(0) >= STRING
    // An absent setting takes a simple value, and the group around it everything else.
    const isWanted = isSimple && rows.kind[active] === ABSENT && !this.isGroupLike(active)
    const isGroup =
      !isWanted &&
      tape.kind(entry) <= ARRAY &&
      (rows.kind[active] !== FIELD || this.hasMembers(active))
    if (!isGroup && isSimple) {
      // A text can look like a number.
      const isText = !isJson || (pasted.kind(0) !== STRING && this.typeOf(active) === 'string')
      return this.commit(active, isText ? source : pasted.value(0))
    }
    const owner = isGroup ? entry : tape.parent(entry)
    if (owner === NONE || !this.canEdit) return false
    const edits = new Edits(tape)
    if (tape.kind(owner) === ARRAY) {
      if (!this.canAdd(owner)) return false
      const items: [null, unknown][] = []
      if (!isJson) items.push([null, source])
      else if (pasted.kind(0) !== ARRAY) items.push([null, valueOf(0)])
      else
        for (let at = 1; at < pasted.count; at = pasted.after(at)) items.push([null, valueOf(at)])
      if (items.length) edits.appendAll(owner, items)
    } else {
      if (!isObject || !this.canAdd(owner)) return false
      const fresh: [string, unknown][] = []
      for (let at = 1; at < pasted.count; at = pasted.after(at)) {
        const name = pasted.keyText(at)
        // The last one of two members with the same name counts.
        if (pasted.named(0, name) !== at) continue
        const existing = tape.named(owner, name)
        if (existing === NONE) fresh.push([name, valueOf(at)])
        else edits.replace(existing, valueOf(at))
      }
      if (fresh.length) edits.appendAll(owner, fresh)
    }
    return !edits.isEmpty && this.apply(edits.finish())
  }

  /** How a value is shown that has no row of its own. */
  isGroupLike(row: number): boolean {
    const control = this.control(row)
    return control === GROUP || control === LIST
  }
}

const SEVERITIES = ['error', 'warning', 'info'] as const

interface Problem {
  entry: number
  readonly issue: FormIssue
  /** Where it was reported. */
  readonly pointer: string
}

const isWithin = (tape: Tape, entry: number, group: number) =>
  entry > group && entry < tape.after(group)

/** Whether two problems look the same in a row. */
const isSameIssue = (a: FormIssue, b: FormIssue) =>
  a.message === b.message &&
  a.severity === b.severity &&
  a.fixes?.[0]?.title === b.fixes?.[0]?.title
