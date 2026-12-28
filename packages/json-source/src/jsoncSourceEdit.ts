import {
  decodePointerSegment,
  escapePointerSegment,
  lastPointerSegmentOf,
  parentPointerOf,
  uniqueKey
} from './jsonPointer'

/**
 * Small, source-preserving JSONC edit helpers for dedicated JSON editors.
 *
 * Primitive replacements preserve the original token exactly around the edit.
 * Structural operations use a lightweight container/property index to insert
 * or remove values without reformatting the rest of the document. Callers
 * should provide valid JSONC; this is an edit index, not a full JSONC parser.
 */

const TK_LBRACE = 1
const TK_RBRACE = 2
const TK_LBRACKET = 3
const TK_RBRACKET = 4
const TK_COLON = 5
const TK_COMMA = 6
const TK_STRING = 7
const TK_ATOM = 8

type TokenBuffer = {
  kinds: Uint8Array
  starts: Int32Array
  ends: Int32Array
  length: number
}

type StructureLocation = {
  start: number
  end: number
}

export type JsoncNodeLocation = {
  start: number
  end: number
  keyStart?: number
  keyEnd?: number
  valueStart?: number
  valueEnd?: number
}

export type JsoncDropPlacement = 'before' | 'after' | 'auto'

type PropertyLocation = StructureLocation & {
  keyEnd?: number
  valueStart?: number
  valueEnd?: number
  commaBefore?: StructureLocation
  commaAfter?: StructureLocation
}

type ContainerLocation = StructureLocation & {
  kind: 'object' | 'array'
  empty: boolean
  lastValueEnd: number
  trailingCommaEnd: number | undefined
  childCount: number
  childKeys?: string[]
}

function isWhitespaceCode(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13
}

function isDelimiterCode(code: number): boolean {
  return (
    code === 32 ||
    code === 9 ||
    code === 10 ||
    code === 13 ||
    code === 123 ||
    code === 125 ||
    code === 91 ||
    code === 93 ||
    code === 58 ||
    code === 44
  )
}

function tokenize(source: string): TokenBuffer | null {
  const len = source.length
  let capacity = Math.max(64, len >> 2)
  let kinds = new Uint8Array(capacity)
  let starts = new Int32Array(capacity)
  let ends = new Int32Array(capacity)
  let count = 0

  const grow = () => {
    capacity *= 2
    const nextKinds = new Uint8Array(capacity)
    const nextStarts = new Int32Array(capacity)
    const nextEnds = new Int32Array(capacity)
    nextKinds.set(kinds)
    nextStarts.set(starts)
    nextEnds.set(ends)
    kinds = nextKinds
    starts = nextStarts
    ends = nextEnds
  }

  let index = 0
  while (index < len) {
    const code = source.charCodeAt(index)
    if (isWhitespaceCode(code)) {
      index++
      continue
    }
    if (code === 47) {
      const next = source.charCodeAt(index + 1)
      if (next === 47) {
        const nl = source.indexOf('\n', index + 2)
        index = nl < 0 ? len : nl + 1
        continue
      }
      if (next === 42) {
        const end = source.indexOf('*/', index + 2)
        if (end < 0) return null
        index = end + 2
        continue
      }
    }
    let kind = 0
    if (code === 123) kind = TK_LBRACE
    else if (code === 125) kind = TK_RBRACE
    else if (code === 91) kind = TK_LBRACKET
    else if (code === 93) kind = TK_RBRACKET
    else if (code === 58) kind = TK_COLON
    else if (code === 44) kind = TK_COMMA
    if (kind !== 0) {
      if (count === capacity) grow()
      kinds[count] = kind
      starts[count] = index
      ends[count] = index + 1
      count++
      index++
      continue
    }
    if (code === 34) {
      const start = index++
      let closed = false
      while (index < len) {
        const ch = source.charCodeAt(index)
        if (ch === 92) {
          index += 2
        } else if (ch === 34) {
          index++
          closed = true
          break
        } else {
          index++
        }
      }
      if (!closed) return null
      if (count === capacity) grow()
      kinds[count] = TK_STRING
      starts[count] = start
      ends[count] = index
      count++
      continue
    }
    const start = index
    while (index < len) {
      const ch = source.charCodeAt(index)
      if (isDelimiterCode(ch)) break
      if (ch === 47) {
        const next = source.charCodeAt(index + 1)
        if (next === 47 || next === 42) break
      }
      index++
    }
    if (index === start) return null
    if (count === capacity) grow()
    kinds[count] = TK_ATOM
    starts[count] = start
    ends[count] = index
    count++
  }
  return { kinds, starts, ends, length: count }
}

function decodeKey(source: string, start: number, end: number): string | null {
  for (let i = start + 1; i < end - 1; i++) {
    const code = source.charCodeAt(i)
    if (code === 92 || code < 32) {
      try {
        return JSON.parse(source.slice(start, end)) as string
      } catch {
        return null
      }
    }
  }
  return source.slice(start + 1, end - 1)
}

function keyMatches(source: string, start: number, end: number, target: string): boolean {
  const innerStart = start + 1
  const innerEnd = end - 1
  for (let i = innerStart; i < innerEnd; i++) {
    const code = source.charCodeAt(i)
    if (code === 92 || code < 32) {
      return decodeKey(source, start, end) === target
    }
  }
  if (innerEnd - innerStart !== target.length) return false
  for (let i = 0; i < target.length; i++) {
    if (source.charCodeAt(innerStart + i) !== target.charCodeAt(i)) return false
  }
  return true
}

