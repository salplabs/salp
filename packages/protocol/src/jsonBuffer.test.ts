import { describe, expect, it } from 'vite-plus/test'
import {
  cloneJson,
  isJsonView,
  jsonTransfer,
  materializeJson,
  openJsonBuffer,
  openJsonTransfer
} from './jsonBuffer'
import { jsonBufferFixtures } from './fixtures/jsonBufferFixtures'

// Fixtures are `salp_json` encoder output; see `crates/json/src/document/buffer.rs`.
const fixture = (name: string) => jsonBufferFixtures[name]!

type Json = Record<string, any>

describe('openJsonBuffer', () => {
  it('reads the same value the Rust document materializes', () => {
    for (const name of ['ascii.jsonc', 'unicode.json']) {
      const { source, bytes, expected } = fixture(name)
      const root = openJsonBuffer(bytes, source)
      expect(isJsonView(root)).toBe(true)
      expect(JSON.stringify(root)).toBe(JSON.stringify(expected))
      expect(materializeJson(root)).toStrictEqual(expected)
      expect(isJsonView(materializeJson(root))).toBe(false)
    }
  })

  it('freezes like a plain object without exposing internals', () => {
    const { source, bytes } = fixture('ascii.jsonc')
    const root = openJsonBuffer(bytes, source) as Json
    const description = Object.freeze(root['minecraft:entity'].description)
    expect(Object.isFrozen(description)).toBe(true)
    expect(Reflect.ownKeys(description)).toStrictEqual(['identifier', 'is_spawnable'])
    expect(Object.getOwnPropertySymbols(root)).toStrictEqual([])
    root.edited = true
    expect(Object.getOwnPropertySymbols(root)).toStrictEqual([])
    expect(isJsonView(root.list)).toBe(true)
  })

  it('keeps a byte order mark and a __proto__ member as JSON.parse does', () => {
    const { bytes, source } = fixture('bom-proto.json')
    const root = openJsonBuffer(bytes) as Json
    expect(root.s).toBe('x')
    expect(Object.keys(root)).toStrictEqual(['__proto__', 's'])
    expect(JSON.stringify(root)).toBe(JSON.stringify(JSON.parse(source.slice(1))))
    const plain = materializeJson(root) as Json
    expect(Object.getPrototypeOf(plain)).toBe(Object.prototype)
    expect(Object.hasOwn(plain, '__proto__')).toBe(true)
    expect(Object.getPrototypeOf(cloneJson(root))).toBe(Object.prototype)
  })

  it('enumerates array indices first before and after a write', () => {
    const { source, bytes } = fixture('ascii.jsonc')
    // Equal-width keys keep the encoder's source offsets intact.
    const renamed = source.replace('"k0"', '"20"').replace('"k1"', '"01"').replace('"k2"', '"10"')
    const root = openJsonBuffer(bytes, renamed) as Json
    const keys = Object.keys(materializeJson(root) as Json)
    expect(keys.slice(0, 3)).toEqual(['10', '20', 'format_version'])
    expect(Object.keys(root)).toEqual(keys)
    expect(root['10']).toBe(2)
    root.extra = true
    expect(Object.keys(root)).toEqual([...keys, 'extra'])
  })

  it('keeps independently cloned children of the same document separate', () => {
    const { source, bytes } = fixture('ascii.jsonc')
    const root = openJsonBuffer(bytes, source) as Json
    root.other = cloneJson(root.list)
    const copy = cloneJson(root)
    copy.other.push(4)
    expect(copy.list).toHaveLength(3)
    expect(copy.other).toHaveLength(4)
    expect(root.other).toHaveLength(3)
    expect(isJsonView(copy.list)).toBe(true)
  })

  it('clones edited views holding views of another document', () => {
    const ascii = fixture('ascii.jsonc')
    const unicode = fixture('unicode.json')
    const root = openJsonBuffer(ascii.bytes, ascii.source) as Json
    const other = openJsonBuffer(unicode.bytes) as Json
    root.borrowed = other['雪']
    const clone = cloneJson(root) as Json
    expect(materializeJson(clone.borrowed)).toStrictEqual(materializeJson(other['雪']))
    expect(clone['minecraft:entity'].description.identifier).toBe('demo:pig')
  })

  it('needs the source only when the buffer omits it', () => {
    const ascii = fixture('ascii.jsonc')
    expect(() => openJsonBuffer(ascii.bytes)).toThrow(/source/)
    const unicode = fixture('unicode.json')
    expect((openJsonBuffer(unicode.bytes) as Json)['雪'][2]['κλειδί']).toBe('τιμή')
  })

  it('behaves like JSON.parse output for ordinary consumers', () => {
    const { source, bytes } = fixture('ascii.jsonc')
    const root = openJsonBuffer(bytes, source) as Json
    const components = root['minecraft:entity'].components
    expect(Object.keys(components)).toStrictEqual([
      'minecraft:scale',
      'minecraft:health',
      'esc"aped',
      'dup'
    ])
    expect(components['esc"aped']).toBe('line\nnext é')
    expect(components.dup).toStrictEqual([0, -2, 300, null, false])
    expect('dup' in components).toBe(true)
    expect('missing' in components).toBe(false)
    expect(components.missing).toBeUndefined()
    expect(Object.hasOwn(components, 'dup')).toBe(true)
    expect({ ...components['minecraft:health'] }).toStrictEqual({ value: 10, max: 10 })
    expect(Object.entries(root.list[2])).toStrictEqual([
      ['0', 1],
      ['1', [2, [3]]]
    ])
    expect(Array.isArray(root.list)).toBe(true)
    expect(root.list.length).toBe(3)
    expect(root.list.map((item: unknown) => JSON.stringify(item))).toStrictEqual([
      '[]',
      '{}',
      '[1,[2,[3]]]'
    ])
    expect([...root.list[2][1]]).toStrictEqual([2, [3]])
    expect(root.k9).toBe(9)
    expect(String(root.toString)).toContain('native code')
  })

  it('returns the same view for repeated reads', () => {
    const { source, bytes } = fixture('ascii.jsonc')
    const root = openJsonBuffer(bytes, source) as Json
    expect(root['minecraft:entity']).toBe(root['minecraft:entity'])
    expect(root.list[2]).toBe(root.list[2])
  })

  it('copies only the written level and keeps children lazy', () => {
    const { source, bytes } = fixture('ascii.jsonc')
    const root = openJsonBuffer(bytes, source) as Json
    const entity = root['minecraft:entity']
    root.format_version = '1.21.0'
    root.added = { x: 1 }
    delete root.k0
    expect(root.format_version).toBe('1.21.0')
    expect(root.added).toStrictEqual({ x: 1 })
    expect('k0' in root).toBe(false)
    expect(isJsonView(root['minecraft:entity'])).toBe(true)
    expect(root['minecraft:entity']).toBe(entity)
    entity.components.dup.push(7)
    expect(entity.components.dup).toStrictEqual([0, -2, 300, null, false, 7])
    expect(Object.isFrozen(Object.freeze(root.list[2]))).toBe(true)
  })

  it('clones unedited views in place and edited ones level by level', () => {
    const { source, bytes, expected } = fixture('ascii.jsonc')
    const root = openJsonBuffer(bytes, source) as Json
    const clone = cloneJson(root)
    expect(isJsonView(clone)).toBe(true)
    clone.format_version = 'changed'
    expect(root.format_version).toBe('1.20.0')

    root['minecraft:entity'].components.dup[0] = 42
    const edited = cloneJson(root)
    expect(edited['minecraft:entity'].components.dup[0]).toBe(42)
    expect(isJsonView(edited.list)).toBe(true)
    edited['minecraft:entity'].components.dup[0] = 1
    expect(root['minecraft:entity'].components.dup[0]).toBe(42)
    expect(JSON.parse(JSON.stringify(cloneJson(openJsonBuffer(bytes, source))))).toStrictEqual(
      expected
    )
    expect(cloneJson({ plain: [1, { nested: true }] })).toStrictEqual({
      plain: [1, { nested: true }]
    })
  })

  it('clones through the registered hook without this module', () => {
    const { source, bytes } = fixture('ascii.jsonc')
    const root = openJsonBuffer(bytes, source) as Json
    const hook = (root as Record<symbol, unknown>)[Symbol.for('salp.cloneJson')] as () => Json
    const clone = hook()
    expect(isJsonView(clone)).toBe(true)
    clone.list = []
    expect(root.list).toHaveLength(3)
    expect(Object.getOwnPropertySymbols(root)).toStrictEqual([])
  })

  it('transfers unedited views as their buffer', () => {
    const { source, bytes } = fixture('ascii.jsonc')
    const root = openJsonBuffer(bytes, source) as Json
    const transfer = jsonTransfer(root['minecraft:entity'])!
    const copied = structuredClone(transfer)
    const reopened = openJsonTransfer(copied) as Json
    expect(reopened.description.identifier).toBe('demo:pig')
    root['minecraft:entity'].description.identifier = 'demo:edited'
    expect(jsonTransfer(root['minecraft:entity'])).toBeUndefined()
    expect(jsonTransfer({ plain: true })).toBeUndefined()
  })

  it('rejects other bytes', () => {
    expect(() => openJsonBuffer(new Uint8Array(24))).toThrow(/not a salp JSON document buffer/)
  })

  it('reads buffers at unaligned offsets, as frame blobs may be', () => {
    const { source, bytes, expected } = fixture('ascii.jsonc')
    const shifted = new Uint8Array(bytes.length + 1)
    shifted.set(bytes, 1)
    expect(materializeJson(openJsonBuffer(shifted.subarray(1), source))).toStrictEqual(expected)
  })
})
