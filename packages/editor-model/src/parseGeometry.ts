/** Single geometry entry from a Bedrock `.geo.json` file. */
export type GeometryEntry = {
  description?: {
    identifier?: string
    texture_width?: number
    texture_height?: number
    visible_bounds_width?: number
    visible_bounds_height?: number
    visible_bounds_offset?: [number, number, number]
  }
  bones?: unknown[]
}

/** Host-provided JSONC parser (`salp_json` via WASM/Tauri). */
type JsoncParseFn = (text: string) => unknown | Promise<unknown>

/**
 * A legacy parent geometry the document does not define, by identifier,
 * already resolved (with what it inherits). Vanilla children such as
 * `geometry.sheep.v1.8:geometry.sheep.sheared.v1.8` may name a parent in
 * another file.
 */
export type GeometryParentLookup = (identifier: string) => GeometryEntry | null | undefined

export type GeometrySelectOptions = {
  /** Parents outside the document; ones it defines always win. */
  parent?: GeometryParentLookup
}

/**
 * Port of bridge-core `transformOldModels`: map top-level `geometry.*` objects
 * into a modern `minecraft:geometry` array when the new format is missing.
 */
export function transformOldModels(geometry: Record<string, unknown>): Record<string, unknown> {
  const modernGeometry = geometry['minecraft:geometry']
  if (Array.isArray(modernGeometry)) {
    return geometry
  }
  if (modernGeometry !== null && typeof modernGeometry === 'object') {
    return {
      ...geometry,
      'minecraft:geometry': [modernGeometry]
    }
  }

  const transformedModels: GeometryEntry[] = []
  const preservedTopLevel: Record<string, unknown> = {}
  for (const [modelId, modelData] of Object.entries(geometry)) {
    if (modelId === 'format_version' || !modelId.startsWith('geometry.')) {
      preservedTopLevel[modelId] = modelData
      continue
    }
    if (typeof modelData === 'string' || !modelData || typeof modelData !== 'object') {
      preservedTopLevel[modelId] = modelData
      continue
    }
    const model = modelData as Record<string, unknown>
    // Keep every legacy geometry property while mapping the legacy texture
    // aliases to the modern description shape. This is important for fields
    // such as visible bounds, bind-pose data, locators, and experimental mesh
    // data: modernizing must not silently discard them.
    const preserved = { ...model }
    const description: Record<string, unknown> & { identifier: string } = {
      ...(model.description &&
      typeof model.description === 'object' &&
      !Array.isArray(model.description)
        ? model.description
        : {}),
      identifier: modelId
    }
    // Only migrate valid root fields. Nested values survive when there is no override.
    for (const [legacy, modern] of [
      ['texturewidth', 'texture_width'],
      ['textureheight', 'texture_height'],
      ['visible_bounds_width', 'visible_bounds_width'],
      ['visible_bounds_height', 'visible_bounds_height']
    ] as const) {
      const value = model[legacy]
      if (typeof value !== 'number' || !Number.isFinite(value)) continue
      description[modern] = value
      delete preserved[legacy]
    }
    const offset = model.visible_bounds_offset
    if (Array.isArray(offset) && offset.length === 3 && offset.every(Number.isFinite)) {
      description.visible_bounds_offset = [...offset]
      delete preserved.visible_bounds_offset
    }
    delete preserved.description
    delete preserved.bones
    transformedModels.push({
      ...preserved,
      description,
      bones: Array.isArray(model.bones) ? model.bones : undefined
    })
  }

  return {
    ...preservedTopLevel,
    format_version: '1.12.0',
    'minecraft:geometry': transformedModels
  }
}

/**
 * Select a geometry entry from an already-parsed JSON value, with what a
 * legacy `child:parent` entry inherits from its parent.
 */
export function geometryEntryFromValue(
  json: unknown,
  identifier?: string | null,
  options: GeometrySelectOptions = {}
): GeometryEntry | null {
  if (!json || typeof json !== 'object') {
    return null
  }
  const record = transformOldModels(json as Record<string, unknown>)
  const entries = record['minecraft:geometry']
  if (!Array.isArray(entries) || entries.length === 0) {
    return null
  }
  const ids = entries.map(entry => baseIdentifier(entry))
  const index = identifier ? ids.indexOf(baseIdentifier({ description: { identifier } })) : 0
  // Prefer a hard miss over silently previewing the wrong geometry entry.
  return index >= 0
    ? inheritedEntry(entries as GeometryEntry[], ids, index, options.parent, new Set())
    : null
}

/** `child:parent` → `parent`; null for an entry without inheritance. */
function parentIdentifier(entry: unknown): string | null {
  const id = (entry as GeometryEntry | null)?.description?.identifier
  const parent = typeof id === 'string' ? id.split(':')[1]?.trim() : undefined
  return parent || null
}

/**
 * Parents the document's legacy entries name but do not define, for a
 * caller to resolve into a `GeometryParentLookup`.
 */