/** Segments of an RFC 6901 pointer, or null when it is malformed. */
function parsePointerSegments(pointer: string): string[] | null {
  if (pointer === '') return []
  if (pointer.charCodeAt(0) !== 47) return null
  // `~` must start a `~0` or `~1` escape; anything else names no node.
  for (let i = pointer.indexOf('~'); i !== -1; i = pointer.indexOf('~', i + 2)) {
    const next = pointer.charCodeAt(i + 1)
    if (next !== 48 && next !== 49) return null
  }
  const parts = pointer.split('/')
  const segments = new Array<string>(parts.length - 1)
  for (let i = 1; i < parts.length; i++) segments[i - 1] = decodePointerSegment(parts[i]!)
  return segments
}

export function parseArraySegment(segment: string): number {
  if (segment.length === 0) return -1
  if (segment.length > 1 && segment.charCodeAt(0) === 48) return -1
  let value = 0
  for (let i = 0; i < segment.length; i++) {
    const code = segment.charCodeAt(i)
    if (code < 48 || code > 57) return -1
    value = value * 10 + (code - 48)
  }
  return value
}

/**
 * Validate and advance past one JSONC value in the flat SoA `TokenBuffer`
 * without allocating strings, objects, or hash maps. Returns the next token
 * index, or -1 on malformed token structure.
 */
function skipValue(kinds: Uint8Array, startIndex: number, length: number): number {
  if (startIndex >= length) return -1
  let index = startIndex
  const first = kinds[index]!
  if (first === TK_STRING || first === TK_ATOM) return index + 1
  if (first !== TK_LBRACE && first !== TK_LBRACKET) return -1

  // Container stack: 1 = object, 2 = array.
  let stack = new Uint8Array(64)
  let depth = 0
  const push = (state: number) => {
    if (depth === stack.length) {
      const next = new Uint8Array(stack.length * 2)
      next.set(stack)
      stack = next
    }
    stack[depth++] = state
  }

  if (first === TK_LBRACE) {
    index++
    if (index < length && kinds[index] === TK_RBRACE) return index + 1
    push(1)
  } else {
    index++
    if (index < length && kinds[index] === TK_RBRACKET) return index + 1
    push(2)
  }

  while (depth > 0) {
    const container = stack[depth - 1]!
    if (container === 1) {
      if (index >= length || kinds[index] !== TK_STRING) return -1
      index++
      if (index >= length || kinds[index] !== TK_COLON) return -1
      index++
    }
    if (index >= length) return -1
    const k = kinds[index]!
    if (k === TK_LBRACE) {
      index++
      if (index < length && kinds[index] === TK_RBRACE) {
        index++
      } else {
        push(1)
        continue
      }
    } else if (k === TK_LBRACKET) {
      index++
      if (index < length && kinds[index] === TK_RBRACKET) {
        index++
      } else {
        push(2)
        continue
      }
    } else if (k === TK_STRING || k === TK_ATOM) {
      index++
    } else {
      return -1
    }

    // After finishing a value, advance enclosing containers until we need another member.
    while (depth > 0) {
      const parent = stack[depth - 1]!
      const closeKind = parent === 1 ? TK_RBRACE : TK_RBRACKET
      if (index >= length) return -1
      const next = kinds[index]!
      if (next === closeKind) {
        index++
        depth--
        continue
      }
      if (next !== TK_COMMA) return -1
      index++
      if (index < length && kinds[index] === closeKind) {
        index++
        depth--
        continue
      }
      break
    }
  }
  return index
}

type LocatedTarget = {
  tokens: TokenBuffer
  /** Token index of the value (opening brace/bracket, string, or atom). */
  valueToken: number
  /** Source span of the value itself. */
  valueStart: number
  valueEnd: number
  /** Populated when pointer addresses a non-root property or array item. */
  member?: PropertyLocation
  /** Token index of the parent container when pointer is non-root. */
  parentToken: number
}

/**
 * Follow `pointer` in the flat `TokenBuffer` without building hash maps.
 * Check the root token structure before descending. Duplicate keys use the last value.
 */
