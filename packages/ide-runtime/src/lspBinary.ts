import type { CompletionItems, ServerMessage } from '@salpland/pegea-lsp'

type CompletionItem = NonNullable<ReturnType<CompletionItems['at']>>

// Language protocol 74, and 75 for completion. 0xff cannot begin UTF-8 JSON. Words are little endian.
// Keep the original request id so normal cancellation and routing still apply.
const encoder = new TextEncoder()
const decoder = new TextDecoder(undefined, { ignoreBOM: true })
const littleEndian = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1
type Position = { line: number; character: number }
type Range = { start: Position; end: Position }

export function editorCommand(
  uri: string,
  range: Range,
  value: number,
  text?: string,
  kind = text === undefined ? 2 : 1
): Uint8Array | undefined {
  const { start, end } = range
  const editing = text !== undefined
  if (editing ? (value | 0) !== value : value >>> 0 !== value) return
  if ([start.line, start.character, end.line, end.character].some(n => n >>> 0 !== n)) return
  // Fall back to the regular protocol for broken surrogate pairs.
  if (!uri.isWellFormed?.() || (editing && !text.isWellFormed())) return
  const data = new Uint8Array(26 + 3 * (uri.length + (text?.length ?? 0)))
  const fields = new DataView(data.buffer)
  data[0] = 255
  data[1] = kind
  fields.setUint32(2, value, true)
  fields.setUint32(6, start.line, true)
  fields.setUint32(10, start.character, true)
  fields.setUint32(14, end.line, true)
  fields.setUint32(18, end.character, true)
  const length = encoder.encodeInto(uri, data.subarray(26)).written
  fields.setUint32(22, length, true)
  const at = 26 + length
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
  return editorCommand(uri, { start: position, end: trigger }, id, undefined, 3)
}

/** Reads an answer that is not JSON. */
export function binaryAnswer(bytes: Uint8Array): ServerMessage {
  return bytes[1] === 3 ? completionAnswer(bytes) : tokenAnswer(bytes)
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

/** A range answer is a flat array of five integers per token. */
export function tokenAnswer(bytes: Uint8Array): ServerMessage {
  const width = bytes[1]
  const header = width === 4 ? 8 : 6
  if (
    bytes[0] !== 255 ||
    bytes.length < header ||
    (width !== 1 && width !== 2 && width !== 4) ||
    (bytes.length - header) % (5 * width)
  )
    throw new Error('Invalid semantic token buffer')
  const id = new DataView(bytes.buffer, bytes.byteOffset).getUint32(2, true)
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

/** The layout is in `crates/lsp/src/handlers/completion/packed.rs`. */
export function completionAnswer(bytes: Uint8Array): ServerMessage {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const isMenu = bytes.length >= 24 && bytes[0] === 255 && bytes[1] === 3
  const count = isMenu ? view.getUint32(16, true) : 0
  const shapesAt = 24 + 16 * count
  const textAt = isMenu ? shapesAt + view.getUint32(20, true) : Infinity
  if (textAt > bytes.length) throw new Error('Invalid completion buffer')
  const columns = wordsOf(bytes, 24, 4 * count, 4)
  const shapes = JSON.parse(decoder.decode(bytes.subarray(shapesAt, textAt))) as Shape[]
  const text = decoder.decode(bytes.subarray(textAt))
  const labels = new Array<string>(count)
  let end = 0
  for (let index = 0; index < count; index++)
    labels[index] = text.slice(end, (end = columns[count + index]!))
  const details = text.slice(end)
  const handle = view.getUint32(8, true) + view.getUint32(12, true) * 2 ** 32
  const flags = bytes[6]!
  const shapeOf = (index: number) => shapes[columns[index]!]!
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
    isSorted: !!(flags & 2),
    shapeAt: index => shapeOf(index).item,
    at(index) {
      const label = labels[index]
      if (label === undefined) return undefined
      const { item: shape, text: inserted, filter } = shapeOf(index)
      const item: CompletionItem = { ...shape, label, data: { $salp: [handle, index] } }
      const detail = details.slice(columns[2 * count + index], columns[3 * count + index])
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
  return { id: view.getUint32(2, true), result: { isIncomplete: !!(flags & 1), items } }
}

export type LspMessageBatch = {
  messages: (string | ServerMessage)[]
  pending: boolean
}

export function decodeBatch(batch: { messages: Uint8Array[]; pending: boolean }): LspMessageBatch {
  return {
    messages: batch.messages.map(message =>
      message[0] === 255 ? binaryAnswer(message) : decoder.decode(message)
    ),
    pending: batch.pending
  }
}
