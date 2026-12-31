import { Jsonc, appendJsoncArrayItem, jsoncNodeValue } from '@salpland/json-source'
import {
  appendFlipbookFileEntry,
  normalizeTexturePath,
  type FlipbookEntry
} from '@salpland/editor-texture/flipbook-file'
import type { NormalizedTextureCreateInput, ParseJsonc } from '~/shared/assets/textureCreation'

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

export function createFlipbookEntry(input: NormalizedTextureCreateInput): FlipbookEntry {
  if (!input.atlasKey || !input.flipbookPath) {
    throw new Error('Flipbook entries require a linked Block texture.')
  }
  return {
    flipbook_texture: input.textureReference,
    atlas_tile: input.atlasKey,
    frames: Array.from({ length: input.frameCount }, (_, index) => index),
    ticks_per_frame: input.ticksPerFrame
  }
}

export async function appendFlipbookTextureSource(
  source: string | null,
  entry: FlipbookEntry,
  parseJsonc?: ParseJsonc
): Promise<string> {
  if (source == null) return appendFlipbookFileEntry(null, entry, parseJsonc)
  const file = new Jsonc(source)
  const parsed = jsoncNodeValue(file, '')
  if (parsed === undefined) throw new Error('Invalid flipbook_textures.json.')
  if (!Array.isArray(parsed)) throw new Error('flipbook_textures.json must contain an array.')
  if (
    parsed.some(
      value =>
        isRecord(value) &&
        typeof value.flipbook_texture === 'string' &&
        normalizeTexturePath(value.flipbook_texture) ===
          normalizeTexturePath(entry.flipbook_texture)
    )
  ) {
    throw new Error(`Flipbook entry already exists: ${entry.flipbook_texture}`)
  }
  if (
    typeof entry.atlas_tile === 'string' &&
    parsed.some(value => isRecord(value) && value.atlas_tile === entry.atlas_tile)
  ) {
    throw new Error(`Flipbook atlas tile already exists: ${entry.atlas_tile}`)
  }
  return (
    appendJsoncArrayItem(file, '', entry) ??
    (() => {
      throw new Error('Could not add the flipbook entry.')
    })()
  ).source
}
