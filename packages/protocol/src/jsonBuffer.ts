/**
 * Lazy JavaScript views over a Rust `salp_json::JsonDocument` buffer.
 *
 * The buffer is the parser's own arena (see `crates/json/src/document/buffer.rs`
 * for the layout). Opening it decodes nothing: objects and arrays are proxies
 * that decode a member only when it is read, and a decoded value is cached so
 * repeated reads return the same object. Consumers see ordinary JSON values:
 * property access, `in`, `Object.keys`, spread, iteration and
 * `JSON.stringify` behave as for `JSON.parse` output.
 *
 * Views are copy-on-write. The first write to an object or array copies only
 * that level's members into a plain target; its children stay views into the
 * buffer. `cloneJson` gives an independent value in O(1) for unedited
 * documents, and `jsonTransfer` moves one between threads as the buffer itself.
 * Use those instead of `structuredClone`, which cannot clone a proxy.
 */

const MAGIC = 0x3244_4a53 // "SJD2" little-endian
const HEADER_WORDS = 7
const SOURCE_INCLUDED = 2

const KIND_NULL = 0
const KIND_TRUE = 1
const KIND_FALSE = 2
const KIND_NUMBER = 3
const KIND_STRING = 4
const KIND_OBJECT = 5
const KIND_ARRAY = 6
const KIND_MISSING = 8

const FLAG_ESCAPED = 1
const FLAG_FLOAT = 2
const FLAG_INCOMPLETE = 4
const FLAG_SHADOWED = 8

/** Objects with more members than this get a key index on first lookup. */
const INDEXED_MEMBERS = 16

// Keep a leading U+FEFF: the encoder's UTF-16 offsets count it.
const decoder = new TextDecoder('utf-8', { ignoreBOM: true })

/** A thread-portable reference to a document value, from `jsonTransfer`. */
export interface JsonTransfer {
  bytes: Uint8Array
  node: number
  /** Present when the buffer was encoded without its source. */
  source?: string
}

interface Document {
  bytes: Uint8Array
  nodes: Uint32Array
  escapes: Uint32Array
  /** First node of each distinct key name; a key node's id is `info >>> 8`. */
  keys: Uint32Array
  /** Decoded key names by id, shared by every object that uses them. */
  keyNames: (string | undefined)[]
  /** Decoded escape text, UTF-8 until first read. */
  strings: Uint8Array
  stringsText: string | undefined
  /** The source text; node offsets are UTF-16 indices into it. */
  text: string
  /** The caller supplied the source rather than the buffer. */
  external: boolean
}

/** One independent value tree: its decoded-value cache and its writes. */
interface Scope {
  doc: Document
  /** Decoded container views by node id; primitives are cheap to redecode. */
  views: (object | undefined)[] | undefined
  /** Containers copied into their targets by a write. */
  owned: Set<number>
}

interface ViewState {
  scope: Scope
  node: number
}

/** An object's members in `JSON.parse` order, decoded once on first touch. */
interface MemberTable {
  names: string[]
  /** Value node of each name: a duplicated key's last occurrence. */
  values: number[]
  /** Name → position, for large or duplicated objects. */
  index: Map<string, number> | undefined
}

/**
 * Each proxy target holds its view's state under this module-private key.
 * Traps hide it, and reading it through a view answers "is this a view".
 * A property on the target is much cheaper to create than a `WeakMap` entry.
 */
const STATE = Symbol('salp.jsonView')

/**
 * Views answer this registered symbol with their clone function, so packages
 * that do not depend on this reader (`@salpland/json-source`'s `cloneJson`)
 * still clone views without decoding them.
 */
export const CLONE_JSON = Symbol.for('salp.cloneJson')

/**
 * Set an own member as `JSON.parse` does: assigning `__proto__` would set the
 * prototype instead of creating the member.
 */
