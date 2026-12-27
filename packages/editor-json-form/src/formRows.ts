import type { FormDynamicProperties, FormJsonType, FormProperty, FormSchema } from './formSchema'
import type { FormIssue } from './formValidation'
import {
  emptyValueForType,
  humanizeKey,
  inferFormSchema,
  isJsonObject,
  jsonEqual,
  jsonValueType,
  resolveFormType,
  schemaValueTypes,
  starterValue
} from './formValues'
import { escapePointerSegment } from '@salpland/json-source'

/** The built-in controls. Chosen from the schema first, then the value. */
export type FormBuiltinWidget =
  | 'toggle'
  | 'number'
  | 'slider'
  | 'text'
  | 'multiline'
  | 'choice'
  | 'code'
  | 'color'
  | 'vector'
  | 'object'
  | 'array'
  | 'null'
  | 'json'

/**
 * A row's control: a built-in one, or the name of a host-provided widget
 * (e.g. Particle Studio's gradient or curve editors).
 */
export type FormWidget = FormBuiltinWidget | (string & {})

export type FormAddCandidate = {
  name: string
  label: string
  description: string | null
  schema: FormSchema
}

/** `section` rows are headings that group the rows after them. */
export type FormRowKind = 'field' | 'add-property' | 'add-item' | 'note' | 'section'

/**
 * One visible line of a visual JSON editor. Rows form a flat list (parents
 * before children) so long documents can be virtualized; unchanged rows keep
 * their object identity between builds so components can skip rendering.
 */
export type FormRow = {
  id: string
  kind: FormRowKind
  pointer: string
  parentPointer: string
  depth: number
  /** Raw property name, or the index of an array item. */
  key: string
  label: string
  description: string | null
  schema: FormSchema
  value: unknown
  /**
   * The value is written in the document. An absent row with a `value` shows
   * that (default) value and writes it on the first edit.
   */
  present: boolean
  required: boolean
  /** The user may delete this entry (optional property, array item or map entry). */
  removable: boolean
  /** Removing the entry restores a known default; offered as an inline reset. */
  resettable: boolean
  /** The key is user-chosen (map entry) and may be renamed. */
  renamable: boolean
  /** What the parent object accepts as this entry's name, for a renamable entry. */
  nameRules: FormDynamicProperties | null
  /** Index within the parent array, or -1. */
  index: number
  /** Length of the parent array, or 0. */
  siblings: number
  /** Position among the present siblings the user can reorder (properties or items), or -1. */
  order: number
  /** Number of reorderable siblings. */
  orderCount: number
  type: FormJsonType | null
  /** Types the user can switch between when the schema accepts several. */
  types: FormJsonType[]
  widget: FormWidget
  expandable: boolean
  expanded: boolean
  /** Short description of a container's content, e.g. "3 properties". */
  summary: string
  /** Compact one-line JSON of a collapsed container, e.g. `{ value: 20, max: 40 }`. */
  preview: string
  /** The same content in words, e.g. `Value 20 · Max 40`. */
  readablePreview: string
  issues: FormIssue[]
  /** Problems reported below a collapsed container. */
  nestedIssues: number
  /** A short chip after the label, e.g. "Molang". */
  tag: string
  /** Children are waiting for a lazily loaded schema. */
  loading: boolean
  /** Optional properties offered by an `add-property` row. */
  candidates: FormAddCandidate[]
  /** `add-property` rows accept free-form keys (map/dynamic objects). */
  allowsCustomKey: boolean
  /** Keys already present in the object an `add-property` row adds to. */
  existingKeys: readonly string[]
  note: string
}

export type FormRowsInput = {
  schema: FormSchema
  value: unknown
  /** Pointer of `value` within the edited document. */
  rootPointer?: string
  /**
   * Render the root value itself as a (non-removable) row with this label.
   * Needed when the root may be a scalar, e.g. a `"trigger": "go"` response.
   */
  rootLabel?: string
  /** Whether the container at `pointer` shows its children. */
  isExpanded?: (pointer: string, depth: number, present: boolean) => boolean
  /**
   * The schema of the expanded container at `pointer`, e.g. completed with
   * members loaded on demand. Must return identical objects for identical
   * inputs so unchanged rows can be reused. Defaults to `schema`.
   */
  resolveSchema?: (pointer: string, schema: FormSchema) => FormSchema
  /** Whether the schema at `pointer` is still loading. */
  isLoading?: (pointer: string) => boolean
  /** Externally reported problems (e.g. language-server diagnostics) by pointer. */
  diagnostics?: ReadonlyMap<string, readonly FormIssue[]>
  /** Show only rows matching this text (and their ancestors). */
  filter?: string
  /**
   * How absent optional properties appear: `inline` rows, an `add` menu, or
   * `auto` (inline for a handful, otherwise a menu).
   */
  optionalProperties?: 'inline' | 'menu' | 'auto'
  readonly?: boolean
  /**
   * Identity of everything `isExpanded`, `resolveSchema` and `isLoading` read,
   * compared element by element between builds. While it is unchanged, rows
   * of values that were not edited are reused without being rebuilt. Without
   * it every row is rebuilt.
   */
  revision?: readonly unknown[]
}

