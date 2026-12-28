/**
 * Binary service frames, mirroring `salp_protocol::frame`:
 *
 *     u32 LE json length | JSON | u32 LE blob count | count × u32 LE length | blobs
 *
 * Each blob starts at a multiple of `BLOB_ALIGN` from the frame start, so
 * typed-array views over its bytes need no copy.
 * `Uint8Array` values travel as blobs beside the JSON, referenced in it as
 * `{"$salp:blob": index}`, so bytes are never base64-encoded or escaped.
 */

export const BLOB_KEY = '$salp:blob'
export const BLOB_ALIGN = 8

const encoder = new TextEncoder()
const decoder = new TextDecoder()
const HEADER = 4

type BlobRef = { [BLOB_KEY]: number }

/**
 * Encode a protocol value; `Uint8Array` fields become frame blobs. The frame
 * owns exactly its buffer, so callers can transfer `frame.buffer` as is.
 */
export function encodeFrame(value: unknown): Uint8Array {
  const blobs: Uint8Array[] = []
  const json = stringifyWithBlobs(value, blobs)
  // Most JSON is ASCII: then its UTF-8 length is its string length and the
  // JSON is encoded straight into a buffer of the exact frame size.
  let frame = new Uint8Array(frameSize(json.length, blobs))
  let jsonLength = json.length
  if (encoder.encodeInto(json, frame.subarray(HEADER, HEADER + jsonLength)).read < json.length) {
    const bytes = encoder.encode(json)
    jsonLength = bytes.byteLength
    frame = new Uint8Array(frameSize(jsonLength, blobs))
    frame.set(bytes, HEADER)
  }
  const view = new DataView(frame.buffer)
  view.setUint32(0, jsonLength, true)
  let offset = HEADER + jsonLength
  view.setUint32(offset, blobs.length, true)
  offset += 4
  for (const blob of blobs) {
    view.setUint32(offset, blob.byteLength, true)
    offset += 4
  }
  for (const blob of blobs) {
    offset = aligned(offset)
    frame.set(blob, offset)
    offset += blob.byteLength
  }
  return frame
}

function frameSize(jsonLength: number, blobs: readonly Uint8Array[]): number {
  let offset = HEADER + jsonLength + 4 + 4 * blobs.length
  for (const blob of blobs) offset = aligned(offset) + blob.byteLength
  return offset
}

/**
 * Decode a frame. Blob fields become `Uint8Array` views into `frame`, so no
 * bytes are copied; copy one before handing its buffer to another owner.
 */
export function decodeFrame<T>(frame: Uint8Array): T {
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength)
  const jsonLength = readLength(view, 0)
  const tableAt = HEADER + jsonLength
  const count = readLength(view, tableAt)
  let offset = tableAt + 4 + 4 * count
  const blobs: Uint8Array[] = []
  for (let index = 0; index < count; index++) {
    const length = readLength(view, tableAt + 4 + 4 * index)
    offset = aligned(offset)
    if (offset + length > frame.byteLength) throw new Error('truncated frame')
    blobs.push(frame.subarray(offset, offset + length))
    offset += length
  }
  if (offset !== frame.byteLength) throw new Error('frame has trailing bytes')
  const json = decoder.decode(frame.subarray(HEADER, tableAt))
  // The reviver visits every value, so pay for it only when blobs exist.
  if (count === 0) return JSON.parse(json) as T
  return JSON.parse(json, (_key, value: unknown) => {
    if (!isBlobRef(value)) return value
    const blob = blobs[value[BLOB_KEY]]
    if (!blob) throw new Error(`frame has no blob ${value[BLOB_KEY]}`)
    return blob
  }) as T
}

function aligned(offset: number): number {
  return Math.ceil(offset / BLOB_ALIGN) * BLOB_ALIGN
}

function readLength(view: DataView, offset: number): number {
  if (offset + 4 > view.byteLength) throw new Error('truncated frame')
  return view.getUint32(offset, true)
}

function isBlobRef(value: unknown): value is BlobRef {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const keys = Object.keys(value)
  return (
    keys.length === 1 && keys[0] === BLOB_KEY && typeof (value as BlobRef)[BLOB_KEY] === 'number'
  )
}

/**
 * `JSON.stringify` with typed arrays as blob references. A replacer would run for every value, so
 * only the few values with bytes get one. A `toJSON` on the prototype instead, even for a moment,
 * makes the engine forget what it knows about typed arrays, which slows down everyone's.
 */
function stringifyWithBlobs(value: unknown, blobs: Uint8Array[]): string {
  if (!hasBytes(value)) return JSON.stringify(value) ?? 'null'
  return JSON.stringify(value, (_key, item: unknown) =>
    item instanceof Uint8Array ? { [BLOB_KEY]: blobs.push(item) - 1 } : item
  )
}

function hasBytes(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false
  if (value instanceof Uint8Array) return true
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index++) if (hasBytes(value[index])) return true
    return false
  }
  for (const key in value) if (hasBytes((value as Record<string, unknown>)[key])) return true
  return false
}