function setMember(out: Record<string, unknown>, key: string, value: unknown) {
  if (key === '__proto__') {
    Object.defineProperty(out, key, { value, enumerable: true, writable: true, configurable: true })
  } else {
    out[key] = value
  }
}

function stateOf(value: unknown): ViewState | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  return (value as Record<symbol, ViewState | undefined>)[STATE]
}

/**
 * Open a document buffer. `source` is the text that was parsed; it is
 * required when the buffer was encoded without its source.
 * Returns `undefined` for a document without a root value.
 */
export function openJsonBuffer(bytes: Uint8Array, source?: string): unknown {
  const doc = openDocument(bytes, source)
  if (doc.nodes.length === 0) return undefined
  return valueAt(newScope(doc), 0)
}

/** Whether `value` is a lazy document view. */
export function isJsonView(value: unknown): boolean {
  return stateOf(value) !== undefined
}

/**
 * An independent copy of a JSON value. Unedited views share their buffer, so
 * this costs O(1); only levels that were written are copied, one level deep.
 */
export function cloneJson<T>(value: T): T {
  if (typeof value !== 'object' || value === null) return value
  const state = stateOf(value)
  if (state) {
    if (!touched(state.scope, state.node))
      return valueAt(newScope(state.scope.doc), state.node) as T
    return cloneTouched(value) as T
  }
  if (Array.isArray(value)) return value.map(cloneJson) as T
  const out: Record<string, unknown> = {}
  for (const key of Object.keys(value))
    setMember(out, key, cloneJson((value as Record<string, unknown>)[key]))
  return out as T
}

/**
 * The buffer and node behind an unedited view, for `postMessage` (the bytes
 * are a structured-cloneable `Uint8Array`) and `openJsonTransfer` on the other
 * side. `undefined` for plain values and edited views.
 */
export function jsonTransfer(value: unknown): JsonTransfer | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const state = stateOf(value)
  if (!state || touched(state.scope, state.node)) return undefined
  const { doc } = state.scope
  return { bytes: doc.bytes, node: state.node, source: doc.external ? doc.text : undefined }
}

export function openJsonTransfer(transfer: JsonTransfer): unknown {
  return valueAt(newScope(openDocument(transfer.bytes, transfer.source)), transfer.node)
}

/** Decode a value fully into plain objects and arrays. */
export function materializeJson(value: unknown): unknown {
  if (typeof value !== 'object' || value === null) return value
  const state = stateOf(value)
  if (state && !touched(state.scope, state.node)) return decode(state.scope.doc, state.node)
  if (Array.isArray(value)) return value.map(materializeJson)
  const out: Record<string, unknown> = {}
  for (const key of Object.keys(value))
    setMember(out, key, materializeJson((value as Record<string, unknown>)[key]))
  return out
}

function openDocument(bytes: Uint8Array, source: string | undefined): Document {
  const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (bytes.byteLength < HEADER_WORDS * 4 || header.getUint32(0, true) !== MAGIC) {
    throw new Error('not a salp JSON document buffer')
  }
  const flags = header.getUint32(4, true)
  const nodeCount = header.getUint32(8, true)
  const escapeCount = header.getUint32(12, true)
  const sourceLength = header.getUint32(16, true)
  const stringsLength = header.getUint32(20, true)
  const keyCount = header.getUint32(24, true)
  const included = (flags & SOURCE_INCLUDED) !== 0
  if (!included && source === undefined) throw new Error('document buffer needs its source text')
  const nodesAt = HEADER_WORDS * 4
  const escapesAt = nodesAt + nodeCount * 16
  const keysAt = escapesAt + escapeCount * 8
  const sourceAt = keysAt + keyCount * 4
  const stringsAt = sourceAt + (included ? Math.ceil(sourceLength / 4) * 4 : 0)
  return {
    bytes,
    nodes: words(bytes, nodesAt, nodeCount * 4),
    escapes: words(bytes, escapesAt, escapeCount * 2),
    keys: words(bytes, keysAt, keyCount),
    keyNames: new Array(keyCount),
    strings: bytes.subarray(stringsAt, stringsAt + stringsLength),
    stringsText: undefined,
    // Offsets are UTF-16, so one decode of an included source serves every value.
    text: source ?? decoder.decode(bytes.subarray(sourceAt, sourceAt + sourceLength)),
    external: !included
  }
}