const AUTO_INLINE_LIMIT = 6
/** Array items rendered before the rest are summarized; keeps huge lists responsive. */
const MAX_ARRAY_ROWS = 500
const SUMMARY_KEYS = [
  'name',
  'identifier',
  'id',
  'event',
  'test',
  'condition',
  'type',
  'value',
  'path',
  'file'
]

const propertyMaps = new WeakMap<readonly FormProperty[], Map<string, FormProperty>>()

function propertyMapFor(schema: FormSchema): Map<string, FormProperty> | null {
  const properties = schema.properties
  if (!properties.length) return null
  let map = propertyMaps.get(properties)
  if (!map) {
    map = new Map()
    for (let index = 0; index < properties.length; index++) {
      const property = properties[index]!
      map.set(property.name, property)
    }
    propertyMaps.set(properties, map)
  }
  return map
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`
}

function containerSummary(
  value: unknown,
  widget: FormWidget,
  objectKeys?: readonly string[]
): string {
  if (!value || typeof value !== 'object') return ''
  if (Array.isArray(value)) {
    if (widget === 'vector') return ''
    return value.length ? plural(value.length, 'item') : 'Empty list'
  }
  const count = objectKeys ? objectKeys.length : Object.keys(value).length
  return count ? (count === 1 ? '1 property' : `${count} properties`) : 'Empty'
}

function itemSummary(value: unknown): string {
  if (!isJsonObject(value)) return ''
  for (const key of SUMMARY_KEYS) {
    const entry = value[key]
    if (typeof entry === 'string' && entry) return entry
  }
  for (const key in value) {
    if (!Object.prototype.hasOwnProperty.call(value, key)) continue
    const entry = value[key]
    if (typeof entry === 'string' && entry) return entry
  }
  return ''
}

const PREVIEW_LENGTH = 96

function previewScalar(value: unknown): string {
  if (typeof value === 'string')
    return JSON.stringify(value.length > 24 ? `${value.slice(0, 23)}…` : value)
  if (value && typeof value === 'object') return Array.isArray(value) ? `[…${value.length}]` : '{…}'
  return String(value)
}

/**
 * One line of JSON-like text for a collapsed container. Walks only until the
 * line is full, so huge containers stay cheap. `keys` reuses an object's known keys.
 */
export function formValuePreview(value: unknown, keys?: readonly string[]): string {
  let text = ''
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index++) {
      text += (text ? ', ' : '') + previewScalar(value[index])
      if (text.length > PREVIEW_LENGTH) break
    }
    text = `[${text}]`
  } else if (isJsonObject(value)) {
    for (const key of keys ?? Object.keys(value)) {
      text += `${text ? ', ' : ''}${key}: ${previewScalar(value[key])}`
      if (text.length > PREVIEW_LENGTH) break
    }
    text = text ? `{ ${text} }` : '{}'
  } else return ''
  return text.length > PREVIEW_LENGTH + 4 ? `${text.slice(0, PREVIEW_LENGTH)}…` : text
}

function readableScalar(value: unknown): string {
  if (typeof value === 'string') return value.length > 32 ? `${value.slice(0, 31)}…` : value
  if (typeof value === 'boolean') return value ? 'on' : 'off'
  if (value === null) return 'empty'
  return String(value)
}

/**
 * One line describing a collapsed container in words: setting names (schema
 * titles where known) with their simple values, or a list's simple items.
 * Walks only until the line is full. `keys` reuses an object's known keys.
 */
export function formReadablePreview(
  value: unknown,
  schema?: FormSchema,
  keys?: readonly string[]
): string {
  const parts: string[] = []
  let length = 0
  const push = (part: string) => {
    parts.push(part)
    length += part.length + 3
    return length > PREVIEW_LENGTH
  }
  if (Array.isArray(value)) {
    if (!value.length) return ''
    for (let index = 0; index < value.length; index++) {
      const item = value[index]
      if (item !== null && typeof item === 'object') return ''
    }
    for (let index = 0; index < value.length; index++) {
      if (push(readableScalar(value[index]))) break
    }
  } else if (isJsonObject(value)) {
    const properties = schema ? propertyMapFor(schema) : null
    for (const key of keys ?? Object.keys(value)) {
      const item = value[key]
      const name = properties?.get(key)?.schema.title || humanizeKey(key)
      const part =
        item !== null && typeof item === 'object' ? name : `${name} ${readableScalar(item)}`
      if (push(part)) break
    }
  } else return ''
  const text = parts.join(Array.isArray(value) ? ', ' : ' · ')
  return text.length > PREVIEW_LENGTH + 4 ? `${text.slice(0, PREVIEW_LENGTH)}…` : text
}

function isColorString(value: unknown): boolean {
  return (
    typeof value === 'string' &&
    value.charCodeAt(0) === 35 &&
    /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(value)
  )
}

/** The control for a value; exported so hosts can reason about rows they render. */
export function formWidgetFor(
  schema: FormSchema,
  value: unknown,
  type: FormJsonType | null
): FormWidget {
  if (type === 'boolean') return 'toggle'
  if (type === 'null') return 'null'
  if (type === 'number' || type === 'integer') {
    const { minimum, maximum, exclusiveMinimum, exclusiveMaximum } = schema.constraints
    const low = minimum ?? exclusiveMinimum
    const high = maximum ?? exclusiveMaximum
    return low !== undefined && high !== undefined && high > low && high - low <= 10_000
      ? 'slider'
      : 'number'
  }
  if (type === 'string') {
    if (schema.embeddedLanguages.length) return 'code'
    const format = schema.constraints.format
    if (
      format === 'color' ||
      format === 'color-hex' ||
      (format === undefined && isColorString(value) && !schema.options.length)
    )
      return 'color'
    if (schema.options.length || schema.examples.length) return 'choice'
    if (
      format === 'textarea' ||
      (schema.constraints.maxLength ?? 0) > 200 ||
      (typeof value === 'string' && value.includes('\n'))
    )
      return 'multiline'
    return 'text'
  }
  if (type === 'array') {
    const items = Array.isArray(value) ? value : []
    const fixed =
      schema.constraints.minItems !== undefined &&
      schema.constraints.minItems === schema.constraints.maxItems
        ? schema.constraints.minItems
        : null
    const itemTypes = schema.items ? schemaValueTypes(schema.items) : []
    const numericItems =
      itemTypes.length > 0 && itemTypes.every(entry => entry === 'number' || entry === 'integer')
    const numericValue = items.length > 0 && items.every(item => typeof item === 'number')
    // Only fixed-length lists are vectors; variable-length ones keep their
    // add and remove controls.
    if (
      fixed !== null &&
      fixed >= 2 &&
      fixed <= 4 &&
      (numericItems || (!schema.items && numericValue)) &&
      (!items.length || numericValue)
    )
      return 'vector'
    return 'array'
  }
  if (type === 'object') return 'object'
  if (type === 'string' || schema.options.length) return 'choice'
  return value === undefined ? 'text' : 'json'
}

const NO_KEYS: readonly string[] = []
const NO_ISSUES: FormIssue[] = []
const NO_TYPES: FormJsonType[] = []
const NO_CANDIDATES: FormAddCandidate[] = []
const REQUIRED_ISSUES: FormIssue[] = [
  { message: 'Required — add it to make the file valid.', severity: 'error' }
]

/** A row with defaults for every field, for hosts that lay out their own rows. */
export function createFormRow(
  partial: Partial<FormRow> & Pick<FormRow, 'id' | 'kind' | 'pointer' | 'schema'>
): FormRow {
  return {
    id: partial.id,
    kind: partial.kind,
    pointer: partial.pointer,
    parentPointer: partial.parentPointer ?? '',
    depth: partial.depth ?? 0,
    key: partial.key ?? '',
    label: partial.label ?? '',
    description: partial.description ?? null,
    schema: partial.schema,
    value: partial.value,
    present: partial.present ?? false,
    required: partial.required ?? false,
    removable: partial.removable ?? false,
    resettable: partial.resettable ?? false,
    renamable: partial.renamable ?? false,
    nameRules: partial.nameRules ?? null,
    index: partial.index ?? -1,
    siblings: partial.siblings ?? 0,
    order: partial.order ?? -1,
    orderCount: partial.orderCount ?? 0,
    type: partial.type ?? null,
    types: partial.types ?? [],
    widget: partial.widget ?? 'text',
    expandable: partial.expandable ?? false,
    expanded: partial.expanded ?? false,
    summary: partial.summary ?? '',
    preview: partial.preview ?? '',
    readablePreview: partial.readablePreview ?? '',
    issues: partial.issues ?? [],
    nestedIssues: partial.nestedIssues ?? 0,
    tag: partial.tag ?? '',
    loading: partial.loading ?? false,
    candidates: partial.candidates ?? [],
    allowsCustomKey: partial.allowsCustomKey ?? false,
    existingKeys: partial.existingKeys ?? NO_KEYS,
    note: partial.note ?? ''
  }
}

// Shaped schemas are memoized by their inputs so rebuilt rows keep schema
// identity, which lets unchanged rows be reused.
const shapedSchemas = new WeakMap<FormSchema, Map<string, FormSchema>>()

/**
 * A declared schema that names no type (e.g. an untyped map value), given
 * the type of the value it holds so the right control renders.
 */
function shapedSchema(declared: FormSchema | null | undefined, value: unknown): FormSchema {
  const inferred = inferFormSchema(value)
  if (!declared) return inferred
  if (schemaValueTypes(declared).length) return declared
  let cached = shapedSchemas.get(declared)
  if (!cached) shapedSchemas.set(declared, (cached = new Map()))
  const key = inferred.types.length <= 1 ? (inferred.types[0] ?? '') : inferred.types.join('|')
  let shaped = cached.get(key)
  if (!shaped)
    cached.set(
      key,
      (shaped = {
        ...declared,
        types: inferred.types,
        dynamic: declared.dynamic ?? inferred.dynamic
      })
    )
  return shaped
}

function issuesEqual(left: readonly FormIssue[], right: readonly FormIssue[]): boolean {
  if (left === right) return true
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index++) {
    if (
      left[index]!.message !== right[index]!.message ||
      left[index]!.severity !== right[index]!.severity ||
      left[index]!.help !== right[index]!.help ||
      !jsonEqual(left[index]!.fixes, right[index]!.fixes)
    )
      return false
  }
  return true
}

function stringArraysEqual(left: readonly string[], right: readonly string[]): boolean {
  if (left === right) return true
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index++) {
    if (left[index] !== right[index]) return false
  }
  return true
}

function candidatesEqual(
  left: readonly FormAddCandidate[],
  right: readonly FormAddCandidate[]
): boolean {
  if (left === right) return true
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index++) {
    if (left[index]!.name !== right[index]!.name || left[index]!.schema !== right[index]!.schema)
      return false
  }
  return true
}

type ComparedRowField = 'value' | 'issues' | 'types' | 'existingKeys' | 'candidates'

/** Every row field compared by identity; a new field fails to compile until it is listed. */
const IDENTITY_ROW_FIELDS = Object.keys({
  id: true,
  kind: true,
  pointer: true,
  parentPointer: true,
  depth: true,
  key: true,
  label: true,
  description: true,
  schema: true,
  present: true,
  required: true,
  removable: true,
  resettable: true,
  renamable: true,
  nameRules: true,
  index: true,
  siblings: true,
  order: true,
  orderCount: true,
  type: true,
  widget: true,
  expandable: true,
  expanded: true,
  summary: true,
  preview: true,
  readablePreview: true,
  nestedIssues: true,
  tag: true,
  loading: true,
  allowsCustomKey: true,
  note: true
} satisfies Record<Exclude<keyof FormRow, ComparedRowField>, true>) as Array<
  Exclude<keyof FormRow, ComparedRowField>
>

function rowsEqual(previous: FormRow, next: FormRow): boolean {
  for (const field of IDENTITY_ROW_FIELDS) if (previous[field] !== next[field]) return false
  if (
    previous.value !== next.value &&
    // Containers render their summary, not their value.
    next.widget !== 'object' &&
    next.widget !== 'array' &&
    !jsonEqual(previous.value, next.value)
  )
    return false
  return (
    issuesEqual(previous.issues, next.issues) &&
    stringArraysEqual(previous.types, next.types) &&
    stringArraysEqual(previous.existingKeys, next.existingKeys) &&
    candidatesEqual(previous.candidates, next.candidates)
  )
}

function nestedIssueCounts(
  diagnostics: ReadonlyMap<string, readonly FormIssue[]> | undefined
): Map<string, number> {
  const counts = new Map<string, number>()
  if (!diagnostics) return counts
  for (const [pointer, issues] of diagnostics) {
    if (!issues.length) continue
    let index = pointer.lastIndexOf('/')
    while (index >= 0) {
      const ancestor = pointer.slice(0, index)
      counts.set(ancestor, (counts.get(ancestor) ?? 0) + issues.length)
      if (index === 0) break
      index = pointer.lastIndexOf('/', index - 1)
    }
  }
  return counts
}

function normalizedFilter(filter: string | undefined): string {
  return filter?.trim().toLowerCase() ?? ''
}

function rowMatches(row: FormRow, filter: string): boolean {
  if (row.key.toLowerCase().includes(filter) || row.label.toLowerCase().includes(filter))
    return true
  if (row.description?.toLowerCase().includes(filter)) return true
  const value = row.value
  return (
    (typeof value === 'string' || typeof value === 'number') &&
    String(value).toLowerCase().includes(filter)
  )
}

/** A field's rows from the last build, with the inputs they were derived from. */
type FormEntry = {
  row: FormRow
  /** The field's row and everything below it; null when it is the row alone. */
  rows: FormRow[] | null
  schema: FormSchema
  value: unknown
  present: boolean
  required: boolean
  key: string
  parentPointer: string
  depth: number
  renamable: boolean
  nameRules: FormDynamicProperties | null
  index: number | undefined
  siblings: number | undefined
  order: number | undefined
  orderCount: number | undefined
  diagnostics: ReadonlyMap<string, readonly FormIssue[]> | undefined
  /** No problem was reported at or below the field. */
  clean: boolean
}

function sameRevision(
  left: readonly unknown[] | undefined,
  right: readonly unknown[] | undefined
): boolean {
  if (!left || !right || left.length !== right.length) return false
  for (let index = 0; index < left.length; index++) if (left[index] !== right[index]) return false
  return true
}

/**
 * Builds rows for a visual JSON editor. Keep one builder per editor: it
 * remembers the previous rows so unchanged rows are returned by identity.
 */
export class FormRowBuilder {
  /** Previous rows by id, so rebuilt rows that did not change keep identity. */
  private rows = new Map<string, FormRow>()
  /** Previous field rows with their descendants, by pointer, for splicing. */
  private entries = new Map<string, FormEntry>()
  private recording = false
  private revision: readonly unknown[] | undefined
  private readonly = false
  private optionalProperties: FormRowsInput['optionalProperties']
  private rootLabel: string | undefined
  private issueCountSource: ReadonlyMap<string, readonly FormIssue[]> | undefined
  private issueCounts = new Map<string, number>()

  build(input: FormRowsInput): FormRow[] {
    if (input.diagnostics !== this.issueCountSource) {
      this.issueCountSource = input.diagnostics
      this.issueCounts = nestedIssueCounts(input.diagnostics)
    }
    const filter = normalizedFilter(input.filter)
    // Splice only when everything the rows were derived from is unchanged.
    const recording = filter === '' && input.revision !== undefined
    if (
      !recording ||
      !this.recording ||
      !sameRevision(this.revision, input.revision) ||
      this.readonly !== Boolean(input.readonly) ||
      this.optionalProperties !== input.optionalProperties ||
      this.rootLabel !== input.rootLabel
    )
      this.entries.clear()
    this.recording = recording
    this.revision = input.revision
    this.readonly = Boolean(input.readonly)
    this.optionalProperties = input.optionalProperties
    this.rootLabel = input.rootLabel
    const rows: FormRow[] = []
    const rootPointer = input.rootPointer ?? ''
    const rootSchema = shapedSchema(
      input.resolveSchema?.(rootPointer, input.schema) ?? input.schema,
      input.value
    )
    if (input.rootLabel !== undefined) {
      this.field(
        input,
        rows,
        rootSchema,
        input.value,
        input.value !== undefined,
        true,
        input.rootLabel,
        rootPointer,
        rootPointer,
        0,
        false,
        null,
        undefined,
        undefined,
        undefined,
        undefined,
        filter
      )
    } else this.children(input, rows, rootSchema, input.value, rootPointer, 0, filter)
    // Rows of removed values linger until the maps outgrow the document.
    if (this.rows.size > rows.length * 2 + 64) {
      const live = new Map<string, FormRow>()
      for (const row of rows) live.set(row.id, row)
      this.rows = live
      if (this.entries.size > rows.length * 2 + 64) {
        const kept = new Map<string, FormEntry>()
        for (const row of rows) {
          const entry = this.entries.get(row.pointer)
          if (entry && row.kind === 'field') kept.set(row.pointer, entry)
        }
        this.entries = kept
      }
    }
    return filter ? this.filtered(rows, filter) : rows
  }

  /** The previous row when `row` equals it, so unchanged rows keep identity. */
  private stable(row: FormRow): FormRow {
    const previous = this.rows.get(row.id)
    const kept = previous && rowsEqual(previous, row) ? previous : row
    this.rows.set(row.id, kept)
    return kept
  }

  /** Keep matching rows, their ancestors, and everything below a matching container. */
  private filtered(rows: FormRow[], filter: string): FormRow[] {
    const keep = new Set<number>()
    const stack: number[] = []
    let matchedDepth = Infinity
    rows.forEach((row, index) => {
      while (stack.length && rows[stack.at(-1)!]!.depth >= row.depth) stack.pop()
      if (row.depth <= matchedDepth) matchedDepth = Infinity
      if (row.kind === 'field' && (row.depth > matchedDepth || rowMatches(row, filter))) {
        keep.add(index)
        for (const ancestor of stack) keep.add(ancestor)
        if (row.expandable && matchedDepth === Infinity) matchedDepth = row.depth
      }
      if (row.kind === 'field') stack.push(index)
    })
    return rows.filter((_, index) => keep.has(index))
  }

  private isExpanded(
    input: FormRowsInput,
    pointer: string,
    depth: number,
    present: boolean,
    filter: string
  ): boolean {
    // While filtering, search the present document rather than the expansion state.
    if (filter) return present
    return input.isExpanded?.(pointer, depth, present) ?? (present && depth < 2)
  }

  private children(
    input: FormRowsInput,
    rows: FormRow[],
    schema: FormSchema,
    value: unknown,
    pointer: string,
    depth: number,
    filter: string,
    objectKeys?: readonly string[]
  ) {
    if (Array.isArray(value)) {
      this.arrayChildren(input, rows, schema, value, pointer, depth, filter)
      return
    }
    const record = isJsonObject(value) ? value : {}
    const dynamic = schema.dynamic
    const hasDeclaredProperties = schema.properties.length > 0
    let absent: FormAddCandidate[] = NO_CANDIDATES
    if (hasDeclaredProperties) {
      const list: FormAddCandidate[] = []
      for (const property of schema.properties) {
        if (property.required || Object.prototype.hasOwnProperty.call(record, property.name))
          continue
        if (property.schema.hidden || property.schema.deprecated) continue
        list.push({
          name: property.name,
          label: property.schema.title || humanizeKey(property.name),
          description: property.schema.description ?? null,
          schema: property.schema
        })
      }
      if (list.length) absent = list
    }
    const mode = input.optionalProperties ?? 'auto'
    const editable = !input.readonly && !schema.readOnly
    const inline =
      editable &&
      (mode === 'inline' || (mode === 'auto' && absent.length <= AUTO_INLINE_LIMIT && !dynamic))
    const offered =
      inline && absent.length ? new Set(absent.map(candidate => candidate.name)) : null
    // Present properties in source order (the order users arranged them in),
    // then missing required ones, then optional ones offered inline.
    const declared = hasDeclaredProperties ? propertyMapFor(schema) : null
    const keys = objectKeys ?? Object.keys(record)
    const dynamicSchema = dynamic?.schema
    const dynamicOrInferred = Boolean(dynamic) || schema.inferred
    for (let order = 0; order < keys.length; order++) {
      const key = keys[order]!
      const property = declared?.get(key)
      const child = record[key]
      this.field(
        input,
        rows,
        property ? property.schema : shapedSchema(dynamicSchema, child),
        child,
        true,
        property?.required ?? false,
        key,
        `${pointer}/${escapePointerSegment(key)}`,
        pointer,
        depth,
        !property && dynamicOrInferred,
        property ? null : dynamic,
        undefined,
        undefined,
        editable ? order : undefined,
        keys.length,
        filter
      )
    }
    if (hasDeclaredProperties) {
      for (const property of schema.properties) {
        if (Object.prototype.hasOwnProperty.call(record, property.name)) continue
        if (!property.required && !offered?.has(property.name)) continue
        this.field(
          input,
          rows,
          property.schema,
          undefined,
          false,
          property.required,
          property.name,
          `${pointer}/${escapePointerSegment(property.name)}`,
          pointer,
          depth,
          false,
          null,
          undefined,
          undefined,
          undefined,
          undefined,
          filter
        )
      }
    }
    if (!editable) return
    if ((!inline && absent.length) || dynamic) {
      rows.push(
        this.stable(
          createFormRow({
            id: `add:${pointer}`,
            kind: 'add-property',
            pointer,
            parentPointer: pointer,
            depth,
            schema,
            // Nested add rows name their owner so stacked rows read "Add to Description", "Add to Entity" instead of three identical buttons.
            label: dynamic?.title
              ? `Add ${dynamic.title}`
              : pointer && !inline && absent.length
                ? `Add to ${ownerLabel(schema, pointer)}`
                : !inline && absent.length
                  ? `Add property (${absent.length})`
                  : 'Add property',
            types: NO_TYPES,
            issues: NO_ISSUES,
            candidates: inline ? NO_CANDIDATES : absent,
            allowsCustomKey: Boolean(dynamic),
            existingKeys: keys
          })
        )
      )
    }
  }

  private arrayChildren(
    input: FormRowsInput,
    rows: FormRow[],
    schema: FormSchema,
    value: unknown[],
    pointer: string,
    depth: number,
    filter: string
  ) {
    const count = Math.min(value.length, MAX_ARRAY_ROWS)
    for (let index = 0; index < count; index++) {
      const item = value[index]
      this.field(
        input,
        rows,
        shapedSchema(schema.items, item),
        item,
        true,
        false,
        String(index),
        `${pointer}/${index}`,
        pointer,
        depth,
        false,
        null,
        index,
        value.length,
        input.readonly || schema.readOnly ? -1 : index,
        undefined,
        filter
      )
    }
    if (value.length > count) {
      rows.push(
        this.stable(
          createFormRow({
            id: `note:${pointer}`,
            kind: 'note',
            pointer,
            parentPointer: pointer,
            depth,
            schema,
            note: `${value.length - count} more items are not shown. Use the text editor to edit them.`
          })
        )
      )
    }
    const maxItems = schema.constraints.maxItems
    if (input.readonly || schema.readOnly || (maxItems !== undefined && value.length >= maxItems))
      return
    rows.push(
      this.stable(
        createFormRow({
          id: `add:${pointer}`,
          kind: 'add-item',
          pointer,
          parentPointer: pointer,
          depth,
          schema,
          label: 'Add item',
          siblings: value.length,
          value: nextItemStarter(schema, value)
        })
      )
    )
  }

  private field(
    input: FormRowsInput,
    rows: FormRow[],
    schema: FormSchema,
    value: unknown,
    present: boolean,
    required: boolean,
    key: string,
    pointer: string,
    parentPointer: string,
    depth: number,
    renamable: boolean,
    nameRules: FormDynamicProperties | null,
    index: number | undefined,
    siblings: number | undefined,
    order: number | undefined,
    orderCount: number | undefined,
    filter: string
  ) {
    // Edits copy only the path to the changed value, so a field whose value
    // and placement are unchanged still owns its previous rows.
    const previous = this.recording ? this.entries.get(pointer) : undefined
    if (
      previous !== undefined &&
      previous.value === value &&
      previous.schema === schema &&
      previous.present === present &&
      previous.required === required &&
      previous.renamable === renamable &&
      previous.nameRules === nameRules &&
      previous.depth === depth &&
      previous.index === index &&
      previous.siblings === siblings &&
      previous.order === order &&
      previous.orderCount === orderCount &&
      previous.key === key &&
      previous.parentPointer === parentPointer &&
      (previous.diagnostics === input.diagnostics ||
        (previous.clean && this.issueFreeAt(input, pointer)))
    ) {
      previous.diagnostics = input.diagnostics
      if (previous.rows) for (const row of previous.rows) rows.push(row)
      else rows.push(previous.row)
      return
    }
    const start = rows.length
    const effective = schema
    const type = resolveFormType(effective, value)
    const widget = formWidgetFor(effective, value, type)
    const container = widget === 'object' || widget === 'array'
    const expandable = container && present
    const expanded = expandable && this.isExpanded(input, pointer, depth, present, filter)
    // Problems come from the language server; a missing required property is
    // flagged on its own row so users see where to add it.
    const external = input.diagnostics?.get(pointer)
    const issues = external?.length
      ? [...external]
      : !present && required && pointer !== parentPointer
        ? REQUIRED_ISSUES
        : NO_ISSUES
    const isItem = index !== undefined
    const label = isItem ? `Item ${index + 1}` : effective.title || humanizeKey(key)
    const rawTypes = schemaValueTypes(schema)
    const types =
      rawTypes.length > 1 && schema.types.includes('number') && rawTypes.includes('integer')
        ? rawTypes.filter(entry => entry !== 'integer')
        : rawTypes.length
          ? rawTypes
          : NO_TYPES
    const objectKeys = isJsonObject(value) ? Object.keys(value) : undefined
    const collapsedContainer = container && present && !expanded
    const baseSummary = containerSummary(value, widget, objectKeys)
    const itemText = isItem && container ? itemSummary(value) : ''
    const summary = itemText
      ? baseSummary
        ? `${itemText} · ${baseSummary}`
        : itemText
      : baseSummary
    const preview = collapsedContainer ? formValuePreview(value, objectKeys) : ''
    const readablePreview = collapsedContainer
      ? formReadablePreview(value, effective, objectKeys)
      : ''
    const row = this.stable({
      id: `field:${pointer}`,
      kind: 'field',
      pointer,
      parentPointer,
      depth,
      key,
      label,
      description: effective.description ?? null,
      schema: effective,
      value,
      present,
      required,
      removable: isItem || (present && !required),
      // Only scalar values that differ from their default; resetting a group
      // would discard everything inside it.
      resettable:
        present &&
        !isItem &&
        !required &&
        !container &&
        effective.default !== undefined &&
        !jsonEqual(effective.default, value),
      renamable,
      nameRules,
      index: index ?? -1,
      siblings: siblings ?? 0,
      order: order ?? index ?? -1,
      orderCount: orderCount ?? siblings ?? 0,
      type,
      types,
      widget,
      expandable,
      expanded,
      summary,
      preview,
      readablePreview,
      issues,
      nestedIssues: expanded ? 0 : (this.issueCounts.get(pointer) ?? 0),
      tag: '',
      loading: expanded && (input.isLoading?.(pointer) ?? false),
      candidates: NO_CANDIDATES,
      allowsCustomKey: false,
      existingKeys: NO_KEYS,
      note: ''
    })
    rows.push(row)
    if (expanded) this.expand(input, rows, effective, value, pointer, depth, filter, objectKeys)
    // Scalars are cheaper to rebuild than to remember.
    if (!this.recording || !expandable) return
    this.entries.set(pointer, {
      row,
      rows: rows.length - start > 1 ? rows.slice(start) : null,
      schema,
      value,
      present,
      required,
      key,
      parentPointer,
      depth,
      renamable,
      nameRules,
      index,
      siblings,
      order,
      orderCount,
      diagnostics: input.diagnostics,
      clean: !external?.length && !this.issueCounts.get(pointer)
    })
  }

  private issueFreeAt(input: FormRowsInput, pointer: string): boolean {
    return !input.diagnostics?.get(pointer)?.length && !this.issueCounts.get(pointer)
  }

  private expand(
    input: FormRowsInput,
    rows: FormRow[],
    effective: FormSchema,
    value: unknown,
    pointer: string,
    depth: number,
    filter: string,
    objectKeys?: readonly string[]
  ) {
    const childSchema = input.resolveSchema?.(pointer, effective) ?? effective
    if (childSchema.partial && input.isLoading?.(pointer)) {
      // One stable placeholder instead of members that reorder once the schema lands.
      rows.push(
        this.stable(
          createFormRow({
            id: `loading:${pointer}`,
            kind: 'note',
            pointer,
            parentPointer: pointer,
            depth: depth + 1,
            schema: childSchema,
            loading: true,
            note: 'Loading settings…'
          })
        )
      )
      return
    }
    this.children(input, rows, childSchema, value, pointer, depth + 1, filter, objectKeys)
  }
}

function nextItemStarter(schema: FormSchema, items: readonly unknown[]): unknown {
  const declared = schema.items
  if (
    declared &&
    (schemaValueTypes(declared).length || declared.options.length || declared.default !== undefined)
  )
    return starterValue(declared)
  // Without an item schema, repeat the shape of the last item.
  if (items.length) return emptyValueForType(jsonValueType(items.at(-1)))
  return declared ? starterValue(declared) : ''
}

/** One-shot row build, for callers that do not need identity reuse. */
export function buildFormRows(input: FormRowsInput): FormRow[] {
  return new FormRowBuilder().build(input)
}

function ownerLabel(schema: FormSchema, pointer: string): string {
  const segment = pointer
    .slice(pointer.lastIndexOf('/') + 1)
    .replace(/~1/g, '/')
    .replace(/~0/g, '~')
  return schema.title || humanizeKey(segment)
}
