// The Web APIs Dash plugins use, for QuickJS, which has none of them.

import type { Host, Log } from './host'

type Part = string | ArrayBuffer | ArrayBufferView | MemoryFile

function encode(text: string): Uint8Array {
  const bytes: number[] = []
  for (const char of text) {
    const code = char.codePointAt(0)!
    if (code < 0x80) bytes.push(code)
    else if (code < 0x800) bytes.push(0xc0 | (code >> 6), 0x80 | (code & 63))
    else if (code >= 0xd800 && code < 0xe000) bytes.push(0xef, 0xbf, 0xbd)
    else if (code < 0x10000) {
      bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63))
    } else {
      bytes.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 63),
        0x80 | ((code >> 6) & 63),
        0x80 | (code & 63)
      )
    }
  }
  return Uint8Array.from(bytes)
}

let decode: (bytes: Uint8Array) => string

/** `Blob` and `File`. One text part, the usual case, is never re-encoded. */
class MemoryFile {
  private parts: (string | Uint8Array | MemoryFile)[]
  readonly type: string
  constructor(
    parts: Iterable<Part> = [],
    readonly name: any = '',
    options: { type?: string } = {}
  ) {
    this.parts = Array.from(parts, part => {
      if (typeof part === 'string' || part instanceof MemoryFile) return part
      if (ArrayBuffer.isView(part))
        return new Uint8Array(part.buffer, part.byteOffset, part.byteLength).slice()
      return part instanceof ArrayBuffer ? new Uint8Array(part).slice() : String(part)
    })
    this.type = options.type ?? name?.type ?? ''
  }

  private bytes(): Uint8Array {
    const chunks = this.parts.map(part => {
      if (typeof part === 'string') return encode(part)
      if (part instanceof MemoryFile) return part.bytes()
      return part
    })
    const joined = new Uint8Array(chunks.reduce((length, chunk) => length + chunk.length, 0))
    let offset = 0
    for (const chunk of chunks) {
      joined.set(chunk, offset)
      offset += chunk.length
    }
    return joined
  }

  get size() {
    return this.bytes().length
  }
  async text(): Promise<string> {
    const [part] = this.parts
    const text = this.parts.length === 1 && typeof part === 'string' ? part : decode(this.bytes())
    return text.replace(/^\ufeff/, '')
  }
  async arrayBuffer(): Promise<ArrayBufferLike> {
    return this.bytes().buffer
  }
}

/** The size of a PNG or JPEG, which is all plugins read of an image. */
function imageSize(bytes: Uint8Array): { width: number; height: number } | undefined {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (bytes.length >= 24 && view.getUint32(0) === 0x89504e47 && view.getUint32(12) === 0x49484452) {
    return { width: view.getUint32(16), height: view.getUint32(20) }
  }
  if (bytes.length < 4 || view.getUint16(0) !== 0xffd8) return
  for (let at = 2; at + 9 <= bytes.length && bytes[at] === 0xff; ) {
    const marker = bytes[at + 1]!
    if (marker === 0xff) {
      at++
      continue
    }
    // Start-of-frame markers, without the tables that share their range.
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return { width: view.getUint16(at + 7), height: view.getUint16(at + 5) }
    }
    at += 2 + view.getUint16(at + 2)
  }
}

async function createImageBitmap(file: MemoryFile) {
  const size = imageSize(new Uint8Array(await file.arrayBuffer()))
  if (!size?.width || !size.height) throw new TypeError('the image is not a readable PNG or JPEG')
  return { ...size, close() {} }
}

export function installWebApis(host: Host, log: Log) {
  const randomBytes = host.randomBytes
  if (!randomBytes || !host.decodeText) return
  decode = host.decodeText
  const hex = (bytes: Uint8Array) =>
    Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
  Object.assign(globalThis, {
    self: globalThis,
    console: log,
    File: MemoryFile,
    Blob: MemoryFile,
    TextEncoder: class {
      encode = (text = '') => encode(text)
    },
    TextDecoder: class {
      decode = (bytes: ArrayBuffer | ArrayBufferView = new ArrayBuffer(0)) =>
        decode(
          ArrayBuffer.isView(bytes)
            ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
            : new Uint8Array(bytes)
        ).replace(/^\ufeff/, '')
    },
    crypto: {
      getRandomValues<T extends ArrayBufferView>(array: T): T {
        const view = new Uint8Array(array.buffer, array.byteOffset, array.byteLength)
        view.set(randomBytes(view.length))
        return array
      },
      randomUUID() {
        const bytes = randomBytes(16)
        bytes[6] = (bytes[6]! & 0x0f) | 0x40
        bytes[8] = (bytes[8]! & 0x3f) | 0x80
        return hex(bytes).replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5')
      }
    },
    createImageBitmap
  })
}