/** A `u32` view without copying when aligned (frame blobs may not be). */
function words(bytes: Uint8Array, at: number, count: number): Uint32Array {
  const offset = bytes.byteOffset + at
  if (offset % 4 === 0) return new Uint32Array(bytes.buffer, offset, count)
  return new Uint32Array(bytes.slice(at, at + count * 4).buffer)
}

function newScope(doc: Document): Scope {
  return { doc, views: undefined, owned: new Set() }
}

const kindOf = (doc: Document, node: number) => doc.nodes[node * 4 + 3]! & 0xf
const flagsOf = (doc: Document, node: number) => (doc.nodes[node * 4 + 3]! >>> 4) & 0xf
const countOf = (doc: Document, node: number) => doc.nodes[node * 4 + 3]! >>> 8
const subtreeEnd = (doc: Document, node: number) => {
  const kind = kindOf(doc, node)
  return kind === KIND_OBJECT || kind === KIND_ARRAY ? doc.nodes[node * 4 + 2]! : node + 1
}

/** Decoded text of a string or key node. */
function stringAt(doc: Document, node: number): string {
  const nodes = doc.nodes
  const at = node * 4
  const flags = nodes[at + 3]! >>> 4
  if (flags & FLAG_ESCAPED) {
    const slot = nodes[at + 2]! * 2
    doc.stringsText ??= decoder.decode(doc.strings)
    return doc.stringsText.slice(doc.escapes[slot]!, doc.escapes[slot + 1]!)
  }
  const start = nodes[at]! + 1
  const end = flags & FLAG_INCOMPLETE ? nodes[at + 1]! : nodes[at + 1]! - 1
  return doc.text.slice(start, end > start ? end : start)
}

/** A key node's name, decoded once per distinct name. */
function keyAt(doc: Document, node: number): string {
  const id = doc.nodes[node * 4 + 3]! >>> 8
  return (doc.keyNames[id] ??= stringAt(doc, doc.keys[id]!))
}

/** A number literal's value, parsing short integers from character codes. */
function numberAt(doc: Document, node: number): number {
  const nodes = doc.nodes
  const at = node * 4
  const start = nodes[at]!
  const end = nodes[at + 1]!
  const text = doc.text
  // 15 digits always fit a double exactly; longer or fractional ones need
  // the engine's correctly rounded conversion.
  if ((nodes[at + 3]! >>> 4) & FLAG_FLOAT || end - start > 15) return Number(text.slice(start, end))
  let index = start
  const negative = text.charCodeAt(index) === 45
  if (negative) index++
  let value = 0
  for (; index < end; index++) value = value * 10 + text.charCodeAt(index) - 48
  return negative ? -value : value
}

function valueAt(scope: Scope, node: number): unknown {
  const { doc } = scope
  switch (kindOf(doc, node)) {
    case KIND_NULL:
    case KIND_MISSING:
      return null
    case KIND_TRUE:
      return true
    case KIND_FALSE:
      return false
    case KIND_NUMBER:
      return numberAt(doc, node)
    case KIND_STRING:
      return stringAt(doc, node)
    default: {
      // Sized once, on the first container read, so opening allocates nothing.
      const views = (scope.views ??= new Array(doc.nodes.length / 4))
      return (views[node] ??=
        kindOf(doc, node) === KIND_OBJECT ? objectView(scope, node) : arrayView(scope, node))
    }
  }
}

/**
 * Decode an object's members. A duplicated key keeps the position of its
 * first occurrence and the value of its last, as `JSON.parse` does.
 */
