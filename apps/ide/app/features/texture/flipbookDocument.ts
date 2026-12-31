import { jsonEquals } from '@salpland/json-source/jsonEquals'
import { ARRAY, NONE, OBJECT, SharedTape, TapeEditor } from '@salpland/json-source/tape'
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
  const shared = SharedTape.of(document)
  shared.catchUp()
  const { tape } = shared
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
  const editor = new TapeEditor(tape)
  if (tape.kind(target) !== OBJECT) {
    editor.replace(target, nextEntry)
    return editor.finish()
  }
  for (const key of FLIPBOOK_FIELDS) {
    const value = nextEntry[key]
    const child = tape.named(target, key)
    if (value === undefined) {
      if (child !== NONE) editor.remove(child)
    } else if (child !== NONE) {
      if (!jsonEquals(tape.value(child), value)) editor.replace(child, value)
    } else {
      editor.append(target, key, value)
    }
  }
  return editor.finish()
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
  const shared = SharedTape.of(document)
  shared.catchUp()
  const { tape } = shared
  if (tape.isBroken || !tape.count || tape.kind(0) !== ARRAY)
    throw new Error('flipbook_textures.json must be a JSON array.')
  const entryIndex = tape.childCount(0)
  const editor = new TapeEditor(tape)
  editor.append(0, null, entry)
  return { changes: editor.finish(), entryIndex }
}