function locateTarget(source: string, pointer: string): LocatedTarget | null {
  const segments = parsePointerSegments(pointer)
  if (!segments) return null
  const tokens = tokenize(source)
  if (!tokens) return null
  const { kinds, starts, ends, length } = tokens
  if (length === 0) return null

  if (segments.length === 0) {
    const endTok = skipValue(kinds, 0, length)
    if (endTok !== length) return null
    return {
      tokens,
      valueToken: 0,
      valueStart: starts[0]!,
      valueEnd: ends[endTok - 1]!,
      parentToken: -1
    }
  }

  let curToken = 0
  let curEndToken = length
  let parentToken = -1
  let member: PropertyLocation | undefined

  const rootEnd = skipValue(kinds, 0, length)
  if (rootEnd !== length) return null

  for (let depth = 0; depth < segments.length; depth++) {
    const segment = segments[depth]!
    const containerKind = kinds[curToken]!
    const isLast = depth === segments.length - 1
    parentToken = curToken

    if (containerKind === TK_LBRACE) {
      let idx = curToken + 1
      let matchedValueToken = -1
      let matchedValueEndToken = -1
      let matchedMember: PropertyLocation | undefined
      let commaBefore: StructureLocation | undefined

      while (idx < length && kinds[idx] !== TK_RBRACE) {
        const keyStart = starts[idx]!
        const keyEnd = ends[idx]!
        idx += 2 // skip string + colon
        const valStartTok = idx
        const valEndTok = skipValue(kinds, valStartTok, length)
        if (valEndTok < 0) return null
        idx = valEndTok

        let commaAfter: StructureLocation | undefined
        if (idx < length && kinds[idx] === TK_COMMA) {
          commaAfter = { start: starts[idx]!, end: ends[idx]! }
          idx++
        }

        if (keyMatches(source, keyStart, keyEnd, segment)) {
          matchedValueToken = valStartTok
          matchedValueEndToken = valEndTok
          if (isLast) {
            const valEnd = ends[valEndTok - 1]!
            const prop: PropertyLocation = {
              start: keyStart,
              end: valEnd,
              keyEnd
            }
            if (commaBefore) prop.commaBefore = commaBefore
            if (commaAfter) prop.commaAfter = commaAfter
            matchedMember = prop
          }
        }
        commaBefore = commaAfter
      }
      if (matchedValueToken < 0) return null
      curToken = matchedValueToken
      curEndToken = matchedValueEndToken
      member = matchedMember
    } else if (containerKind === TK_LBRACKET) {
      const targetItem = parseArraySegment(segment)
      if (targetItem < 0) return null
      let idx = curToken + 1
      let item = 0
      let matchedValueToken = -1
      let matchedValueEndToken = -1
      let matchedMember: PropertyLocation | undefined
      let commaBefore: StructureLocation | undefined

      while (idx < length && kinds[idx] !== TK_RBRACKET) {
        const valStartTok = idx
        const valEndTok = skipValue(kinds, valStartTok, length)
        if (valEndTok < 0) return null
        idx = valEndTok

        let commaAfter: StructureLocation | undefined
        if (idx < length && kinds[idx] === TK_COMMA) {
          commaAfter = { start: starts[idx]!, end: ends[idx]! }
          idx++
        }

        if (item === targetItem) {
          matchedValueToken = valStartTok
          matchedValueEndToken = valEndTok
          if (isLast) {
            const loc: PropertyLocation = {
              start: starts[valStartTok]!,
              end: ends[valEndTok - 1]!
            }
            if (commaBefore) loc.commaBefore = commaBefore
            if (commaAfter) loc.commaAfter = commaAfter
            matchedMember = loc
          }
          break
        }
        commaBefore = commaAfter
        item++
      }
      if (matchedValueToken < 0) return null
      curToken = matchedValueToken
      curEndToken = matchedValueEndToken
      member = matchedMember
    } else {
      return null
    }
  }

  return {
    tokens,
    valueToken: curToken,
    valueStart: starts[curToken]!,
    valueEnd: ends[curEndToken - 1]!,
    member,
    parentToken
  }
}

type DirectContainer = {
  container: ContainerLocation
  children: PropertyLocation[]
  /** Object property keys in first-seen order (duplicates omitted). */
  keys?: string[]
  /** For objects, map from key to last `PropertyLocation` (only populated when requested). */
  byKey?: Map<string, PropertyLocation>
}

/** Read metadata (and optionally direct children) for a container at `containerToken`. */
function inspectContainer(
  source: string,
  tokens: TokenBuffer,
  containerToken: number,
  collectChildren: boolean,
  collectByKey = false
): DirectContainer | null {
  const { kinds, starts, ends, length } = tokens
  const openKind = kinds[containerToken]!
  if (openKind !== TK_LBRACE && openKind !== TK_LBRACKET) return null
  const openStart = starts[containerToken]!
  const openEnd = ends[containerToken]!
  let idx = containerToken + 1
  const children: PropertyLocation[] = []

  if (openKind === TK_LBRACE) {
    const keys: string[] = []
    const seen = new Set<string>()
    const byKey = collectByKey ? new Map<string, PropertyLocation>() : undefined
    if (idx < length && kinds[idx] === TK_RBRACE) {
      return {
        container: {
          start: openStart,
          end: ends[idx]!,
          kind: 'object',
          empty: true,
          lastValueEnd: openEnd,
          trailingCommaEnd: undefined,
          childCount: 0,
          childKeys: keys
        },
        children,
        keys,
        byKey
      }
    }
    let childCount = 0
    let lastValueEnd = openEnd
    let commaBefore: StructureLocation | undefined
    while (idx < length && kinds[idx] !== TK_RBRACE) {
      const keyStart = starts[idx]!
      const keyEnd = ends[idx]!
      const name = decodeKey(source, keyStart, keyEnd)
      if (name == null) return null
      idx += 2
      const valStartTok = idx
      const valEndTok = skipValue(kinds, valStartTok, length)
      if (valEndTok < 0) return null
      idx = valEndTok
      const valStart = starts[valStartTok]!
      const valEnd = ends[valEndTok - 1]!
      let commaAfter: StructureLocation | undefined
      if (idx < length && kinds[idx] === TK_COMMA) {
        commaAfter = { start: starts[idx]!, end: ends[idx]! }
        idx++
      }
      if (!seen.has(name)) {
        seen.add(name)
        keys.push(name)
      }
      if (collectChildren || byKey) {
        const prop: PropertyLocation = {
          start: keyStart,
          end: valEnd,
          keyEnd,
          valueStart: valStart,
          valueEnd: valEnd
        }
        if (commaBefore) prop.commaBefore = commaBefore
        if (commaAfter) prop.commaAfter = commaAfter
        if (collectChildren) children.push(prop)
        if (byKey) byKey.set(name, prop)
      }
      childCount++
      lastValueEnd = valEnd
      commaBefore = commaAfter
    }
    if (idx >= length || kinds[idx] !== TK_RBRACE) return null
    return {
      container: {
        start: openStart,
        end: ends[idx]!,
        kind: 'object',
        empty: false,
        lastValueEnd,
        trailingCommaEnd: commaBefore?.end,
        childCount,
        childKeys: keys
      },
      children,
      keys,
      byKey
    }
  }

  if (idx < length && kinds[idx] === TK_RBRACKET) {
    return {
      container: {
        start: openStart,
        end: ends[idx]!,
        kind: 'array',
        empty: true,
        lastValueEnd: openEnd,
        trailingCommaEnd: undefined,
        childCount: 0
      },
      children
    }
  }
  let childCount = 0
  let lastValueEnd = openEnd
  let commaBefore: StructureLocation | undefined
  while (idx < length && kinds[idx] !== TK_RBRACKET) {
    const valStartTok = idx
    const valEndTok = skipValue(kinds, valStartTok, length)
    if (valEndTok < 0) return null
    idx = valEndTok
    const valStart = starts[valStartTok]!
    const valEnd = ends[valEndTok - 1]!
    let commaAfter: StructureLocation | undefined
    if (idx < length && kinds[idx] === TK_COMMA) {
      commaAfter = { start: starts[idx]!, end: ends[idx]! }
      idx++
    }
    if (collectChildren) {
      const loc: PropertyLocation = { start: valStart, end: valEnd }
      if (commaBefore) loc.commaBefore = commaBefore
      if (commaAfter) loc.commaAfter = commaAfter
      children.push(loc)
    }
    childCount++
    lastValueEnd = valEnd
    commaBefore = commaAfter
  }
  if (idx >= length || kinds[idx] !== TK_RBRACKET) return null
  return {
    container: {
      start: openStart,
      end: ends[idx]!,
      kind: 'array',
      empty: false,
      lastValueEnd,
      trailingCommaEnd: commaBefore?.end,
      childCount
    },
    children
  }
}