function memberTable(doc: Document, node: number): MemberTable {
  const names: string[] = []
  const values: number[] = []
  let index: Map<string, number> | undefined
  if (countOf(doc, node) > INDEXED_MEMBERS) index = new Map()
  const end = doc.nodes[node * 4 + 2]!
  for (let key = node + 1; key < end;) {
    const value = key + 1
    const next = subtreeEnd(doc, value)
    if (kindOf(doc, value) !== KIND_MISSING) {
      const name = keyAt(doc, key)
      if (flagsOf(doc, key) & FLAG_SHADOWED || index?.has(name)) {
        // A later duplicate follows; index everything seen so far once.
        if (!index) {
          index = new Map()
          for (let i = 0; i < names.length; i++) index.set(names[i]!, i)
        }
      }
      const seen = index?.get(name)
      if (seen === undefined) {
        index?.set(name, names.length)
        names.push(name)
        values.push(value)
      } else {
        values[seen] = value
      }
    }
    key = next
  }
  return { names, values, index }
}

function position(table: MemberTable, name: string): number {
  if (table.index) return table.index.get(name) ?? -1
  return table.names.indexOf(name)
}

/** Decode a subtree straight from the buffer into plain values. */
function decode(doc: Document, node: number): unknown {
  const nodes = doc.nodes
  const info = nodes[node * 4 + 3]!
  switch (info & 0xf) {
    case KIND_STRING:
      return stringAt(doc, node)
    case KIND_NUMBER:
      return numberAt(doc, node)
    case KIND_TRUE:
      return true
    case KIND_FALSE:
      return false
    case KIND_ARRAY: {
      const end = nodes[node * 4 + 2]!
      const out: unknown[] = new Array(info >>> 8 < 0xff_ffff ? info >>> 8 : 0)
      let index = 0
      for (let child = node + 1; child < end; index++) {
        out[index] = decode(doc, child)
        const kind = nodes[child * 4 + 3]! & 0xf
        child = kind === KIND_OBJECT || kind === KIND_ARRAY ? nodes[child * 4 + 2]! : child + 1
      }
      out.length = index
      return out
    }
    case KIND_OBJECT: {
      // Plain assignment keeps a duplicate's first position and last value.
      const out: Record<string, unknown> = {}
      const end = nodes[node * 4 + 2]!
      for (let key = node + 1; key < end;) {
        const value = key + 1
        const kind = nodes[value * 4 + 3]! & 0xf
        if (kind !== KIND_MISSING) setMember(out, keyAt(doc, key), decode(doc, value))
        key = kind === KIND_OBJECT || kind === KIND_ARRAY ? nodes[value * 4 + 2]! : value + 1
      }
      return out
    }
    default:
      return null
  }
}

/** `JSON.stringify` calls this instead of walking the proxy. */
function toJSONOf(view: object): () => unknown {
  return () => materializeJson(view)
}

/** Per-view state, found from the proxy target so all views share handlers. */
interface ObjectState extends ViewState {
  view: object
  members: MemberTable | undefined
  toJSON: (() => unknown) | undefined
}

interface ArrayState extends ViewState {
  view: object
  length: number
  children: number[] | undefined
  toJSON: (() => unknown) | undefined
}

/** The state stored on a target; `undefined` once a frozen target dropped it. */
const objectState = (target: object) =>
  (target as unknown as Record<symbol, ObjectState | undefined>)[STATE]
const arrayState = (target: object) =>
  (target as unknown as Record<symbol, ArrayState | undefined>)[STATE]

/** Hide the state key from an owned target's own keys. */
const visibleKeys = (target: object) => Reflect.ownKeys(target).filter(key => key !== STATE)

const table = (state: ObjectState) => (state.members ??= memberTable(state.scope.doc, state.node))
/** Owned views forward to their target; frozen ones dropped their state. */
const isOwned = (state: ViewState | undefined): state is undefined =>
  state === undefined || (state.scope.owned.size > 0 && state.scope.owned.has(state.node))

