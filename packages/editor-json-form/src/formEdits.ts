import {
  appendJsoncArrayItem,
  appendJsoncObjectProperty,
  appendJsoncRootProperty,
  jsoncArrayLength,
  jsoncValueKind,
  moveJsoncArrayItem,
  moveJsoncNodes,
  moveJsoncObjectProperty,
  removeJsoncNode,
  renameJsoncProperty,
  replaceJsoncValue
} from '@salpland/json-source'
import {
  escapePointerSegment,
  lastPointerSegmentOf,
  parentPointerOf,
  parseArraySegment,
  pointerSegments
} from '@salpland/json-source'

/**
 * One user gesture in a visual JSON editor. Editors emit these instead of
 * whole documents so hosts can apply them to JSONC source (preserving
 * comments and formatting) or to in-memory drafts.
 */
export type FormEdit =
  | { kind: 'set'; pointer: string; value: unknown }
  | { kind: 'remove'; pointer: string }
  | { kind: 'append'; pointer: string; value: unknown }
  | { kind: 'rename'; pointer: string; key: string }
  /** Move a property or array item one position among its siblings. */
  | { kind: 'move'; pointer: string; delta: -1 | 1 }
  /** Drop a property or array item next to a sibling. */
  | { kind: 'reorder'; pointer: string; target: string; placement: 'before' | 'after' }

/** Unknown parents are treated as arrays when the moved key is an index. */
function isArrayParent(parent: unknown): boolean {
  return parent === undefined || Array.isArray(parent)
}

/**
 * The pointer a gesture leaves selected, e.g. a renamed key or a moved item.
 * `value` is the edited container: the array for `append`, the parent of the
 * moved entry for `move`/`reorder`.
 */
export function formEditTarget(edit: FormEdit, value?: unknown): string {
  switch (edit.kind) {
    case 'rename':
      return `${parentPointerOf(edit.pointer)}/${escapePointerSegment(edit.key.trim())}`
    case 'move': {
      // Array items change index; object properties keep their pointer.
      const index = Number(lastPointerSegmentOf(edit.pointer))
      return Number.isInteger(index) && isArrayParent(value)
        ? `${parentPointerOf(edit.pointer)}/${index + edit.delta}`
        : edit.pointer
    }
    case 'reorder': {
      const from = Number(lastPointerSegmentOf(edit.pointer))
      const target = Number(lastPointerSegmentOf(edit.target))
      if (!Number.isInteger(from) || !Number.isInteger(target) || !isArrayParent(value))
        return edit.pointer
      const to = target + (edit.placement === 'after' ? 1 : 0) - (from < target ? 1 : 0)
      return `${parentPointerOf(edit.pointer)}/${to}`
    }
    case 'append': {
      const length = Array.isArray(value) ? value.length : 0
      return `${edit.pointer}/${length}`
    }
    default:
      return edit.pointer
  }
}

// ── JSONC source ──────────────────────────────────────────────────────────

/** Ensure an object exists at `pointer`, creating missing parents as objects. */
function ensureObject(source: string, pointer: string): string | null {
  const kind = jsoncValueKind(source, pointer)
  if (kind === 'object') return source
  if (kind !== null) return replaceJsoncValue(source, pointer, {})
  if (!pointer) return null
  const parent = parentPointerOf(pointer)
  const prepared = ensureContainerFor(source, parent, lastPointerSegmentOf(pointer))
  return prepared ? insertChild(prepared, parent, lastPointerSegmentOf(pointer), {}) : null
}

function ensureContainerFor(source: string, parent: string, key: string): string | null {
  const kind = jsoncValueKind(source, parent)
  if (kind === 'array') return parseArraySegment(key) >= 0 ? source : null
  return ensureObject(source, parent)
}

function insertChild(source: string, parent: string, key: string, value: unknown): string | null {
  if (jsoncValueKind(source, parent) === 'array') {
    // Only appending at the end of an array is meaningful for a missing index.
    return parseArraySegment(key) === jsoncArrayLength(source, parent)
      ? appendJsoncArrayItem(source, parent, value)
      : null
  }
  return parent === ''
    ? appendJsoncRootProperty(source, key, value)
    : appendJsoncObjectProperty(source, parent, key, value)
}

/** Apply a form edit to JSONC source text. Returns null when it cannot apply. */
export function applyFormEditToSource(source: string, edit: FormEdit): string | null {
  switch (edit.kind) {
    case 'set': {
      if (jsoncValueKind(source, edit.pointer) !== null)
        return replaceJsoncValue(source, edit.pointer, edit.value)
      if (!edit.pointer) return JSON.stringify(edit.value, null, 2)
      const parent = parentPointerOf(edit.pointer)
      const key = lastPointerSegmentOf(edit.pointer)
      const prepared = ensureContainerFor(source, parent, key)
      return prepared ? insertChild(prepared, parent, key, edit.value) : null
    }
    case 'remove':
      return removeJsoncNode(source, edit.pointer)
    case 'append': {
      if (jsoncValueKind(source, edit.pointer) === 'array')
        return appendJsoncArrayItem(source, edit.pointer, edit.value)
      return applyFormEditToSource(source, {
        kind: 'set',
        pointer: edit.pointer,
        value: [edit.value]
      })
    }
    case 'rename':
      return renameJsoncProperty(source, edit.pointer, edit.key)
    case 'move':
      return jsoncValueKind(source, parentPointerOf(edit.pointer)) === 'array'
        ? (moveJsoncArrayItem(source, edit.pointer, edit.delta)?.source ?? null)
        : (moveJsoncObjectProperty(source, edit.pointer, edit.delta)?.source ?? null)
    case 'reorder':
      return moveJsoncNodes(source, [edit.pointer], edit.target, edit.placement)?.source ?? null
  }
}

