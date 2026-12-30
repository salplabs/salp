import { expect, test } from 'vite-plus/test'
import { maskCode, nameBySimilarity } from '../scripts/order.mjs'

const varint = value => {
  const out = []
  for (; value > 127; value >>>= 7) out.push((value & 127) | 128)
  return [...out, value]
}
const vector = items => [...varint(items.length), ...items.flat()]
const section = (id, bytes) => [id, ...varint(bytes.length), ...bytes]

// Copies of two generic functions, alternating, with a constant of their own.
const copy = (f, generic) => {
  const load = [0x20, 0, 0x28, 2, ...varint(f * 4)]
  const constant = [0x41, ...varint((f * 977) & 0x3fff)]
  const step = generic ? [0x6a, 0x41, 1, 0x74, 0x1a] : [0x73, 0x67, 0x68, 0x45, 0x1a]
  const body = [
    0,
    ...Array(12)
      .fill([...load, ...constant, ...step])
      .flat(),
    0x0b
  ]
  return [...varint(body.length), ...body]
}
const COUNT = 200
const wasm = Uint8Array.from([
  ...[0, 0x61, 0x73, 0x6d, 1, 0, 0, 0],
  ...section(1, vector([[0x60, 1, 0x7f, 0]])),
  ...section(2, vector([[1, 0x65, 1, 0x66, 0, 0]])), // One imported function.
  ...section(3, vector(Array(COUNT).fill([0]))),
  ...section(5, vector([[0, 1]])),
  ...section(10, vector(Array.from({ length: COUNT }, (_, f) => copy(f, f % 2))))
])

test('copies of one generic function become neighbours', () => {
  const named = nameBySimilarity(wasm)
  expect(named.subarray(0, wasm.length)).toEqual(Buffer.from(wasm))
  const module = new WebAssembly.Module(named)
  const names = Buffer.from(WebAssembly.Module.customSections(module, 'name')[0])
  let at = 1
  const read = () => {
    let value = 0
    for (let shift = 0; ; shift += 7) {
      value |= (names[at] & 127) << shift
      if (names[at++] < 128) return value
    }
  }
  read()
  const functions = Array.from({ length: read() }, () => {
    const index = read()
    const length = read()
    at += length
    return { index, name: names.toString('latin1', at - length, at) }
  })
  // Every defined function has a name of its own; the import keeps none.
  expect(functions.map(({ index }) => index)).toEqual(
    Array.from({ length: COUNT }, (_, f) => f + 1)
  )
  expect(new Set(functions.map(({ name }) => name)).size).toBe(COUNT)
  const kinds = functions.sort((a, b) => (a.name < b.name ? -1 : 1)).map(({ index }) => index % 2)
  expect(kinds.filter((kind, i) => i && kind !== kinds[i - 1])).toHaveLength(1)
  expect(nameBySimilarity(wasm)).toEqual(named)
})

test('masked code keeps instructions and drops what differs between copies', () => {
  const masked = f => {
    const [size, ...body] = copy(f, 1)
    const at = size & 128 ? 1 : 0
    const out = new Uint8Array(512)
    return out.slice(0, maskCode(body, at, body.length, out))
  }
  expect(masked(3)).toEqual(masked(150))
  expect(() => maskCode([0, 0xff], 0, 2, new Uint8Array(4))).toThrow('Unknown WASM instruction')
})
