/** Efficient base64 helpers for large binary payloads (chunked fromCharCode). */

const BASE64_CHUNK = 0x8000

export function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let offset = 0; offset < binary.length; offset += BASE64_CHUNK) {
    const end = Math.min(offset + BASE64_CHUNK, binary.length)
    for (let index = offset; index < end; index += 1) {
      bytes[index] = binary.charCodeAt(index)
    }
  }
  return bytes
}