/** Copy one object level into its target before a write. */
function ownObject(target: Record<string, unknown>) {
  const state = objectState(target)
  if (isOwned(state)) return
  const { names, values } = table(state)
  for (let i = 0; i < names.length; i++)
    setMember(target, names[i]!, valueAt(state.scope, values[i]!))
  state.scope.owned.add(state.node)
}

const objectHandler: ProxyHandler<Record<string, unknown>> = {
  get(target, key, receiver) {
    const state = objectState(target)
    if (typeof key === 'string' && !isOwned(state)) {
      const members = table(state)
      const at = position(members, key)
      if (at >= 0) return valueAt(state.scope, members.values[at]!)
      if (key === 'toJSON') return (state.toJSON ??= toJSONOf(state.view))
    }
    if (key === CLONE_JSON && state) return () => cloneJson(state.view)
    return Reflect.get(target, key, receiver)
  },
  has(target, key) {
    const state = objectState(target)
    if (typeof key === 'string' && !isOwned(state) && position(table(state), key) >= 0) return true
    return key !== STATE && Reflect.has(target, key)
  },
  ownKeys(target) {
    const state = objectState(target)
    if (isOwned(state)) return visibleKeys(target)
    const names = table(state).names.slice()
    // Ordinary objects enumerate array indices first, then other names in insertion order.
    if (names.some(name => arrayIndex(name, 0xffff_ffff) >= 0))
      names.sort((a, b) => (arrayIndex(a, 0xffff_ffff) >>> 0) - (arrayIndex(b, 0xffff_ffff) >>> 0))
    return names
  },
  getOwnPropertyDescriptor(target, key) {
    const state = objectState(target)
    if (typeof key === 'string' && !isOwned(state)) {
      const members = table(state)
      const at = position(members, key)
      return at < 0
        ? undefined
        : {
            value: valueAt(state.scope, members.values[at]!),
            writable: true,
            enumerable: true,
            configurable: true
          }
    }
    return key === STATE ? undefined : Reflect.getOwnPropertyDescriptor(target, key)
  },
  set(target, key, value, receiver) {
    ownObject(target)
    return Reflect.set(target, key, value, receiver)
  },
  deleteProperty(target, key) {
    ownObject(target)
    return Reflect.deleteProperty(target, key)
  },
  defineProperty(target, key, descriptor) {
    ownObject(target)
    return Reflect.defineProperty(target, key, descriptor)
  },
  preventExtensions(target) {
    ownObject(target)
    delete (target as unknown as Record<symbol, unknown>)[STATE]
    return Reflect.preventExtensions(target)
  }
}

function objectView(scope: Scope, node: number): object {
  const target: Record<string, unknown> = {}
  const view = new Proxy(target, objectHandler)
  const state: ObjectState = { scope, node, view, members: undefined, toJSON: undefined }
  ;(target as unknown as Record<symbol, unknown>)[STATE] = state
  return view
}

/** Element value nodes of an array, in order. */
function elements(doc: Document, node: number): number[] {
  const out: number[] = []
  const end = doc.nodes[node * 4 + 2]!
  for (let child = node + 1; child < end; child = subtreeEnd(doc, child)) out.push(child)
  return out
}

function arrayIndex(key: string | symbol, length: number): number {
  if (typeof key !== 'string' || key.length === 0 || key.length > 10) return -1
  const first = key.charCodeAt(0)
  if (first < 48 || first > 57 || (first === 48 && key.length > 1)) return -1
  let index = 0
  for (let i = 0; i < key.length; i++) {
    const code = key.charCodeAt(i)
    if (code < 48 || code > 57) return -1
    index = index * 10 + code - 48
  }
  return index < length ? index : -1
}

const child = (state: ArrayState, index: number) =>
  (state.children ??= elements(state.scope.doc, state.node))[index]!

