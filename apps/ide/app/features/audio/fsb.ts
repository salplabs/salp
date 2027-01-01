/**
 * FSB5 layout and FADPCM decoding adapted from vgmstream (ISC).
 * Reference: f7f764155b227f683adbab25402fe8f2be0b2ec2, src/meta/fsb5.c
 * and src/coding/fadpcm_decoder.c. See public/licenses/vgmstream.txt (shipped with the app).
 *
 * Preview only: source files are never rewritten. Vorbis in FSB is not an Ogg
 * stream: it needs external setup codebooks and cannot use native Ogg playback.
 */

const FREQUENCIES = [4000, 8000, 11000, 11025, 16000, 22050, 24000, 32000, 44100, 48000, 96000]
const CHANNELS = [1, 2, 6, 8]
const CODECS = [
  'None',
  'PCM8',
  'PCM16',
  'PCM24',
  'PCM32',
  'PCM float',
  'GCADPCM',
  'IMA ADPCM',
  'VAG',
  'HEVAG',
  'XMA',
  'MPEG',
  'CELT',
  'ATRAC9',
  'XWMA',
  'Vorbis',
  'FADPCM',
  'Opus'
]
const FADPCM_COEFFICIENTS = [
  [0, 0],
  [60, 0],
  [122, 60],
  [115, 52],
  [98, 55],
  [0, 0],
  [0, 0]
] as const
const MAX_PREVIEW_BYTES = 64 * 1024 * 1024

interface FsbSample {
  readonly name: string
  readonly sampleRate: number
  readonly channels: number
  /** Frames per channel, excluding block padding and predictor histories. */
  readonly frames: number
  readonly dataOffset: number
  readonly dataLength: number
}

export interface FsbBank {
  readonly codec: number
  readonly codecName: string
  readonly flags: number
  readonly samples: readonly FsbSample[]
  readonly bytes: Uint8Array
}

function requireRange(offset: number, size: number, end: number): void {
  if (offset < 0 || size < 0 || offset + size > end)
    throw new Error('The FSB file is truncated or has invalid section offsets.')
}

/** Parse only headers; samples are decoded individually when selected. */
export function parseFsb(bytes: Uint8Array): FsbBank {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (bytes.length < 4 || new TextDecoder().decode(bytes.subarray(0, 4)) !== 'FSB5') {
    throw new Error('Unsupported sound bank. Preview supports FSB5 files with PCM or FADPCM audio.')
  }
  requireRange(0, 0x3c, bytes.length)
  const version = view.getUint32(4, true)
  if (version !== 0 && version !== 1) throw new Error(`Unsupported FSB5 version ${version}.`)
  const headerSize = version === 0 ? 0x40 : 0x3c
  const count = view.getUint32(8, true)
  const sampleHeadersSize = view.getUint32(12, true)
  const namesSize = view.getUint32(16, true)
  const dataSize = view.getUint32(20, true)
  const codec = view.getUint32(24, true)
  const flags = version === 1 ? view.getUint32(32, true) : 0
  const headersEnd = headerSize + sampleHeadersSize
  const dataStart = headersEnd + namesSize
  requireRange(headerSize, sampleHeadersSize + namesSize + dataSize, bytes.length)
  if (!count || count > 4096 || count > Math.floor(sampleHeadersSize / 8))
    throw new Error('The FSB sample count is invalid.')
  if (namesSize && namesSize < count * 4) throw new Error('The FSB name table is invalid.')

  let cursor = headerSize
  const samples: FsbSample[] = []
  for (let index = 0; index < count; index++) {
    requireRange(cursor, 8, headersEnd)
    const mode = view.getBigUint64(cursor, true)
    cursor += 8
    let sampleRate = FREQUENCIES[Number((mode >> 1n) & 15n)]
    let channels = CHANNELS[Number((mode >> 5n) & 3n)]!
    const dataOffset = Number((mode >> 7n) & 0x7ffffffn) * 32
    const frames = Number(mode >> 34n)
    let more = Boolean(mode & 1n)
    while (more) {
      requireRange(cursor, 4, headersEnd)
      const chunk = view.getUint32(cursor, true)
      cursor += 4
      const size = (chunk >>> 1) & 0xffffff
      const type = chunk >>> 25
      requireRange(cursor, size, headersEnd)
      if (type === 1) {
        if (size !== 1) throw new Error('The FSB channel metadata is invalid.')
        channels = view.getUint8(cursor)
      } else if (type === 2) {
        if (size !== 4) throw new Error('The FSB sample-rate metadata is invalid.')
        sampleRate = view.getUint32(cursor, true)
      }
      cursor += size
      more = Boolean(chunk & 1)
    }
    if (!sampleRate || sampleRate > 384000 || !channels || channels > 32 || !frames) {
      throw new Error('The FSB sample has invalid audio metadata.')
    }
    if (
      dataOffset >= dataSize ||
      (index > 0 && dataOffset <= samples[index - 1]!.dataOffset - dataStart)
    ) {
      throw new Error('The FSB sample data offsets are invalid.')
    }
    let name = `Sample ${index + 1}`
    if (namesSize) {
      const relativeName = view.getUint32(headersEnd + index * 4, true)
      if (relativeName < count * 4 || relativeName >= namesSize)
        throw new Error('The FSB sample name offset is invalid.')
      const nameStart = headersEnd + relativeName
      let nameEnd = nameStart
      while (nameEnd < Math.min(dataStart, nameStart + 1024) && bytes[nameEnd] !== 0) nameEnd++
      if (nameEnd === dataStart) throw new Error('The FSB sample name is unterminated.')
      name =
        (new TextDecoder().decode(bytes.subarray(nameStart, nameEnd)) || name) +
        (bytes[nameEnd] === 0 ? '' : '…')
    }
    samples.push({
      name,
      sampleRate,
      channels,
      frames,
      dataOffset: dataStart + dataOffset,
      dataLength: 0
    })
  }
  return {
    codec,
    codecName: CODECS[codec] ?? `codec ${codec}`,
    flags,
    bytes,
    samples: samples.map((sample, index) => ({
      ...sample,
      dataLength: (samples[index + 1]?.dataOffset ?? dataStart + dataSize) - sample.dataOffset
    }))
  }
}

