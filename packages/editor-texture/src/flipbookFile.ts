function normalizeDocumentPath(path: string): string {
  return path.replace(/\\/g, '/').replace(/^\.\//, '')
}

/** Single entry from RP/textures/flipbook_textures.json */
export type FlipbookEntry = {
  flipbook_texture: string
  atlas_tile?: string
  atlas_index?: number
  atlas_tile_variant?: number
  ticks_per_frame?: number
  frames?: number | number[]
  replicate?: number
  blend_frames?: boolean
}
/** Normalize a project PNG path to Bedrock flipbook_texture form (no extension, forward slashes). */
export function normalizeTexturePath(path: string): string {
  let value = normalizeDocumentPath(path)
  const rpMatch = value.match(/(?:^|\/)RP\/(.+)$/i)
  if (rpMatch) {
    value = rpMatch[1]!
  }
  value = value.replace(IMAGE_EXTENSION, '')
  if (value.startsWith('/')) value = value.slice(1)
  return value
}

const FLIPBOOK_FILE = 'textures/flipbook_textures.json'
const IMAGE_EXTENSION = /\.(?:png|jpg|jpeg|tga)$/i

/**
 * The flipbook file of the pack a texture is in: `<pack>/textures/flipbook_textures.json`
 * for any `<pack>/textures/…` image, whatever the pack folder is called.
 * Null for an image outside a `textures/` folder (pack icons).
 */
export function flipbookJsonPathFor(texturePath: string): string | null {
  const path = normalizeDocumentPath(texturePath)
  const index = `/${path}`.indexOf('/textures/')
  return index < 0 ? null : `${path.slice(0, index)}${FLIPBOOK_FILE}`
}

/**
 * Whether a flipbook entry of the file at `jsonPath` animates `texturePath`:
 * its `flipbook_texture` names the texture relative to that file's pack.
 */
export function flipbookEntryMatches(
  entry: FlipbookEntry,
  texturePath: string,
  jsonPath: string
): boolean {
  const pack = normalizeDocumentPath(jsonPath).slice(0, -FLIPBOOK_FILE.length)
  const path = normalizeDocumentPath(texturePath)
  if (!path.startsWith(pack)) return false
  const stem = (value: string) =>
    normalizeDocumentPath(value).replace(/^\/+/, '').replace(IMAGE_EXTENSION, '')
  return stem(entry.flipbook_texture) === stem(path.slice(pack.length))
}

/** Parse flipbook_textures.json source into entries (JSONC-aware when `parseJsonc` is provided). */
export type FlipbookJsonParseFn = (source: string) => unknown | Promise<unknown>

export async function parseFlipbookFileEntries(
  source: string,
  parseJsonc?: FlipbookJsonParseFn
): Promise<FlipbookEntry[]> {
  let parsed: unknown
  try {
    parsed = parseJsonc ? await parseJsonc(source) : JSON.parse(source)
  } catch (error) {
    if (parseJsonc) throw error
    parsed = JSON.parse(source)
  }
  if (!Array.isArray(parsed)) {
    throw new Error('flipbook_textures.json must be a JSON array.')
  }
  return parsed as FlipbookEntry[]
}

/** Update one entry inside a flipbook JSON array and return serialized text. */
export function serializeFlipbookFile(entries: FlipbookEntry[], indent = 2): string {
  return `${JSON.stringify(entries, null, indent)}\n`
}

export async function updateFlipbookFileEntry(
  source: string,
  entryIndex: number,
  nextEntry: FlipbookEntry,
  parseJsonc?: FlipbookJsonParseFn
): Promise<string> {
  const entries = await parseFlipbookFileEntries(source, parseJsonc)
  if (entryIndex < 0 || entryIndex >= entries.length) {
    throw new Error('Flipbook entry index is out of range.')
  }
  // Merge onto the authored entry so metadata introduced by a newer Bedrock
  // schema (or an extension) survives a targeted editor update. Callers can
  // still remove known optional fields by passing them as `undefined`; JSON
  // serialization omits those values as usual.
  entries[entryIndex] = { ...entries[entryIndex], ...nextEntry }
  return serializeFlipbookFile(entries)
}

export async function appendFlipbookFileEntry(
  source: string | null,
  entry: FlipbookEntry,
  parseJsonc?: FlipbookJsonParseFn
): Promise<string> {
  const entries = source ? await parseFlipbookFileEntries(source, parseJsonc) : []
  entries.push(entry)
  return serializeFlipbookFile(entries)
}
