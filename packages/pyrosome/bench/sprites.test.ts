import { expect, it } from 'vite-plus/test'
import { SpriteStream } from '../src/billboards'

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
