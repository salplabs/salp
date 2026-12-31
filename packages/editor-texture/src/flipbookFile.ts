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

/** The source of a new flipbook_textures.json. */
export function serializeFlipbookFile(entries: FlipbookEntry[]): string {
  return `${JSON.stringify(entries, null, 2)}\n`
}
