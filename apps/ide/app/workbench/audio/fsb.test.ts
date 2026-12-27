import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { decodeFsbSample, parseFsb } from './fsb'
import { prepareAudioPreview } from './audioPreview'
import { makeFsb } from './fsbTestFixtures'

function pcm(wav: Uint8Array): number[] {
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength)
  return Array.from({ length: (wav.length - 44) / 2 }, (_, index) =>
    view.getInt16(44 + index * 2, true)
  )
}

function encoded(values: number[], width: number, float = false, littleEndian = true) {
  const bytes = new Uint8Array(values.length * width)
  const view = new DataView(bytes.buffer)
  values.forEach((value, index) => {
    if (float) view.setFloat32(index * width, value, littleEndian)
    else if (width === 2) view.setInt16(index * width, value, littleEndian)
    else view.setInt32(index * width, value, littleEndian)
  })
  return bytes
}

describe('FSB5 preview decoding', () => {
  it.each([
    [1, new Uint8Array([0, 128, 255]), [-32768, 0, 32512]],
    [2, encoded([-32768, -1, 32767], 2), [-32768, -1, 32767]],
    [3, new Uint8Array([0, 0, 128, 255, 255, 127]), [-32768, 32767]],
    [4, encoded([-2147483648, 2147483647], 4), [-32768, 32767]],
    [5, encoded([-2, -1, 0, 0.5, 2], 4, true), [-32768, -32768, 0, 16384, 32767]]
  ])('converts codec %s to signed PCM16 without changing its source', (codec, data, expected) => {
    const source = makeFsb({ codec, samples: [{ data, frames: expected.length, name: 'test' }] })
    const original = source.slice()
    const wav = decodeFsbSample(parseFsb(source))
    expect(pcm(wav)).toEqual(expected)
    expect(new TextDecoder().decode(wav.subarray(0, 4))).toBe('RIFF')
    expect(new DataView(wav.buffer).getUint32(24, true)).toBe(44100)
    expect(source).toEqual(original)
  })

  it('supports FSB5 version 0 and big-endian PCM16', () => {
    expect(pcm(decodeFsbSample(parseFsb(makeFsb({ version: 0 }))))).toEqual([-32768, 0, 32512])
    const data = encoded([-32768, 1234, 32767], 2, false, false)
    expect(
      pcm(
        decodeFsbSample(
          parseFsb(makeFsb({ codec: 2, flags: 1, samples: [{ name: 'big', frames: 3, data }] }))
        )
      )
    ).toEqual([-32768, 1234, 32767])
  })

  it('keeps stereo samples interleaved and banks independently selectable', () => {
    const bank = parseFsb(
      makeFsb({
        channels: 2,
        samples: [
          { name: 'first', frames: 2, data: new Uint8Array([0, 255, 128, 64]) },
          { name: 'second', frames: 1, data: new Uint8Array([129, 127]) }
        ]
      })
    )
    expect(bank.samples.map(sample => sample.name)).toEqual(['first', 'second'])
    expect(pcm(decodeFsbSample(bank, 0))).toEqual([-32768, 32512, 0, -16384])
    expect(pcm(decodeFsbSample(bank, 1))).toEqual([256, -256])
    expect(new DataView(decodeFsbSample(bank).buffer).getUint16(22, true)).toBe(2)
  })

  it('uses custom sample-rate/channel chunks and skips bounded unknown metadata', () => {
    const rate = new Uint8Array(4)
    new DataView(rate.buffer).setUint32(0, 12345, true)
    const bank = parseFsb(
      makeFsb({
        samples: [
          {
            name: 'custom',
            frames: 1,
            data: new Uint8Array([0, 255]),
            metadata: [
              { type: 1, data: new Uint8Array([2]) },
              { type: 2, data: rate },
              { type: 70, data: new Uint8Array([1, 2, 3]) }
            ]
          }
        ]
      })
    )
    expect(bank.samples[0]).toMatchObject({ sampleRate: 12345, channels: 2 })
    expect(pcm(decodeFsbSample(bank))).toEqual([-32768, 32512])
  })

  it('sign-extends FADPCM nibbles and uses predictor histories', () => {
    const data = new Uint8Array(140)
    const view = new DataView(data.buffer)
    view.setUint32(0, 1, true)
    view.setInt16(8, 1000, true)
    view.setInt16(10, -500, true)
    data[12] = 0xf1
    const bank = parseFsb(makeFsb({ codec: 16, samples: [{ name: 'fadpcm', frames: 2, data }] }))
    expect(pcm(decodeFsbSample(bank))).toEqual([938, 878])
  })

  it('matches the independent upstream FADPCM reference for every decoded stereo sample', () => {
    const source = new Uint8Array(
      readFileSync(new URL('./fixtures/fadpcm-stereo.fsb', import.meta.url))
    )
    const expected = new Uint8Array(
      readFileSync(new URL('./fixtures/fadpcm-stereo.pcm', import.meta.url))
    )
    expect(decodeFsbSample(parseFsb(source)).subarray(44)).toEqual(expected)
  })

  it('prepares FSB WAV data for other audio consumers', async () => {
    const blob = prepareAudioPreview(makeFsb(), 'RP/sounds/test.FSB')
    expect(blob.type).toBe('audio/wav')
    expect(pcm(new Uint8Array(await blob.arrayBuffer()))).toEqual([-32768, 0, 32512])
    expect(prepareAudioPreview(new Uint8Array([1, 2]), 'RP/sounds/test.ogg').type).toBe('audio/ogg')
  })
})

