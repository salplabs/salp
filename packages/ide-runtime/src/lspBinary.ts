import type { ServerMessage } from '@salpland/pegea-lsp'

// Language protocol 74. 0xff cannot begin UTF-8 JSON. Words are little endian.
// Keep the original request id so normal cancellation and routing still apply.
const encoder = new TextEncoder()
const littleEndian = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1
type Position = { line: number; character: number }
type Range = { start: Position; end: Position }

export function editorCommand(
  uri: string,
  range: Range,
  value: number,
  text?: string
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
  data[1] = editing ? 1 : 2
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
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const id = view.getUint32(2, true)
  const offset = bytes.byteOffset + header
  const count = (bytes.length - header) / width
  if (width === 1) return { id, result: { data: bytes.subarray(header) } }
  const Words = width === 2 ? Uint16Array : Uint32Array
  if (littleEndian && offset % width === 0)
    return {
      id,
      result: {
        data:
          width === 2
            ? new Uint16Array(bytes.buffer, offset, count)
            : new Uint32Array(bytes.buffer, offset, count)
      }
    }
  const data = new Words(count)
  if (littleEndian) new Uint8Array(data.buffer).set(bytes.subarray(header))
  else
    for (let i = 0; i < count; i++)
      data[i] =
        width === 2 ? view.getUint16(header + i * 2, true) : view.getUint32(header + i * 4, true)
  return { id, result: { data } }
}