/** Replace comments with spaces, preserving newlines, offsets, and trailing commas. */
export function blankJsoncComments(
  source: string,
  mode: 'strict' | 'tolerant' = 'tolerant'
): string {
  const len = source.length
  let cursor = 0
  let copyStart = 0
  let parts: string[] | null = null
  while (cursor < len) {
    const code = source.charCodeAt(cursor)
    if (code === 34) {
      cursor++
      while (cursor < len) {
        const ch = source.charCodeAt(cursor)
        if (ch === 92) cursor += 2
        else if (ch === 34) {
          cursor++
          break
        } else cursor++
      }
      continue
    }
    if (code !== 47) {
      cursor++
      continue
    }
    const next = source.charCodeAt(cursor + 1)
    if (next !== 47 && next !== 42) {
      cursor++
      continue
    }
    const start = cursor
    let end: number
    if (next === 47) {
      const newline = source.indexOf('\n', cursor + 2)
      end = newline < 0 ? len : newline
    } else {
      const close = source.indexOf('*/', cursor + 2)
      if (close < 0 && mode === 'strict') throw new SyntaxError('Unterminated block comment.')
      end = close < 0 ? len : close + 2
    }
    if (!parts) parts = []
    if (start > copyStart) parts.push(source.slice(copyStart, start))
    if (next === 47) {
      parts.push(' '.repeat(end - start))
    } else {
      parts.push(source.slice(start, end).replace(/[^\n]/g, ' '))
    }
    copyStart = end
    cursor = Math.max(end, cursor + 2)
  }
  if (!parts) return source
  if (copyStart < len) parts.push(source.slice(copyStart))
  return parts.join('')
}

/** Replace any JSON value while leaving surrounding JSONC source untouched. */
export function replaceJsoncValue(source: string, pointer: string, value: unknown): string | null {
  const located = locateTarget(source, pointer)
  if (!located) return null
  // Vectors, lists, and other primitive arrays are common particle fields.
  // Replace their existing items from right to left so comments and spacing
  // attached to each item survive the edit when the array length is stable.
  // A length change is structural: replace the array as a whole so stale
  // members cannot survive behind a shorter visual list.
  if (Array.isArray(value) && located.tokens.kinds[located.valueToken] === TK_LBRACKET) {
    const info = inspectContainer(source, located.tokens, located.valueToken, true)
    if (info && value.length === info.children.length && value.length > 0) {
      let result = source
      for (let index = value.length - 1; index >= 0; index--) {
        const item = info.children[index]!
        result = `${result.slice(0, item.start)}${JSON.stringify(value[index])}${result.slice(item.end)}`
      }
      return result
    }
  }
  const lineStart = source.lastIndexOf('\n', located.valueStart - 1) + 1
  const indent = source.slice(lineStart, located.valueStart).match(/^[\t ]*/)![0]
  const lineEnding = source.includes('\r\n') ? '\r\n' : '\n'
  const text = formatInsertedValue(value, indent, indentUnit(source), lineEnding)
  return `${source.slice(0, located.valueStart)}${text}${source.slice(located.valueEnd)}`
}

export function hasJsoncValue(source: string, pointer: string): boolean {
  return locateTarget(source, pointer) !== null
}

