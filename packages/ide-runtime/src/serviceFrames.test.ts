import { describe, expect, it } from 'vite-plus/test'
import { BLOB_ALIGN, decodeFrame, encodeFrame } from '@salplabs/protocol'
import { serviceFrameCall, decodeResponseFrame } from './serviceFrames'

const view = (frame: Uint8Array) => new DataView(frame.buffer, frame.byteOffset, frame.byteLength)

describe('service frames', () => {
  it('transfers vanilla archives and file replies as raw bytes outside the JSON envelope', () => {
    const contents = new Uint8Array(1024 * 1024).fill(255)
    const call = serviceFrameCall({
      domain: 'vanilla',
      request: { type: 'installArchive', fileName: 'bedrock-samples-v1.26.60.5-full.zip', contents }
    })
    const frame = new Uint8Array(call.frame)
    expect(view(frame).getUint32(0, true)).toBeLessThan(256)
    const decoded = decodeFrame<{ request: { contents: Uint8Array } }>(frame)
    expect(decoded.request.contents).toEqual(contents)
    expect(decoded.request.contents.buffer).toBe(call.frame)
    const reply = encodeFrame({ domain: 'vanilla', response: { type: 'file', bytes: contents } })
    const response = decodeResponseFrame(reply)
    if (response.domain !== 'vanilla' || response.response.type !== 'file')
      throw new Error('Expected vanilla bytes')
    expect(response.response.bytes.buffer).toBe(reply.buffer)
  })
  it('matches the Rust layout: JSON, blob table, then aligned blobs', () => {
    const frame = encodeFrame({
      type: 'pair',
      first: new Uint8Array([0, 1, 2]),
      second: new Uint8Array(5).fill(0xff)
    })
    const json = '{"type":"pair","first":{"$salp:blob":0},"second":{"$salp:blob":1}}'
    const jsonLength = view(frame).getUint32(0, true)
    expect(new TextDecoder().decode(frame.subarray(4, 4 + jsonLength))).toBe(json)
    const table = 4 + jsonLength
    expect(view(frame).getUint32(table, true)).toBe(2)
    expect([
      view(frame).getUint32(table + 4, true),
      view(frame).getUint32(table + 8, true)
    ]).toEqual([3, 5])
    expect([...frame.subarray(-5)]).toEqual([0xff, 0xff, 0xff, 0xff, 0xff])
    const first = frame.byteLength - 5 - 8
    expect(first % BLOB_ALIGN).toBe(0)
    expect([...frame.subarray(first, first + 3)]).toEqual([0, 1, 2])
  })

  it('decodes blobs as zero-copy views and leaves other values untouched', () => {
    const contents = new Uint8Array([9, 8, 7, 6])
    const frame = encodeFrame({
      domain: 'fs',
      response: { type: 'bytes', contents, note: '😀 ünïcode' }
    })
    const decoded = decodeFrame<{ response: { contents: Uint8Array; note: string } }>(frame)
    expect(decoded.response.note).toBe('😀 ünïcode')
    expect(decoded.response.contents).toEqual(contents)
    expect(decoded.response.contents.buffer).toBe(frame.buffer)
    expect(decoded.response.contents.byteOffset % BLOB_ALIGN).toBe(0)
  })

  it('round-trips blob-free values and nested blob arrays', () => {
    const value = {
      a: [1, 'two', null, { b: true }],
      blobs: [new Uint8Array([1]), new Uint8Array()]
    }
    expect(decodeFrame(encodeFrame(value))).toEqual(value)
    expect(decodeFrame(encodeFrame({ plain: 'x'.repeat(10_000) }))).toEqual({
      plain: 'x'.repeat(10_000)
    })
  })

  it('owns exactly its buffer, so every hop can transfer it without copying', () => {
    for (const value of [
      { a: 1 },
      { bytes: new Uint8Array(13), more: new Uint8Array(3) },
      { text: 'größe 😀', bytes: new Uint8Array(5) }
    ]) {
      const frame = encodeFrame(value)
      expect(frame.byteOffset).toBe(0)
      expect(frame.byteLength).toBe(frame.buffer.byteLength)
      expect(decodeFrame(frame)).toEqual(value)
    }
  })

  it('leaves the JSON of typed arrays outside of frames alone', () => {
    encodeFrame({ bytes: new Uint8Array([1]) })
    expect(JSON.stringify(new Uint8Array([1]))).toBe('{"0":1}')
    expect(Object.prototype.hasOwnProperty.call(Uint8Array.prototype, 'toJSON')).toBe(false)
  })

  it('rejects truncated frames and trailing bytes', () => {
    const frame = encodeFrame({ bytes: new Uint8Array([1, 2, 3]) })
    expect(() => decodeFrame(frame.subarray(0, frame.byteLength - 1))).toThrow('truncated frame')
    const longer = new Uint8Array(frame.byteLength + 1)
    longer.set(frame)
    expect(() => decodeFrame(longer)).toThrow('trailing bytes')
    expect(() => decodeFrame(new Uint8Array([1, 0]))).toThrow('truncated frame')
  })
})
