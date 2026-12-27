/** Small generated banks for parser and player tests; no game assets. */
export function makeFsb(
  options: {
    codec?: number
    channels?: number
    frequencyIndex?: number
    version?: number
    flags?: number
    samples?: {
      data: Uint8Array
      frames: number
      name: string
      metadata?: { type: number; data: Uint8Array }[]
    }[]
  } = {}
): Uint8Array<ArrayBuffer> {
  const samples = options.samples ?? [
    { data: new Uint8Array([0, 128, 255]), frames: 3, name: 'test' }
  ]
  const headerSize = options.version === 0 ? 64 : 60
  const headersSize = samples.reduce(
    (sum, sample) =>
      sum + 8 + (sample.metadata ?? []).reduce((size, chunk) => size + 4 + chunk.data.length, 0),
    0
  )
  const names = samples.map(sample => new TextEncoder().encode(`${sample.name}\0`))
  const namesSize = samples.length * 4 + names.reduce((sum, name) => sum + name.length, 0)
  const offsets: number[] = []
  let dataSize = 0
  for (const sample of samples) {
    dataSize = Math.ceil(dataSize / 32) * 32
    offsets.push(dataSize)
    dataSize += sample.data.length
  }
  const bytes = new Uint8Array(headerSize + headersSize + namesSize + dataSize)
  bytes.set(new TextEncoder().encode('FSB5'))
  const view = new DataView(bytes.buffer)
  ;[
    options.version ?? 1,
    samples.length,
    headersSize,
    namesSize,
    dataSize,
    options.codec ?? 1
  ].forEach((value, index) => view.setUint32(4 + index * 4, value, true))
  view.setUint32(32, options.flags ?? 0, true)
  let headerCursor = headerSize
  let nameCursor = samples.length * 4
  samples.forEach((sample, index) => {
    const chunks = sample.metadata ?? []
    const channelIndex = [1, 2, 6, 8].indexOf(options.channels ?? 1)
    view.setBigUint64(
      headerCursor,
      (BigInt(sample.frames) << 34n) |
        (BigInt(offsets[index]! / 32) << 7n) |
        (BigInt(channelIndex) << 5n) |
        (BigInt(options.frequencyIndex ?? 8) << 1n) |
        (chunks.length ? 1n : 0n),
      true
    )
    headerCursor += 8
    chunks.forEach((chunk, chunkIndex) => {
      view.setUint32(
        headerCursor,
        (chunk.type << 25) | (chunk.data.length << 1) | (chunkIndex < chunks.length - 1 ? 1 : 0),
        true
      )
      headerCursor += 4
      bytes.set(chunk.data, headerCursor)
      headerCursor += chunk.data.length
    })
    view.setUint32(headerSize + headersSize + index * 4, nameCursor, true)
    bytes.set(names[index]!, headerSize + headersSize + nameCursor)
    nameCursor += names[index]!.length
    bytes.set(sample.data, headerSize + headersSize + namesSize + offsets[index]!)
  })
  return bytes
}