/** Return source offsets for values and object keys addressed by JSON Pointer. */
export function jsoncNodeLocations(source: string): Map<string, JsoncNodeLocation> {
  const locations = new Map<string, JsoncNodeLocation>()
  const tokens = tokenize(source)
  if (!tokens) return locations
  const { kinds, starts, ends, length } = tokens
  let index = 0

  const readValue = (pointer: string): StructureLocation | null => {
    if (index >= length) return null
    const kind = kinds[index]!
    if (kind === TK_LBRACE) {
      const openStart = starts[index]!
      index++
      if (index < length && kinds[index] === TK_RBRACE) {
        const closeEnd = ends[index]!
        index++
        const span = { start: openStart, end: closeEnd }
        locations.set(pointer, span)
        return span
      }
      const entry: JsoncNodeLocation = { start: openStart, end: openStart }
      locations.set(pointer, entry)
      while (true) {
        if (index >= length || kinds[index] !== TK_STRING) return null
        const keyStart = starts[index]!
        const keyEnd = ends[index]!
        index++
        if (index >= length || kinds[index] !== TK_COLON) return null
        index++
        const name = decodeKey(source, keyStart, keyEnd)
        if (name == null) return null
        const childPointer = `${pointer}/${escapePointerSegment(name)}`
        const child = readValue(childPointer)
        if (!child) return null
        locations.set(childPointer, {
          start: keyStart,
          end: child.end,
          keyStart,
          keyEnd,
          valueStart: child.start,
          valueEnd: child.end
        })
        if (index < length && kinds[index] === TK_RBRACE) {
          entry.end = ends[index]!
          index++
          return { start: openStart, end: entry.end }
        }
        if (index >= length || kinds[index] !== TK_COMMA) return null
        index++
        if (index < length && kinds[index] === TK_RBRACE) {
          entry.end = ends[index]!
          index++
          return { start: openStart, end: entry.end }
        }
      }
    }
    if (kind === TK_LBRACKET) {
      const openStart = starts[index]!
      index++
      if (index < length && kinds[index] === TK_RBRACKET) {
        const closeEnd = ends[index]!
        index++
        const span = { start: openStart, end: closeEnd }
        locations.set(pointer, span)
        return span
      }
      const entry: JsoncNodeLocation = { start: openStart, end: openStart }
      locations.set(pointer, entry)
      let item = 0
      while (true) {
        const childPointer = `${pointer}/${item++}`
        const child = readValue(childPointer)
        if (!child) return null
        locations.set(childPointer, { start: child.start, end: child.end })
        if (index < length && kinds[index] === TK_RBRACKET) {
          entry.end = ends[index]!
          index++
          return { start: openStart, end: entry.end }
        }
        if (index >= length || kinds[index] !== TK_COMMA) return null
        index++
        if (index < length && kinds[index] === TK_RBRACKET) {
          entry.end = ends[index]!
          index++
          return { start: openStart, end: entry.end }
        }
      }
    }
    if (kind === TK_STRING || kind === TK_ATOM) {
      const start = starts[index]!
      const end = ends[index]!
      index++
      return { start, end }
    }
    return null
  }

  if (!readValue('') || index !== length) return new Map()
  return locations
}

/** Return the source representation of a JSONC value without parsing it. */
export function jsoncValueKind(
  source: string,
  pointer: string
): 'object' | 'array' | 'string' | 'atom' | null {
  const located = locateTarget(source, pointer)
  if (!located) return null
  const kind = located.tokens.kinds[located.valueToken]!
  if (kind === TK_LBRACE) return 'object'
  if (kind === TK_LBRACKET) return 'array'
  if (kind === TK_STRING) return 'string'
  return 'atom'
}

/** Read an array of primitive JSONC values without touching its source text. */
export function jsoncPrimitiveArray(source: string, pointer: string): unknown[] | null {
  const located = locateTarget(source, pointer)
  if (!located) return null
  const { kinds, starts, ends, length } = located.tokens
  if (kinds[located.valueToken] !== TK_LBRACKET) return null
  const values: unknown[] = []
  let idx = located.valueToken + 1
  while (idx < length && kinds[idx] !== TK_RBRACKET) {
    const k = kinds[idx]!
    if (k !== TK_STRING && k !== TK_ATOM) break
    try {
      values.push(JSON.parse(source.slice(starts[idx]!, ends[idx]!)))
    } catch {
      return null
    }
    idx++
    if (idx < length && kinds[idx] === TK_COMMA) idx++
  }
  return values
}

/** List direct object keys while leaving their original source untouched. */
export function jsoncObjectKeys(source: string, pointer: string): string[] {
  const located = locateTarget(source, pointer)
  if (!located || located.tokens.kinds[located.valueToken] !== TK_LBRACE) return []
  const info = inspectContainer(source, located.tokens, located.valueToken, false)
  return info?.keys ?? []
}

/** Count direct array items without parsing JSONC comments. */
export function jsoncArrayLength(source: string, pointer: string): number {
  const located = locateTarget(source, pointer)
  if (!located || located.tokens.kinds[located.valueToken] !== TK_LBRACKET) return 0
  const info = inspectContainer(source, located.tokens, located.valueToken, false)
  return info?.container.childCount ?? 0
}

/** The document's indentation unit, from its first indented line. */
function indentUnit(source: string): string {
  const observed = source.match(/\n([\t ]+)\S/)?.[1]
  if (observed) return observed.startsWith('\t') ? '\t' : observed
  return source.includes('\t') ? '\t' : '  '
}

/**
 * Drop whitespace between the last member (or its trailing comment) and the
 * insertion, which starts its own line; keeping it leaves blank or
 * space-terminated lines behind.
 */
function trimLineEnd(text: string): string {
  return text.replace(/\s+$/, '')
}

/** Serialize an inserted value so its nested lines align under `indent`. */
function formatInsertedValue(
  value: unknown,
  indent: string,
  unit: string,
  lineEnding: string
): string {
  return JSON.stringify(value, null, unit).split('\n').join(`${lineEnding}${indent}`)
}

