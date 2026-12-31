import { Jsonc, appendJsoncArrayItem, jsoncNodeValue } from '@salplabs/json-source'
import {
  normalizeTexturePath,
  serializeFlipbookFile,
  type FlipbookEntry
} from '@salplabs/editor-texture/flipbook-file'
import type { NormalizedTextureCreateInput } from '~/shared/assets/textureCreation'
import { updateFlipbookEntry } from './flipbookDocument'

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

/** The source of a flipbook file with an entry for a texture that has none yet. */
export function appendFlipbookTextureSource(source: string | null, entry: FlipbookEntry): string {
  if (source == null) return serializeFlipbookFile([entry])
  const file = new Jsonc(source)
  const entries = entriesOf(file)
  if (entryIndexOf(entries, entry) >= 0)
    throw new Error(`Flipbook entry already exists: ${entry.flipbook_texture}`)
  if (
    typeof entry.atlas_tile === 'string' &&
    entries.some(value => isRecord(value) && value.atlas_tile === entry.atlas_tile)
  ) {
    throw new Error(`Flipbook atlas tile already exists: ${entry.atlas_tile}`)
  }
  return append(file, entry)
}

/** The same for a texture that can have an entry, which then takes the fields of the given one. */
export function setFlipbookTextureSource(source: string | null, entry: FlipbookEntry): string {
  if (!source) return serializeFlipbookFile([entry])
  const file = new Jsonc(source)
  const index = entryIndexOf(entriesOf(file), entry)
  if (index < 0) return append(file, entry)
  const updated = file.change((_, edits) => {
    updateFlipbookEntry(edits, index, entry)
    return true
  })
  return updated!.source
}

function append(file: Jsonc, entry: FlipbookEntry): string {
  const appended = appendJsoncArrayItem(file, '', entry)
  if (!appended) throw new Error('Could not add the flipbook entry.')
  return appended.source
}

function entriesOf(file: Jsonc): unknown[] {
  const entries = jsoncNodeValue(file, '')
  if (entries === undefined) throw new Error('Invalid flipbook_textures.json.')
  if (!Array.isArray(entries)) throw new Error('flipbook_textures.json must contain an array.')
  return entries
}

/** Where the entry for the same texture is, or -1. */
function entryIndexOf(entries: readonly unknown[], { flipbook_texture }: FlipbookEntry): number {
  const path = normalizeTexturePath(flipbook_texture)
  return entries.findIndex(
    value =>
      isRecord(value) &&
      typeof value.flipbook_texture === 'string' &&
      normalizeTexturePath(value.flipbook_texture) === path
  )
}