export function externalGeometryParents(json: unknown): string[] {
  if (!json || typeof json !== 'object') return []
  const entries = transformOldModels(json as Record<string, unknown>)['minecraft:geometry']
  if (!Array.isArray(entries)) return []
  const defined = new Set(entries.map(baseIdentifier))
  return [
    ...new Set(entries.map(parentIdentifier).filter((id): id is string => !!id && !defined.has(id)))
  ]
}

/**
 * A parent lookup over documents found by identifier, resolving each parent's
 * own inheritance in turn. A cross-file cycle ends at the entry that closes it.
 */
export function geometryParentLookup(
  documentFor: (identifier: string) => unknown
): GeometryParentLookup {
  const resolved = new Map<string, GeometryEntry | null>()
  const lookup: GeometryParentLookup = id => {
    if (resolved.has(id)) return resolved.get(id)
    resolved.set(id, null)
    const document = documentFor(id)
    const entry = document ? geometryEntryFromValue(document, id, { parent: lookup }) : null
    resolved.set(id, entry)
    return entry
  }
  return lookup
}

/** The document's authored `format_version`, before legacy entries are modernized. */
export function geometryFormatVersion(json: unknown): string | null {
  const version =
    json && typeof json === 'object' ? (json as Record<string, unknown>).format_version : null
  return typeof version === 'string' ? version : null
}

/** `geometry.sheep.v1.8:geometry.sheep.sheared.v1.8` → `geometry.sheep.v1.8`. */
function baseIdentifier(entry: unknown): string {
  const id = (entry as GeometryEntry | null)?.description?.identifier
  return typeof id === 'string' ? id.split(':')[0]! : ''
}

/**
 * A geometry with what it inherits. A legacy `child:parent` geometry starts
 * from its parent's bones, and a bone of the same name adds its cubes, so a
 * woolly sheep keeps its shorn legs. Only previews resolve this; editing
 * keeps the authored entry.
 */
function inheritedEntry(
  entries: GeometryEntry[],
  ids: string[],
  index: number,
  lookup: GeometryParentLookup | undefined,
  visiting: Set<number>
): GeometryEntry | null {
  const entry = entries[index]
  if (!entry || typeof entry !== 'object') return null
  const parent = parentIdentifier(entry)
  // Always the base identifier, as `geometryIdentifiersFromValue` lists it,
  // even when the parent cannot be found.
  const own = () =>
    entry.description?.identifier === ids[index]
      ? entry
      : { ...entry, description: { ...entry.description, identifier: ids[index]! } }
  if (!parent) return own()
  // A cycle (`a:b`, `b:a`) inherits nothing past the entry that closes it.
  visiting.add(index)
  const parentIndex = ids.indexOf(parent)
  const base =
    parentIndex >= 0
      ? visiting.has(parentIndex)
        ? null
        : inheritedEntry(entries, ids, parentIndex, lookup, visiting)
      : (lookup?.(parent) ?? null)
  visiting.delete(index)
  if (!base) return own()
  type Bone = Record<string, unknown> & { name?: string; cubes?: unknown[] }
  const bones = new Map(((base.bones ?? []) as Bone[]).map(bone => [bone.name, bone]))
  for (const bone of (entry.bones ?? []) as Bone[]) {
    const own = bones.get(bone.name)
    bones.set(
      bone.name,
      own ? { ...own, ...bone, cubes: [...(own.cubes ?? []), ...(bone.cubes ?? [])] } : bone
    )
  }
  return {
    ...base,
    ...entry,
    // Unset legacy fields (`texturewidth`) inherit the parent's.
    description: {
      ...base.description,
      ...Object.fromEntries(
        Object.entries(entry.description ?? {}).filter(([, value]) => value !== undefined)
      ),
      identifier: ids[index]!
    },
    bones: [...bones.values()]
  }
}

/** All geometry identifiers present in a parsed geometry document. */
export function geometryIdentifiersFromValue(json: unknown): string[] {
  if (!json || typeof json !== 'object') {
    return []
  }
  const record = transformOldModels(json as Record<string, unknown>)
  const entries = record['minecraft:geometry']
  if (!Array.isArray(entries)) {
    return []
  }
  const ids: string[] = []
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') {
      continue
    }
    const id = baseIdentifier(entry)
    if (id.length > 0) {
      ids.push(id)
    }
  }
  return [...new Set(ids)]
}

/**
 * Parse geometry JSON/JSONC using the host `salp_json` parser, then apply the
 * legacy `geometry.*` transform when needed.
 */
export async function parseGeometryJson(
  text: string,
  identifier: string | null | undefined,
  parseJsonc: JsoncParseFn,
  options?: GeometrySelectOptions
): Promise<GeometryEntry | null> {
  let json: unknown
  try {
    json = await parseJsonc(text)
  } catch {
    return null
  }
  return geometryEntryFromValue(json, identifier, options)
}