export function appendJsoncRootProperty(
  source: string,
  key: string,
  value: unknown
): string | null {
  return appendJsoncObjectProperty(source, '', key, value)
}

function appendAtContainer(
  source: string,
  container: ContainerLocation,
  key: string | null,
  value: unknown
): string {
  const body = source.slice(container.start, container.end)
  // A container on one line stays on it, unless the new value needs lines of its own.
  if (!container.empty && !/[\r\n]/.test(body) && (value === null || typeof value !== 'object')) {
    const at = container.trailingCommaEnd ?? container.lastValueEnd
    const name = key === null ? '' : `${JSON.stringify(key)}: `
    const [before, after] = container.trailingCommaEnd ? [' ', ','] : [', ', '']
    return `${source.slice(0, at)}${before}${name}${JSON.stringify(value)}${after}${source.slice(at)}`
  }
  const lineEnding = source.includes('\r\n') ? '\r\n' : '\n'
  const closeLineStart = source.lastIndexOf('\n', container.end - 2) + 1
  const closeIndent = source.slice(closeLineStart, container.end - 1).match(/^[\t ]*/)?.[0] ?? ''
  const unit = indentUnit(source)
  const childIndent = `${closeIndent}${unit}`
  const formatted = formatInsertedValue(value, childIndent, unit, lineEnding)
  const item = key === null ? formatted : `${JSON.stringify(key)}: ${formatted}`
  const end = container.trailingCommaEnd ?? container.lastValueEnd
  const separator = container.empty || container.trailingCommaEnd ? '' : ','
  const comments = trimLineEnd(source.slice(end, container.end - 1))
  const trailing = container.trailingCommaEnd ? ',' : ''
  return `${source.slice(0, end)}${separator}${comments}${lineEnding}${childIndent}${item}${trailing}${lineEnding}${closeIndent}${source.slice(container.end - 1)}`
}

/** Add an object property at any JSON Pointer addressed object. */
export function appendJsoncObjectProperty(
  source: string,
  pointer: string,
  key: string,
  value: unknown
): string | null {
  const located = locateTarget(source, pointer)
  if (!located || located.tokens.kinds[located.valueToken] !== TK_LBRACE) return null
  const info = inspectContainer(source, located.tokens, located.valueToken, false)
  if (!info || info.container.kind !== 'object') return null
  return appendAtContainer(source, info.container, key, value)
}

/** Remove one object property while keeping comments outside its token span. */
export function removeJsoncProperty(source: string, pointer: string): string | null {
  return removeJsoncNode(source, pointer)
}

function spliceLocatedNode(source: string, node: PropertyLocation): string {
  if (node.commaAfter) {
    let start = node.start
    // Keep a line break after a preceding // comment if the following
    // sibling would otherwise move onto the comment line.
    let after = node.commaAfter.end
    while (source[after] === ' ' || source[after] === '\t' || source[after] === '\r') after++
    const nextLine = source[after] === '\n'
    while (start > 0 && isWhitespaceCode(source.charCodeAt(start - 1))) {
      if (!nextLine && (source[start - 1] === '\n' || source[start - 1] === '\r')) break
      start--
    }
    return `${source.slice(0, start)}${source.slice(node.commaAfter.end)}`
  }
  if (node.commaBefore) {
    const gap = source.slice(node.commaBefore.end, node.start)
    return `${source.slice(0, node.commaBefore.start)}${gap.trim() ? gap : ''}${source.slice(node.end)}`
  }
  return `${source.slice(0, node.start)}${source.slice(node.end)}`
}

/** Remove an object property or array item without rewriting the rest of the file. */
export function removeJsoncNode(source: string, pointer: string): string | null {
  if (!pointer) return null
  const located = locateTarget(source, pointer)
  if (!located?.member) return null
  return spliceLocatedNode(source, located.member)
}

function parseJsonSlice(source: string, start: number, end: number): unknown | undefined {
  const slice = source.slice(start, end)
  try {
    return JSON.parse(slice)
  } catch {
    // JSONC: comments and trailing commas, which the tokenizer accepts.
    const tokens = tokenize(slice)
    if (!tokens) return undefined
    const parts: string[] = []
    for (let i = 0; i < tokens.length; i++) {
      const kind = tokens.kinds[i]!
      if (kind === TK_COMMA) {
        const nextKind = i + 1 < tokens.length ? tokens.kinds[i + 1] : 0
        if (nextKind === TK_RBRACE || nextKind === TK_RBRACKET) continue
      }
      parts.push(slice.slice(tokens.starts[i]!, tokens.ends[i]!))
    }
    try {
      return JSON.parse(parts.join(' '))
    } catch {
      return undefined
    }
  }
}

/** Parsed value at a pointer; JSONC comments and trailing commas are accepted. */
export function jsoncNodeValue(source: string, pointer: string): unknown | undefined {
  const located = locateTarget(source, pointer)
  if (!located) return undefined
  return parseJsonSlice(source, located.valueStart, located.valueEnd)
}

/** Rename an object key in place, leaving the value source untouched. */
export function renameJsoncProperty(
  source: string,
  pointer: string,
  nextKey: string
): string | null {
  const key = nextKey.trim()
  if (!key) return null
  const located = locateTarget(source, pointer)
  const property = located?.member
  if (!located || !property?.keyEnd || located.parentToken < 0) return null
  const current = lastPointerSegmentOf(pointer)
  if (key !== current) {
    const parentInfo = inspectContainer(source, located.tokens, located.parentToken, false)
    if (parentInfo?.keys?.includes(key)) return null
  }
  return `${source.slice(0, property.start)}${JSON.stringify(key)}${source.slice(property.keyEnd)}`
}