// ── In-memory values ─────────────────────────────────────────────────────

type Container = Record<string, unknown> | unknown[]

function clone<T>(value: T): T {
  return value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T)
}

function isContainer(value: unknown): value is Container {
  return !!value && typeof value === 'object'
}

/**
 * Apply a form edit to a JSON value without mutating it. Pointers are
 * relative to `value`. Returns null when the edit does not apply.
 */
export function applyFormEditToValue(value: unknown, edit: FormEdit): unknown | null {
  return editValue(value, edit, false)
}

/**
 * Edit an owned deeply frozen JSON projection. Only ancestors of the target
 * are copied; unchanged frozen branches are borrowed and inserted values are
 * cloned. Mutable callers keep applyFormEditToValue's independent-copy contract.
 */
export function applyFormEditToFrozenValue(value: unknown, edit: FormEdit): unknown | null {
  if (isContainer(value) && !Object.isFrozen(value))
    throw new TypeError('Expected a deeply frozen JSON projection')
  return editValue(value, edit, true)
}

function fork(value: Container): Container {
  return Array.isArray(value) ? [...value] : { ...value }
}

// JSON keys are own data properties, including names inherited by plain objects.
function readChild(parent: Container, key: string): unknown {
  return Array.isArray(parent)
    ? parent[Number(key)]
    : Object.hasOwn(parent, key)
      ? parent[key]
      : undefined
}

function writeChild(parent: Container, key: string, value: unknown): void {
  if (Array.isArray(parent)) parent[Number(key)] = value
  else
    Object.defineProperty(parent, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true
    })
}

function validChild(parent: Container, key: string): boolean {
  if (!Array.isArray(parent)) return true
  const index = parseArraySegment(key)
  return index >= 0 && index <= parent.length
}

function editValue(value: unknown, edit: FormEdit, shareFrozen: boolean): unknown | null {
  const path = pointerSegments(edit.pointer)
  if (!path.length) {
    if (edit.kind === 'set') return clone(edit.value)
    if (edit.kind === 'append')
      return Array.isArray(value)
        ? [...(shareFrozen ? value : clone(value)), clone(edit.value)]
        : null
    return null
  }
  const root = shareFrozen && isContainer(value) ? fork(value) : clone(value)
  if (!isContainer(root)) return null
  let parent: Container = root
  for (const segment of path.slice(0, -1)) {
    if (!validChild(parent, segment)) return null
    let child: unknown = readChild(parent, segment)
    if (!isContainer(child)) {
      if (edit.kind !== 'set' && edit.kind !== 'append') return null
      if (child !== undefined && child !== null && typeof child !== 'object') return null
      child = {}
      writeChild(parent, segment, child)
    } else if (shareFrozen) {
      child = fork(child)
      writeChild(parent, segment, child)
    }
    parent = child as Container
  }
  const last = path.at(-1)!
  if (!validChild(parent, last)) return null
  const current = readChild(parent, last)
  switch (edit.kind) {
    case 'set':
      writeChild(parent, last, clone(edit.value))
      return root
    case 'append': {
      const next = Array.isArray(current)
        ? [...current, clone(edit.value)]
        : current === undefined
          ? [clone(edit.value)]
          : null
      if (!next) return null
      writeChild(parent, last, next)
      return root
    }
    case 'remove':
      if (current === undefined) return null
      if (Array.isArray(parent)) parent.splice(Number(last), 1)
      else Reflect.deleteProperty(parent, last)
      return root
    case 'rename': {
      const key = edit.key.trim()
      if (Array.isArray(parent) || current === undefined || !key) return null
      if (key === last) return root
      if (Object.prototype.hasOwnProperty.call(parent, key)) return null
      // Rebuild to keep the renamed key in its original position.
      const renamed: Record<string, unknown> = {}
      for (const [name, entry] of Object.entries(parent))
        writeChild(renamed, name === last ? key : name, entry)
      for (const name of Object.keys(parent)) Reflect.deleteProperty(parent, name)
      for (const [name, entry] of Object.entries(renamed)) writeChild(parent, name, entry)
      return root
    }
    case 'move':
    case 'reorder': {
      const keys = Array.isArray(parent)
        ? parent.map((_, index) => String(index))
        : Object.keys(parent)
      const from = keys.indexOf(last)
      if (from < 0) return null
      let to: number
      if (edit.kind === 'move') to = from + edit.delta
      else {
        const target = keys.indexOf(lastPointerSegmentOf(edit.target))
        if (
          target < 0 ||
          parentPointerOf(edit.target) !== parentPointerOf(edit.pointer) ||
          target === from
        )
          return null
        to = target + (edit.placement === 'after' ? 1 : 0) - (from < target ? 1 : 0)
      }
      if (to < 0 || to >= keys.length) return null
      const order = [...keys]
      order.splice(from, 1)
      order.splice(to, 0, last)
      if (Array.isArray(parent)) {
        const items = order.map(key => parent[Number(key)])
        parent.splice(0, parent.length, ...items)
      } else {
        const entries = order.map(key => [key, parent[key]] as const)
        for (const key of keys) Reflect.deleteProperty(parent, key)
        for (const [key, entry] of entries) writeChild(parent, key, entry)
      }
      return root
    }
  }
}
