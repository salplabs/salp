import {
  EDITOR_ANSWER_ID,
  EDITOR_ANSWER_KIND,
  EDITOR_BINARY,
  EDITOR_COLORS_HEADER,
  EDITOR_COLORS_WIDE_HEADER,
  EDITOR_COLORS_WORDS,
  EDITOR_COMMAND_COLORS,
  EDITOR_COMMAND_COMPLETION,
  EDITOR_COMMAND_EDIT,
  EDITOR_COMMAND_END_CHARACTER,
  EDITOR_COMMAND_END_LINE,
  EDITOR_COMMAND_HEADER,
  EDITOR_COMMAND_ID,
  EDITOR_COMMAND_KIND,
  EDITOR_COMMAND_START_CHARACTER,
  EDITOR_COMMAND_START_LINE,
  EDITOR_COMMAND_URI_LENGTH,
  EDITOR_MENU,
  EDITOR_MENU_COLUMNS,
  EDITOR_MENU_COUNT,
  EDITOR_MENU_DETAIL_END,
  EDITOR_MENU_DETAIL_START,
  EDITOR_MENU_FLAGS,
  EDITOR_MENU_HANDLE,
  EDITOR_MENU_HEADER,
  EDITOR_MENU_INCOMPLETE,
  EDITOR_MENU_LABEL_END,
  EDITOR_MENU_SHAPE,
  EDITOR_MENU_SHAPES_LENGTH,
  EDITOR_MENU_SORTED
} from '@salplabs/protocol'
import type { CompletionItems, ServerMessage } from '@salplabs/pegea-lsp'

type CompletionItem = NonNullable<ReturnType<CompletionItems['at']>>

// `salp_protocol::editor_wire` describes the messages and has every number of their layout.
// Keep the original request id so normal cancellation and routing still apply.
const encoder = new TextEncoder()
const decoder = new TextDecoder(undefined, { ignoreBOM: true, fatal: true })
const littleEndian = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1
type Position = { line: number; character: number }
type Range = { start: Position; end: Position }

export function editorCommand(
  uri: string,
  range: Range,
  value: number,
  text?: string,
  kind: number = text === undefined ? EDITOR_COMMAND_COLORS : EDITOR_COMMAND_EDIT
): Uint8Array | undefined {
  const { start, end } = range
  const editing = text !== undefined
  if (editing ? (value | 0) !== value : value >>> 0 !== value) return
  if ([start.line, start.character, end.line, end.character].some(n => n >>> 0 !== n)) return
  // Fall back to the regular protocol for broken surrogate pairs.
  if (!uri.isWellFormed?.() || (editing && !text.isWellFormed())) return
  const data = new Uint8Array(EDITOR_COMMAND_HEADER + 3 * (uri.length + (text?.length ?? 0)))
  const fields = new DataView(data.buffer)
  data[0] = EDITOR_BINARY
  data[EDITOR_COMMAND_KIND] = kind
  fields.setUint32(EDITOR_COMMAND_ID, value, true)
  fields.setUint32(EDITOR_COMMAND_START_LINE, start.line, true)
  fields.setUint32(EDITOR_COMMAND_START_CHARACTER, start.character, true)
  fields.setUint32(EDITOR_COMMAND_END_LINE, end.line, true)
  fields.setUint32(EDITOR_COMMAND_END_CHARACTER, end.character, true)
  const length = encoder.encodeInto(uri, data.subarray(EDITOR_COMMAND_HEADER)).written
  fields.setUint32(EDITOR_COMMAND_URI_LENGTH, length, true)
  const at = EDITOR_COMMAND_HEADER + length
  return data.subarray(0, at + (editing ? encoder.encodeInto(text, data.subarray(at)).written : 0))
}

/** Asks for a menu. The end of the range has the kind and the character of the trigger. */
export function completionCommand(
  uri: string,
  position: Position,
  id: number,
  kind = 1,
  character = ''
): Uint8Array | undefined {
  const trigger = { line: kind, character: character.codePointAt(0) ?? 0 }
  return editorCommand(
    uri,
    { start: position, end: trigger },
    id,
    undefined,
    EDITOR_COMMAND_COMPLETION
  )
}

/** Reads an answer that is not JSON. */
export function binaryAnswer(bytes: Uint8Array): ServerMessage {
  return bytes[EDITOR_ANSWER_KIND] === EDITOR_MENU ? completionAnswer(bytes) : tokenAnswer(bytes)
}

/** Little endian words, without a copy where they are aligned. */
function wordsOf(
  bytes: Uint8Array,
  from: number,
  count: number,
  width: 2 | 4
): Uint16Array | Uint32Array {
  const Words = width === 2 ? Uint16Array : Uint32Array
  const offset = bytes.byteOffset + from
  if (littleEndian && offset % width === 0)
    return new Words(bytes.buffer as ArrayBuffer, offset, count)
  const words = new Words(count)
  if (littleEndian) new Uint8Array(words.buffer).set(bytes.subarray(from, from + count * width))
  else {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    for (let i = 0; i < count; i++)
      words[i] =
        width === 2 ? view.getUint16(from + i * 2, true) : view.getUint32(from + i * 4, true)
  }
  return words
}