/** Convert one supported subsound to a browser-playable, interleaved PCM16 WAV. */
export function decodeFsbSample(bank: FsbBank, index = 0): Uint8Array<ArrayBuffer> {
  const sample = bank.samples[index]
  if (!sample) throw new Error('The selected FSB sample does not exist.')
  if (!(bank.codec >= 1 && bank.codec <= 5) && bank.codec !== 16) {
    throw new Error(
      `FSB5 ${bank.codecName} audio is not supported yet. Preview supports PCM and FADPCM; convert this sound to OGG or WAV to preview it.`
    )
  }
  if (sample.channels > 2)
    throw new Error('FSB preview currently supports mono and stereo samples.')
  if (bank.flags !== 0 && !(bank.codec === 2 && bank.flags === 1)) {
    throw new Error('This FSB storage layout is not supported for preview.')
  }
  const dataLength = sample.frames * sample.channels * 2
  if (dataLength + 44 > MAX_PREVIEW_BYTES)
    throw new Error('This FSB sample is too large to preview (64 MiB decoded limit).')
  const input = new DataView(
    bank.bytes.buffer,
    bank.bytes.byteOffset + sample.dataOffset,
    sample.dataLength
  )
  const width = bank.codec === 16 ? 0 : [0, 1, 2, 3, 4, 4][bank.codec]!
  const required =
    bank.codec === 16
      ? Math.ceil(sample.frames / 256) * 140 * sample.channels
      : sample.frames * sample.channels * width
  if (required > input.byteLength) throw new Error('The FSB sample audio data is truncated.')

  const bytes = new Uint8Array(44 + dataLength)
  const output = new DataView(bytes.buffer)
  const writeTag = (offset: number, value: string) =>
    [...value].forEach((char, index) => output.setUint8(offset + index, char.charCodeAt(0)))
  writeTag(0, 'RIFF')
  output.setUint32(4, bytes.length - 8, true)
  writeTag(8, 'WAVEfmt ')
  output.setUint32(16, 16, true)
  output.setUint16(20, 1, true)
  output.setUint16(22, sample.channels, true)
  output.setUint32(24, sample.sampleRate, true)
  output.setUint32(28, sample.sampleRate * sample.channels * 2, true)
  output.setUint16(32, sample.channels * 2, true)
  output.setUint16(34, 16, true)
  writeTag(36, 'data')
  output.setUint32(40, dataLength, true)
  const writeSample = (frame: number, channel: number, value: number) => {
    output.setInt16(
      44 + (frame * sample.channels + channel) * 2,
      Math.max(-32768, Math.min(32767, value)),
      true
    )
  }
  if (bank.codec === 16) {
    for (let block = 0; block * 256 < sample.frames; block++) {
      for (let channel = 0; channel < sample.channels; channel++) {
        const start = (block * sample.channels + channel) * 140
        const coefficients = input.getUint32(start, true)
        const shifts = input.getUint32(start + 4, true)
        let history1 = input.getInt16(start + 8, true)
        let history2 = input.getInt16(start + 10, true)
        for (let n = 0; n < Math.min(256, sample.frames - block * 256); n++) {
          const group = Math.floor(n / 32)
          const [coef1, coef2] = FADPCM_COEFFICIENTS[((coefficients >>> (group * 4)) & 15) % 7]!
          const shift = (shifts >>> (group * 4)) & 15
          const packed = input.getUint8(start + 12 + Math.floor(n / 2))
          const nibble = (packed >>> ((n % 2) * 4)) & 15
          const scaled = (nibble << 28) >> (22 - shift)
          const value = Math.max(
            -32768,
            Math.min(32767, (scaled - history2 * coef2 + history1 * coef1) >> 6)
          )
          writeSample(block * 256 + n, channel, value)
          history2 = history1
          history1 = value
        }
      }
    }
  } else {
    for (let n = 0; n < sample.frames * sample.channels; n++) {
      const offset = n * width
      let value: number
      switch (bank.codec) {
        case 1:
          value = (input.getUint8(offset) - 128) * 256
          break
        case 2:
          value = input.getInt16(offset, bank.flags !== 1)
          break
        case 3:
          value =
            (input.getUint8(offset) |
              (input.getUint8(offset + 1) << 8) |
              (input.getInt8(offset + 2) << 16)) >>
            8
          break
        case 4:
          value = input.getInt32(offset, true) >> 16
          break
        default:
          value = input.getFloat32(offset, true)
          if (!Number.isFinite(value))
            throw new Error('The FSB sample contains invalid floating-point audio.')
          value = Math.round(value * 32768)
      }
      writeSample(Math.floor(n / sample.channels), n % sample.channels, value)
    }
  }
  return bytes
}
