import { expect, it, vi } from 'vite-plus/test'
import { interleaved, SpriteStream } from '../src/billboards'

it('retains all variable lanes and falls back on a single different UV or rotation', () => {
  const stream = new SpriteStream(),
    data = new Float32Array(17 * 64)
  for (let i = 0; i < 64; i++)
    data.set([i, -i, i * 3, 0, 1, 2, 3, i + 1, i + 2, 1.5, -1, 2, i / 64, -1, 1, 2, -2], 17 * i)
  expect(stream.pack(data, 64)).toBe(true)
  expect([...stream.data.slice(0, 8)]).toEqual([0, 1, 2, 3, -1, 1, 2, -2])
  for (let i = 0; i < 64; i++)
    expect([...stream.data.slice(8 + i * 9, 17 + i * 9)]).toEqual([
      i,
      -i,
      i * 3,
      i + 1,
      i + 2,
      1.5,
      -1,
      2,
      i / 64
    ])
  for (const k of [3, 4, 5, 6, 13, 14, 15, 16]) {
    const offset = 63 * 17 + k
    data[offset] = data[offset]! + 1
    expect(stream.pack(data, 64)).toBe(false)
    expect(stream.pack(data, 63)).toBe(true)
    data[offset] = data[offset]! - 1
  }
})

it('rejects differing end frames before allocating a compact upload', () => {
  const stream = new SpriteStream()
  const data = new Float32Array(17 * 64)
  data[63 * 17 + 13] = 0.5
  expect(stream.pack(data, 64)).toBe(false)
  expect(stream.data.length).toBe(0)
  data[63 * 17 + 13] = 0
  data[31 * 17 + 4] = 1
  expect(stream.pack(data, 64)).toBe(false)
})

it('keeps only moving centres for uniform bursts and promotes interior changes exactly', () => {
  const packed = new SpriteStream()
  const data = new Float32Array(17 * 64)
  for (let i = 0; i < 64; i++)
    data.set([i, -i, i * 3, 0, 1, 2, 3, -4, 5, 1.5, -1, 2, 0.5, -1, 1, 2, -2], 17 * i)
  expect(packed.pack(data, 64)).toBe(true)
  expect(packed.layout).toBe(2)
  expect(packed.data.length).toBe(14 + 64 * 3)
  expect(packed.data.slice(0, 14)).toEqual(data.slice(3, 17))
  for (let i = 0; i < 64; i++)
    expect(packed.data.slice(14 + i * 3, 17 + i * 3)).toEqual(data.slice(i * 17, i * 17 + 3))
  for (let lane = 7; lane < 13; lane++) {
    data[17 * 37 + lane]!++
    expect(packed.pack(data, 64)).toBe(true)
    expect(packed.layout).toBe(1)
    expect(packed.data[8 + 9 * 37 + lane - 4]).toEqual(data[17 * 37 + lane])
    data[17 * 37 + lane]!--
  }
  data[17 * 33 + 3] = 1
  expect(packed.pack(data, 64)).toBe(false)
  expect(packed.layout).toBe(0)
})

it('validates every mutable lane after growth, truncation and late edits on both packers', () => {
  const capacity = 2048
  const fast = interleaved(capacity)
  const plain = new Float32Array(17 * capacity + 7).subarray(7)
  const a = new SpriteStream(),
    b = new SpriteStream()
  for (let i = 0; i < capacity; i++)
    fast.set([i, -i, i * 3, 0, -0, 0, 1, -2, Infinity, 2, -1, 0.5, 0.25, 1, 1, -1, -1], i * 17)
  function compare(count: number, mode: number) {
    plain.set(fast)
    const bytes = new Uint8Array(fast.slice().buffer)
    expect(a.pack(fast, count)).toBe(mode > 0)
    expect(b.pack(plain, count)).toBe(mode > 0)
    expect(a.layout).toBe(mode)
    expect(b.layout).toBe(mode)
    expect(
      new Uint8Array(fast.buffer, fast.byteOffset, fast.byteLength).every((v, i) => v === bytes[i])
    ).toBe(true)
    if (mode) {
      const size = 17 + (count - 1) * (mode === 2 ? 3 : 9)
      expect(a.data.subarray(0, size).every((v, i) => Object.is(v, b.data[i]))).toBe(true)
    }
  }
  compare(capacity, 2)
  expect(a.data.buffer).toBe(fast.buffer)
  for (let lane = 3; lane < 17; lane++) {
    const k = 17 * (capacity - 2) + lane,
      old = fast[k]!
    fast[k] = old === 0 ? -old : NaN
    compare(capacity, lane < 7 || lane >= 13 ? 0 : 1)
    compare(capacity - 2, 2)
    fast[k] = old
  }
  compare(capacity, 2)
})

it('releases the previous Wasm buffer when a larger stream cannot be packed', () => {
  const packed = new SpriteStream()
  const first = interleaved(2048)
  expect(packed.pack(first, 2048)).toBe(true)
  expect(packed.data.buffer).toBe(first.buffer)
  const larger = interleaved(4096)
  larger[17 + 3] = 1
  expect(packed.pack(larger, 4096)).toBe(false)
  expect(packed.data.buffer).not.toBe(first.buffer)
})

it('accepts a large mutable batch without WebAssembly and keeps edits visible', () => {
  vi.stubGlobal('WebAssembly', undefined)
  try {
    const data = interleaved(4096)
    expect(data.byteLength).toBe(data.buffer.byteLength)
    const stream = new SpriteStream()
    expect(stream.pack(data, 4096)).toBe(true)
    data[17 * 4094 + 6] = -0
    expect(stream.pack(data, 4096)).toBe(false)
    expect(stream.layout).toBe(0)
  } finally {
    vi.unstubAllGlobals()
  }
})
