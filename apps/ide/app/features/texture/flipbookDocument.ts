import { isJsonObject } from '@salplabs/json-source'
import { ARRAY, Edits, NONE, SharedTape, type Tape } from '@salplabs/json-source/tape'
import type { Changes, EditorDocument } from '@salplabs/pegea/document'
import { serializeFlipbookFile, type FlipbookEntry } from '@salplabs/editor-texture/flipbook-file'

/**
 * Small text changes that write fields of a texture's entry in an open file. A field that is
 * `undefined` is removed. All others stay as they are, also unknown ones. The entry may have moved
 * from `entryIndex` since it was read.
 */
export function updateFlipbookEntryChanges(
  document: EditorDocument,
  texture: string,
  entryIndex: number,
  fields: Partial<FlipbookEntry>
): Changes {
  const tape = flipbookTape(document)
  const entry = tape.find(`/${indexOfTexture(tape, texture, entryIndex)}`)
  if (entry === NONE) throw new Error('Flipbook entry index is out of range.')
  const before = tape.value(entry)
  const edits = new Edits(tape)
  edits.writeDifference(entry, before, { ...(isJsonObject(before) ? before : {}), ...fields })
  return edits.finish()
}

/**
 * Small text changes to append one entry to an open `flipbook_textures.json`
 * through its shared tape, and where the entry is. A texture that has an entry already keeps it.
 */
export function appendFlipbookEntryChanges(
  document: EditorDocument,
  entry: FlipbookEntry
): { changes: Changes; entryIndex: number; entry: FlipbookEntry } {
  const { text } = document
  if (!text.length || !text.toString().trim()) {
    return {
      changes: [{ from: 0, to: text.length, insert: text.create(serializeFlipbookFile([entry])) }],
      entryIndex: 0,
      entry
    }
  }
  const tape = flipbookTape(document)
  const existing = indexOfTexture(tape, entry.flipbook_texture, 0)
  if (existing !== NONE) {
    const value = tape.value(tape.find(`/${existing}`)) as FlipbookEntry
    return { changes: [], entryIndex: existing, entry: value }
  }
  const entryIndex = tape.childCount(0)
  const edits = new Edits(tape)
  edits.append(0, null, entry)
  return { changes: edits.finish(), entryIndex, entry }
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