/** A range answer is a flat array of integers. Its kind is how many bytes each of them has. */
export function tokenAnswer(bytes: Uint8Array): ServerMessage {
  const width = bytes[EDITOR_ANSWER_KIND]
  const header = width === 4 ? EDITOR_COLORS_WIDE_HEADER : EDITOR_COLORS_HEADER
  if (
    bytes[0] !== EDITOR_BINARY ||
    bytes.length < header ||
    (width !== 1 && width !== 2 && width !== 4) ||
    (bytes.length - header) % (EDITOR_COLORS_WORDS * width)
  )
    throw new Error('Invalid semantic token buffer')
  const id = new DataView(bytes.buffer, bytes.byteOffset).getUint32(EDITOR_ANSWER_ID, true)
  const count = (bytes.length - header) / width
  const data = width === 1 ? bytes.subarray(header) : wordsOf(bytes, header, count, width)
  return { id, result: { data } }
}

/** Text before and after a label, or all of the text if the label is not in it. */
type Around = readonly [before: string, after: string | null]
interface Shape {
  readonly item: CompletionItem
  readonly text?: Around
  readonly filter?: Around
}
const around = ([before, after]: Around, label: string) =>
  after === null ? before : before + label + after

/** Reads a menu. Every place in it is checked here, so that its items can be made later. */
export function completionAnswer(bytes: Uint8Array): ServerMessage {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const isMenu =
    bytes.length >= EDITOR_MENU_HEADER &&
    bytes[0] === EDITOR_BINARY &&
    bytes[EDITOR_ANSWER_KIND] === EDITOR_MENU
  const count = isMenu ? view.getUint32(EDITOR_MENU_COUNT, true) : 0
  const shapesAt = EDITOR_MENU_HEADER + 4 * EDITOR_MENU_COLUMNS * count
  const textAt = isMenu ? shapesAt + view.getUint32(EDITOR_MENU_SHAPES_LENGTH, true) : Infinity
  if (textAt > bytes.length) throw invalidMenu()
  const columns = wordsOf(bytes, EDITOR_MENU_HEADER, EDITOR_MENU_COLUMNS * count, 4)
  const shapes = JSON.parse(decoder.decode(bytes.subarray(shapesAt, textAt))) as Shape[]
  const text = decoder.decode(bytes.subarray(textAt))
  const labelEnds = EDITOR_MENU_LABEL_END * count
  const detailStarts = EDITOR_MENU_DETAIL_START * count
  const detailEnds = EDITOR_MENU_DETAIL_END * count
  const detailsAt = count && columns[labelEnds + count - 1]!
  const labels = new Array<string>(count)
  let end = 0
  let detailsEnd = 0
  for (let index = 0; index < count; index++) {
    const start = end
    end = columns[labelEnds + index]!
    const detailEnd = columns[detailEnds + index]!
    if (detailEnd > detailsEnd) detailsEnd = detailEnd
    if (
      start > end ||
      columns[detailStarts + index]! > detailEnd ||
      !(columns[EDITOR_MENU_SHAPE * count + index]! < shapes.length)
    )
      throw invalidMenu()
    labels[index] = text.slice(start, end)
  }
  // The last detail is also the last text.
  if (detailsAt + detailsEnd !== text.length) throw invalidMenu()
  const details = text.slice(detailsAt)
  const handle =
    view.getUint32(EDITOR_MENU_HANDLE, true) +
    view.getUint32(EDITOR_MENU_HANDLE + 4, true) * 2 ** 32
  const flags = bytes[EDITOR_MENU_FLAGS]!
  const shapeOf = (index: number) => shapes[columns[EDITOR_MENU_SHAPE * count + index]!]!
  const names =
    shapes.some(({ filter }) => filter) &&
    labels.map((label, index) => {
      const { filter } = shapeOf(index)
      return filter ? around(filter, label) : label
    })
  // Only the items that someone looks at are made.
  const items: CompletionItems = {
    length: count,
    labels,
    names: names || undefined,
    isSorted: !!(flags & EDITOR_MENU_SORTED),
    shapeAt: index => shapeOf(index).item,
    at(index) {
      const label = labels[index]
      if (label === undefined) return undefined
      const { item: shape, text: inserted, filter } = shapeOf(index)
      const item: CompletionItem = { ...shape, label, data: { $salp: [handle, index] } }
      const detail = details.slice(columns[detailStarts + index], columns[detailEnds + index])
      if (detail) item.detail = detail
      if (filter) item.filterText = around(filter, label)
      if (inserted) {
        const newText = around(inserted, label)
        if (item.textEdit) item.textEdit = { ...item.textEdit, newText }
        else item.insertText = newText
      }
      return item
    }
  }
  return {
    id: view.getUint32(EDITOR_ANSWER_ID, true),
    result: { isIncomplete: !!(flags & EDITOR_MENU_INCOMPLETE), items }
  }
}

const invalidMenu = () => new Error('Invalid completion buffer')

export type LspMessageBatch = {
  messages: (string | ServerMessage)[]
  pending: boolean
}

export function decodeBatch(batch: { messages: Uint8Array[]; pending: boolean }): LspMessageBatch {
  return {
    messages: batch.messages.map(message =>
      message[0] === EDITOR_BINARY ? binaryAnswer(message) : decoder.decode(message)
    ),
    pending: batch.pending
  }
}
