// Production frame codec. Node Buffers define their own toJSON, which would shadow
// the codec's Uint8Array blob hook, so requests pass plain views over their bytes.
import { decodeFrame, encodeFrame as encode } from '../../../protocol/src/frame.ts'

const plain = value =>
  Buffer.isBuffer(value)
    ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
    : Array.isArray(value)
      ? value.map(plain)
      : value && typeof value === 'object' && !ArrayBuffer.isView(value)
        ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, plain(item)]))
        : value

export const encodeFrame = value => encode(plain(value))
export { decodeFrame }

// LSP traffic travels as one UTF-8 JSON blob per message.
export const lspMessage = value => new TextEncoder().encode(JSON.stringify(value))
export const lspValue = bytes => JSON.parse(new TextDecoder().decode(bytes))