function ownArray(target: unknown[]) {
  const state = arrayState(target)
  if (isOwned(state)) return
  for (let index = 0; index < state.length; index++)
    target[index] = valueAt(state.scope, child(state, index))
  state.scope.owned.add(state.node)
}

const arrayHandler: ProxyHandler<unknown[]> = {
  get(target, key, receiver) {
    const state = arrayState(target)
    if (!isOwned(state)) {
      const index = arrayIndex(key, state.length)
      if (index >= 0) return valueAt(state.scope, child(state, index))
      if (key === 'toJSON') return (state.toJSON ??= toJSONOf(state.view))
    }
    if (key === CLONE_JSON && state) return () => cloneJson(state.view)
    return Reflect.get(target, key, receiver)
  },
  has(target, key) {
    const state = arrayState(target)
    return (
      (!isOwned(state) && arrayIndex(key, state.length) >= 0) ||
      (key !== STATE && Reflect.has(target, key))
    )
  },
  ownKeys(target) {
    const state = arrayState(target)
    if (isOwned(state)) return visibleKeys(target)
    const keys: string[] = []
    for (let index = 0; index < state.length; index++) keys.push(String(index))
    keys.push('length')
    return keys
  },
  getOwnPropertyDescriptor(target, key) {
    const state = arrayState(target)
    if (!isOwned(state)) {
      const index = arrayIndex(key, state.length)
      if (index >= 0) {
        return {
          value: valueAt(state.scope, child(state, index)),
          writable: true,
          enumerable: true,
          configurable: true
        }
      }
    }
    return key === STATE ? undefined : Reflect.getOwnPropertyDescriptor(target, key)
  },
  set(target, key, value, receiver) {
    ownArray(target)
    return Reflect.set(target, key, value, receiver)
  },
  deleteProperty(target, key) {
    ownArray(target)
    return Reflect.deleteProperty(target, key)
  },
  defineProperty(target, key, descriptor) {
    ownArray(target)
    return Reflect.defineProperty(target, key, descriptor)
  },
  preventExtensions(target) {
    ownArray(target)
    delete (target as unknown as Record<symbol, unknown>)[STATE]
    return Reflect.preventExtensions(target)
  }
}

function arrayView(scope: Scope, node: number): object {
  const { doc } = scope
  const length = countOf(doc, node) < 0xff_ffff ? countOf(doc, node) : elements(doc, node).length
  // Holes keep creation O(1); reads never reach them while unowned.
  const target = new Array(length)
  const view = new Proxy(target, arrayHandler)
  const state: ArrayState = { scope, node, view, length, children: undefined, toJSON: undefined }
  ;(target as unknown as Record<symbol, unknown>)[STATE] = state
  return view
}

/** Whether `node` or anything beneath it was written in `scope`. */
function touched(scope: Scope, node: number): boolean {
  if (scope.owned.size === 0) return false
  const end = subtreeEnd(scope.doc, node)
  for (const id of scope.owned) if (id >= node && id < end) return true
  return false
}

/** Clone a view with writes beneath it: written levels become plain values
 * whose untouched children are fresh views sharing the buffer. */
function cloneTouched(value: object): unknown {
  // Separate edits can share the same document and node.
  const scopes = new Map<Scope, Scope>()
  const fresh = (source: Scope) => {
    let scope = scopes.get(source)
    if (!scope) scopes.set(source, (scope = newScope(source.doc)))
    return scope
  }
  const copy = (current: unknown): unknown => {
    if (typeof current !== 'object' || current === null) return current
    const inner = stateOf(current)
    if (!inner) return cloneJson(current)
    if (!touched(inner.scope, inner.node)) return valueAt(fresh(inner.scope), inner.node)
    if (Array.isArray(current)) return current.map(copy)
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(current))
      setMember(out, key, copy((current as Record<string, unknown>)[key]))
    return out
  }
  return copy(value)
}