export function uniqueJsoncObjectKey(source: string, parent: string, base: string): string {
  const keys = new Set(jsoncObjectKeys(source, parent))
  return uniqueKey(
    base,
    key => keys.has(key),
    attempt => (attempt === 1 ? '_copy' : `_copy${attempt}`)
  )
}

/** Duplicate a selected object property or array item. */
export function duplicateJsoncNode(
  source: string,
  pointer: string,
  valueOverride?: unknown
): { source: string; pointer: string } | null {
  if (!pointer || !parsePointerSegments(pointer)) return null
  const parent = parentPointerOf(pointer)
  const located = locateTarget(source, parent)
  if (!located) return null
  const info = inspectContainer(
    source,
    located.tokens,
    located.valueToken,
    located.tokens.kinds[located.valueToken] === TK_LBRACKET,
    located.tokens.kinds[located.valueToken] === TK_LBRACE
  )
  if (!info) return null
  const container = info.container
  let value = valueOverride
  if (value === undefined) {
    if (container.kind === 'array') {
      const itemIndex = parseArraySegment(lastPointerSegmentOf(pointer))
      const node = itemIndex >= 0 ? info.children[itemIndex] : undefined
      if (!node) return null
      value = parseJsonSlice(source, node.start, node.end)
    } else {
      const node = info.byKey?.get(lastPointerSegmentOf(pointer))
      if (!node || node.valueStart === undefined || node.valueEnd === undefined) return null
      value = parseJsonSlice(source, node.valueStart, node.valueEnd)
    }
  }
  if (value === undefined) return null
  if (container.kind === 'array') {
    const next = appendAtContainer(source, container, null, value)
    return { source: next, pointer: `${parent}/${container.childCount}` }
  }
  const existingKeys = new Set(container.childKeys ?? [])
  const key = uniqueKey(
    lastPointerSegmentOf(pointer),
    candidate => existingKeys.has(candidate),
    attempt => (attempt === 1 ? '_copy' : `_copy${attempt}`)
  )
  const next = appendAtContainer(source, container, key, value)
  return { source: next, pointer: `${parent}/${escapePointerSegment(key)}` }
}

export function swapJsoncArrayItems(
  source: string,
  parent: string,
  left: number,
  right: number
): string | null {
  if (left === right || left < 0 || right < 0) return null
  const located = locateTarget(source, parent)
  if (!located || located.tokens.kinds[located.valueToken] !== TK_LBRACKET) return null
  const info = inspectContainer(source, located.tokens, located.valueToken, true)
  const firstNode = info?.children[left]
  const secondNode = info?.children[right]
  if (!firstNode || !secondNode) return null
  const earlier = firstNode.start < secondNode.start ? firstNode : secondNode
  const later = firstNode.start < secondNode.start ? secondNode : firstNode
  return `${source.slice(0, earlier.start)}${source.slice(later.start, later.end)}${source.slice(earlier.end, later.start)}${source.slice(earlier.start, earlier.end)}${source.slice(later.end)}`
}

/** Swap two sibling object properties without reserializing the object. */
export function swapJsoncObjectProperties(
  source: string,
  parent: string,
  left: string,
  right: string
): string | null {
  if (left === right) return null
  const located = locateTarget(source, parent)
  if (!located || located.tokens.kinds[located.valueToken] !== TK_LBRACE) return null
  const info = inspectContainer(source, located.tokens, located.valueToken, false, true)
  const firstNode = info?.byKey?.get(left)
  const secondNode = info?.byKey?.get(right)
  if (!firstNode || !secondNode) return null
  const earlier = firstNode.start < secondNode.start ? firstNode : secondNode
  const later = firstNode.start < secondNode.start ? secondNode : firstNode
  return `${source.slice(0, earlier.start)}${source.slice(later.start, later.end)}${source.slice(earlier.end, later.start)}${source.slice(earlier.start, earlier.end)}${source.slice(later.end)}`
}

export function moveJsoncArrayItem(
  source: string,
  pointer: string,
  delta: -1 | 1
): { source: string; pointer: string } | null {
  const parent = parentPointerOf(pointer)
  const from = Number(lastPointerSegmentOf(pointer))
  if (!Number.isInteger(from)) return null
  const to = from + delta
  const next = swapJsoncArrayItems(source, parent, from, to)
  if (!next) return null
  return { source: next, pointer: `${parent}/${to}` }
}

/** Move an object property by one sibling position. */
export function moveJsoncObjectProperty(
  source: string,
  pointer: string,
  delta: -1 | 1
): { source: string; pointer: string } | null {
  const parent = parentPointerOf(pointer)
  const key = lastPointerSegmentOf(pointer)
  const keys = jsoncObjectKeys(source, parent)
  const from = keys.indexOf(key)
  const to = from + delta
  if (from < 0 || to < 0 || to >= keys.length) return null
  const next = swapJsoncObjectProperties(source, parent, key, keys[to]!)
  if (!next) return null
  return { source: next, pointer: `${parent}/${escapePointerSegment(key)}` }
}

/**
 * Move siblings in one source edit, preserving member text and separators
 * between slots. Return the pointers for the moved nodes.
 */