describe('FSB validation', () => {
  it.each([new Uint8Array(), new TextEncoder().encode('FSB4'), new TextEncoder().encode('FSB5')])(
    'rejects invalid or truncated headers',
    bytes => {
      expect(() => parseFsb(bytes)).toThrow(/FSB|truncated/)
    }
  )

  it('rejects invalid section sizes, chunk bounds, and sample offsets', () => {
    const section = makeFsb()
    new DataView(section.buffer).setUint32(12, 0xffffffff, true)
    expect(() => parseFsb(section)).toThrow(/truncated|offsets/)
    const chunk = makeFsb({
      samples: [
        {
          name: 'bad',
          frames: 1,
          data: new Uint8Array([0]),
          metadata: [{ type: 70, data: new Uint8Array(1) }]
        }
      ]
    })
    new DataView(chunk.buffer).setUint32(68, (70 << 25) | (100 << 1), true)
    expect(() => parseFsb(chunk)).toThrow(/truncated|offsets/)
    const offsets = makeFsb({
      samples: [
        { name: 'one', frames: 1, data: new Uint8Array([0]) },
        { name: 'two', frames: 1, data: new Uint8Array([0]) }
      ]
    })
    new DataView(offsets.buffer).setBigUint64(68, (1n << 34n) | 16n, true)
    expect(() => parseFsb(offsets)).toThrow(/offsets/)
  })

  it('bounds names and rejects invalid name pointers', () => {
    const bytes = makeFsb({
      samples: [{ name: 'a'.repeat(2048), frames: 1, data: new Uint8Array([0]) }]
    })
    expect(parseFsb(bytes).samples[0]!.name).toHaveLength(1025)
    new DataView(bytes.buffer).setUint32(68, 0, true)
    expect(() => parseFsb(bytes)).toThrow(/name offset/)
  })

  it('rejects excessive declared sample counts before allocating audio', () => {
    const bytes = makeFsb()
    new DataView(bytes.buffer).setBigUint64(60, (0x3fffffffn << 34n) | 16n, true)
    expect(() => decodeFsbSample(parseFsb(bytes))).toThrow(/64 MiB/)
    new DataView(bytes.buffer).setUint32(8, 0xffffffff, true)
    expect(() => parseFsb(bytes)).toThrow(/sample count/)
  })

  it('reports unsupported codecs, versions, layouts, and channel counts', () => {
    expect(() => decodeFsbSample(parseFsb(makeFsb({ codec: 15 })))).toThrow(/Vorbis.*not supported/)
    expect(() => parseFsb(makeFsb({ version: 2 }))).toThrow(/version 2/)
    expect(() => decodeFsbSample(parseFsb(makeFsb({ flags: 2 })))).toThrow(/layout/)
    expect(() => decodeFsbSample(parseFsb(makeFsb({ channels: 6 })))).toThrow(/mono and stereo/)
    expect(() => decodeFsbSample(parseFsb(makeFsb()), 5)).toThrow(/does not exist/)
  })

  it('rejects truncated PCM, truncated FADPCM, and non-finite floats', () => {
    expect(() => decodeFsbSample(parseFsb(makeFsb({ codec: 2 })))).toThrow(/truncated/)
    expect(() => decodeFsbSample(parseFsb(makeFsb({ codec: 16 })))).toThrow(/truncated/)
    expect(() =>
      decodeFsbSample(
        parseFsb(
          makeFsb({
            codec: 5,
            samples: [{ name: 'nan', frames: 1, data: encoded([NaN], 4, true) }]
          })
        )
      )
    ).toThrow(/floating-point/)
  })
})
