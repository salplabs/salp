import { isJsonObject } from '@salpland/json-source'
import { ARRAY, Edits, NONE, SharedTape } from '@salpland/json-source/tape'
import type { Changes, EditorDocument } from '@salpland/pegea/document'
import { serializeFlipbookFile, type FlipbookEntry } from '@salpland/editor-texture/flipbook-file'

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
 * Small text changes to update one entry in an open `flipbook_textures.json`
 * through its shared tape, preserving comments, formatting and unknown metadata.
 */
export function updateFlipbookEntryChanges(
  document: EditorDocument,
  entryIndex: number,
  nextEntry: FlipbookEntry
): Changes {
  const tape = SharedTape.tapeOf(document)
  if (tape.isBroken || !tape.count || tape.kind(0) !== ARRAY)
    throw new Error('flipbook_textures.json must be a JSON array.')
  let target = NONE
  let index = 0
  for (let at = 1; at < tape.after(0); at = tape.after(at), index++) {
    if (index === entryIndex) {
      target = at
      break
    }
  }
  if (target === NONE) throw new Error('Flipbook entry index is out of range.')
  const before = tape.value(target)
  const after: Record<string, unknown> = { ...(isJsonObject(before) ? before : {}) }
  for (const key of FLIPBOOK_FIELDS) after[key] = nextEntry[key]
  const edits = new Edits(tape)
  edits.writeDifference(target, before, after)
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
  const tape = SharedTape.tapeOf(document)
  if (tape.isBroken || !tape.count || tape.kind(0) !== ARRAY)
    throw new Error('flipbook_textures.json must be a JSON array.')
  const entryIndex = tape.childCount(0)
  const edits = new Edits(tape)
  edits.append(0, null, entry)
  return { changes: edits.finish(), entryIndex }
}
