import { parseJsonc } from './jsonc'
import { pointerSegments, schemaSkeleton, toPointer } from './knowledgeTools'

const MAX_SOURCE_BYTES = 128_000
const MAX_CONTEXT_BYTES = 32_000
const MAX_NODES = 2048
const MAX_DEPTH = 24
const MAX_ARRAY = 64
const MAX_STRING = 2048
const definitions: Record<string, string> = {
  animations: 'animation.',
  animation_controllers: 'controller.animation.',
  render_controllers: 'controller.render.',
  sound_definitions: '',
  texture_data: ''
}

type SchemaLookupContext = {
  source: string
  pointer: string
  notes: string[]
  complete: boolean
}

/** Preserve conditional siblings while keeping declaration identities isolated from the project. */
export function schemaLookupContext(
  pointer: string,
  formatVersion: string | null,
  effectiveSource: string | null
): SchemaLookupContext {
  const segments = pointerSegments(pointer)
  if (pointer.length > 2048 || (formatVersion?.length ?? 0) > 64)
    throw new Error(
      'Schema lookup requires a pointer up to 2048 characters and a format_version up to 64 characters.'
    )
  if (
    segments.length > MAX_DEPTH ||
    segments.some(
      segment =>
        /^\d+$/.test(segment) &&
        (!Number.isSafeInteger(Number(segment)) || Number(segment) >= MAX_ARRAY)
    )
  ) {
    throw new Error(
      `Schema context supports at most ${MAX_DEPTH} pointer segments and array indexes below ${MAX_ARRAY}. Narrow the pointer; no scratch document was opened.`
    )
  }
  const notes: string[] = []
  let document: unknown = null
  if (effectiveSource !== null) {
    if (
      effectiveSource.length > MAX_SOURCE_BYTES ||
      new TextEncoder().encode(effectiveSource).length > MAX_SOURCE_BYTES
    )
      notes.push(
        'Effective JSON context exceeds the source budget; conditional/discriminated branches are unavailable in the skeleton fallback.'
      )
    else {
      try {
        document = parseJsonc(effectiveSource)
      } catch {
        notes.push(
          'Effective JSON is malformed; conditional/discriminated branches are unavailable in the skeleton fallback.'
        )
      }
    }
  }
  let contextual = true
  if (!document || typeof document !== 'object' || Array.isArray(document)) {
    if (!notes.length)
      notes.push(
        effectiveSource === null
          ? 'Planned file: no effective source exists; conditional context is unavailable until discriminators are authored.'
          : 'The effective JSON root is not an object; conditional context is unavailable in the skeleton fallback.'
      )
    document = schemaSkeleton(pointer, formatVersion)
    contextual = false
  }

  const token = crypto.randomUUID().replaceAll('-', '')
  let identities = 0,
    nodes = 0,
    remaining = MAX_CONTEXT_BYTES,
    truncated = false
  const remapped = [...segments]
  const related = (path: readonly string[]) =>
    path.every((segment, index) => segments[index] === segment)
  const identity = (value: string) =>
    value.startsWith('geometry.')
      ? `geometry.salp_schema_${token}_${identities++}`
      : `salp_schema_${token}:lookup_${identities++}`
  const copy = (value: unknown, path: string[], depth: number): unknown => {
    if (++nodes > MAX_NODES || depth > MAX_DEPTH) {
      truncated = true
      return null
    }
    if (typeof value === 'string') {
      if (value.length > MAX_STRING || value.length > remaining) {
        truncated = true
        return null
      }
      remaining -= new TextEncoder().encode(value).length
      if (remaining < 0) {
        truncated = true
        return null
      }
      if (path.at(-1) === 'identifier' && path.at(-2) === 'description') return identity(value)
      if (path.at(-1) === 'uuid' && (path.at(-2) === 'header' || path[0] === 'modules')) {
        identities++
        return crypto.randomUUID()
      }
      return value
    }
    if (value === null || typeof value === 'boolean' || typeof value === 'number') return value
    if (Array.isArray(value)) {
      if (value.length > MAX_ARRAY) truncated = true
      const result = Array.from(
        { length: Math.min(value.length, MAX_ARRAY) },
        () => null as unknown
      )
      const indexes = result
        .map((_, index) => index)
        .sort(
          (a, b) => Number(related([...path, String(b)])) - Number(related([...path, String(a)]))
        )
      for (const index of indexes)
        result[index] = copy(value[index], [...path, String(index)], depth + 1)
      return result
    }
    if (!value || typeof value !== 'object') {
      truncated = true
      return null
    }
    const result: Record<string, unknown> = Object.create(null)
    const entries = Object.entries(value)
    // Preserve the queried branch before unrelated siblings can consume the node budget.
    const priority = (key: string, child: unknown) =>
      related([...path, key]) ? 3 : child === null || typeof child !== 'object' ? 2 : 0
    entries.sort(([a, av], [b, bv]) => priority(b, bv) - priority(a, av))
    for (const [key, entry] of entries) {
      if (nodes >= MAX_NODES || remaining <= key.length) {
        truncated = true
        break
      }
      remaining -= new TextEncoder().encode(key).length
      let nextKey = key
      if (path.length === 1 && Object.hasOwn(definitions, path[0]!)) {
        nextKey = `${definitions[path[0]!]!}salp_schema_${token}_${identities++}`
        if (segments[0] === path[0] && segments[1] === key) remapped[1] = nextKey
      }
      Object.defineProperty(result, nextKey, {
        value: copy(entry, [...path, key], depth + 1),
        enumerable: true,
        writable: true,
        configurable: true
      })
    }
    return result
  }
  const root = copy(document, [], 0) as Record<string, unknown>
  if (formatVersion) root.format_version = formatVersion
  // A missing property still needs a queryable location, without replacing existing discriminator siblings.
  let current: Record<string, unknown> | unknown[] = root
  for (const [index, segment] of remapped.entries()) {
    const key = Array.isArray(current) ? Number(segment) : segment
    if (
      Array.isArray(current) &&
      (!Number.isInteger(key) || Number(key) < 0 || Number(key) >= MAX_ARRAY)
    )
      throw new Error('The schema pointer does not address a supported array index.')
    const record = current as Record<string | number, unknown>
    if (index === remapped.length - 1) {
      if (!Object.hasOwn(record, key))
        Object.defineProperty(record, key, {
          value: {},
          enumerable: true,
          writable: true,
          configurable: true
        })
    } else {
      const child = record[key]
      if (!child || typeof child !== 'object') {
        if (child !== undefined) {
          truncated = true
        }
        Object.defineProperty(record, key, {
          value: /^\d+$/.test(remapped[index + 1]!) ? [] : Object.create(null),
          enumerable: true,
          writable: true,
          configurable: true
        })
      }
      current = record[key] as typeof current
    }
  }
  const source = JSON.stringify(root)
  if (new TextEncoder().encode(source).length > MAX_CONTEXT_BYTES) {
    const fallback = schemaLookupContext(pointer, formatVersion, null)
    return {
      ...fallback,
      notes: [
        'Effective structural context exceeds the serialized budget; conditional/discriminated branches are unavailable in the skeleton fallback.'
      ],
      complete: false
    }
  }
  if (identities)
    notes.push(
      'Definition identities use lookup-only placeholders; branches depending on a specific declared identity may be unavailable. Project declarations are not duplicated.'
    )
  if (truncated)
    notes.push(
      'Effective structural context was shortened at a depth, array, node or string budget; omitted context may affect conditional/discriminated branches. Request a narrower source/pointer.'
    )
  return {
    source,
    pointer: toPointer(remapped),
    notes,
    complete: contextual && !truncated && identities === 0
  }
}