export function moveJsoncNodes(
  source: string,
  pointers: readonly string[],
  targetPointer: string,
  placement: JsoncDropPlacement = 'auto'
): { source: string; pointers: string[] } | null {
  const selected = [...new Set(pointers)].filter(Boolean)
  if (!selected.length || !targetPointer || selected.includes(targetPointer)) return null
  const parent = parentPointerOf(targetPointer)
  if (selected.some(pointer => parentPointerOf(pointer) !== parent)) return null
  const located = locateTarget(source, parent)
  if (!located) return null
  const isArray = located.tokens.kinds[located.valueToken] === TK_LBRACKET
  const info = inspectContainer(source, located.tokens, located.valueToken, isArray, !isArray)
  if (!info) return null
  const container = info.container

  const order =
    container.kind === 'array'
      ? Array.from({ length: container.childCount }, (_, item) => String(item))
      : (container.childKeys ?? [])
  const orderIndex = new Map<string, number>()
  for (let i = 0; i < order.length; i++) orderIndex.set(order[i]!, i)
  const selectedKeys = selected.map(lastPointerSegmentOf)
  const selectedSet = new Set(selectedKeys)
  const targetKey = lastPointerSegmentOf(targetPointer)
  if (selectedKeys.some(key => !orderIndex.has(key)) || !orderIndex.has(targetKey)) return null

  const firstSelected = orderIndex.get(selectedKeys[0]!)!
  const targetIndex = orderIndex.get(targetKey)!
  const moveAfterTarget =
    placement === 'after' || (placement === 'auto' && firstSelected < targetIndex)
  const remaining = order.filter(key => !selectedSet.has(key))
  const insertionIndex = remaining.indexOf(targetKey) + (moveAfterTarget ? 1 : 0)
  const desired = [...remaining]
  desired.splice(insertionIndex, 0, ...selectedKeys)

  // Collect every member's original [start, end] span once, then splice the
  // permuted member slices back into the original slot positions in a single
  // pass so all separating commas, whitespace and comments remain intact.
  const count = order.length
  const slotStarts = new Int32Array(count)
  const slotEnds = new Int32Array(count)
  const memberSlices: string[] = new Array(count)
  for (let i = 0; i < count; i++) {
    const key = order[i]!
    const node = container.kind === 'array' ? info.children[i] : info.byKey?.get(key)
    // Duplicate object keys resolve to one node; refuse rather than drop a member.
    if (!node || (i > 0 && node.start < slotEnds[i - 1]!)) return null
    slotStarts[i] = node.start
    slotEnds[i] = node.end
    memberSlices[i] = source.slice(node.start, node.end)
  }

  let changed = false
  for (let i = 0; i < count; i++) {
    if (desired[i] !== order[i]) {
      changed = true
      break
    }
  }

  let next = source
  if (changed && count > 0) {
    const parts: string[] = [source.slice(0, slotStarts[0]!)]
    for (let i = 0; i < count; i++) {
      if (i > 0) parts.push(source.slice(slotEnds[i - 1]!, slotStarts[i]!))
      parts.push(memberSlices[orderIndex.get(desired[i]!)!]!)
    }
    parts.push(source.slice(slotEnds[count - 1]!))
    next = parts.join('')
  }

  const desiredIndex = new Map<string, number>()
  for (let i = 0; i < desired.length; i++) desiredIndex.set(desired[i]!, i)

  return {
    source: next,
    pointers: selectedKeys.map(
      key =>
        `${parent}/${escapePointerSegment(container.kind === 'array' ? String(desiredIndex.get(key)) : key)}`
    )
  }
}

/** Append an array item without rewriting existing members. */
export function appendJsoncArrayItem(
  source: string,
  pointer: string,
  value: unknown
): string | null {
  const located = locateTarget(source, pointer)
  if (!located || located.tokens.kinds[located.valueToken] !== TK_LBRACKET) return null
  const info = inspectContainer(source, located.tokens, located.valueToken, false)
  if (!info || info.container.kind !== 'array') return null
  return appendAtContainer(source, info.container, null, value)
}

/** The JSON pointer naming `segments`. */
export function pathPointer(segments: readonly (string | number)[]): string {
  return segments
    .map(segment => `/${String(segment).replace(/~/g, '~0').replace(/\//g, '~1')}`)
    .join('')
}

/**
 * Set (or with `undefined`, remove) the value at a path, creating missing
 * parent objects. Comments and formatting outside the edited value survive.
 */
export function setJsoncPath(
  source: string,
  segments: readonly (string | number)[],
  value: unknown
): string {
  const target = pathPointer(segments)
  if (value === undefined) {
    return hasJsoncValue(source, target) ? (removeJsoncNode(source, target) ?? source) : source
  }
  if (hasJsoncValue(source, target)) {
    const next = replaceJsoncValue(source, target, value)
    if (next === null) throw new Error(`Could not update ${target}.`)
    return next
  }
  // Walk up to the closest existing object and add the remaining path there.
  for (let depth = segments.length - 1; depth >= 0; depth--) {
    const parent = pathPointer(segments.slice(0, depth))
    if (depth > 0 && !hasJsoncValue(source, parent)) continue
    let nested: unknown = value
    for (let index = segments.length - 1; index > depth; index--)
      nested = { [String(segments[index])]: nested }
    const key = String(segments[depth])
    const next =
      depth === 0
        ? appendJsoncRootProperty(source, key, nested)
        : appendJsoncObjectProperty(source, parent, key, nested)
    if (next === null) throw new Error(`Could not add ${target}.`)
    return next
  }
  throw new Error(`Could not add ${target}.`)
}
