import { isJsonObject } from '@salplabs/json-source'
import { ARRAY, Edits, NONE, SharedTape, type Lines, type Tape } from '@salplabs/json-source/tape'
import type { Changes, EditorDocument } from '@salplabs/pegea/document'
import { serializeFlipbookFile, type FlipbookEntry } from '@salplabs/editor-texture/flipbook-file'

const FLIPBOOK_FIELDS = [
  'flipbook_texture',
  'atlas_tile',
  'atlas_index',
  'atlas_tile_variant',
  'ticks_per_frame',
  'frames',
  'replicate',
  'blend_frames'
] as const

/**
 * Writes fields of one entry of a `flipbook_textures.json`, open or not. One that is `undefined`
 * goes away. All others stay, also those that Salp doesn't know, with comments and formatting.
 */
export function updateFlipbookEntry<T extends Lines>(
  edits: Edits<T>,
  entryIndex: number,
  fields: Partial<FlipbookEntry>
): void {
  const { tape } = edits
  const entry = tape.find(`/${entryIndex}`)
  if (entry === NONE) throw new Error('Flipbook entry index is out of range.')
  const before = tape.value(entry)
  edits.writeDifference(entry, before, { ...(isJsonObject(before) ? before : {}), ...fields })
}

/**
 * Small text changes to make an entry of an open file the given one. The entry may have moved from
 * `entryIndex` since it was read, but it still names the same texture.
 */
export function updateFlipbookEntryChanges(
  document: EditorDocument,
  entryIndex: number,
  nextEntry: FlipbookEntry
): Changes {
  const tape = flipbookTape(document)
  const edits = new Edits(tape)
  updateFlipbookEntry(
    edits,
    indexOfTexture(tape, nextEntry.flipbook_texture, entryIndex),
    Object.fromEntries(FLIPBOOK_FIELDS.map(field => [field, nextEntry[field]]))
  )
  return edits.finish()
}

/**
 * Small text changes to append one entry to an open `flipbook_textures.json`
 * through its shared tape, plus the new entry's array index.
 */
export function appendFlipbookEntryChanges(
  document: EditorDocument,
  entry: FlipbookEntry
): { changes: Changes; entryIndex: number } {
  const { text } = document
  if (!text.length || !text.toString().trim()) {
    return {
      changes: [{ from: 0, to: text.length, insert: text.create(serializeFlipbookFile([entry])) }],
      entryIndex: 0
    }
  }
  const tape = flipbookTape(document)
  const entryIndex = tape.childCount(0)
  const edits = new Edits(tape)
  edits.append(0, null, entry)
  return { changes: edits.finish(), entryIndex }
}

/** Where the entry of a texture is: at `expected`, or else the first one that names it, or -1. */
function indexOfTexture(tape: Tape, texture: string, expected: number): number {
  let first = NONE
  let index = 0
  for (let entry = 1; entry < tape.after(0); entry = tape.after(entry), index++) {
    const name = tape.named(entry, 'flipbook_texture')
    if (name === NONE || tape.value(name) !== texture) continue
    if (index === expected) return index
    if (first === NONE) first = index
  }
  return first
}

function flipbookTape(document: EditorDocument) {
  const tape = SharedTape.tapeOf(document)
  if (tape.isBroken || !tape.count || tape.kind(0) !== ARRAY)
    throw new Error('flipbook_textures.json must be a JSON array.')
  return tape
}
