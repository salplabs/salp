import { HostFailure } from '@salpland/ide-runtime/protocol'
import { describe, expect, it, vi } from 'vitest'
import {
  createTexturePaletteStore,
  decodeTexturePalettes,
  MAX_TEXTURE_PALETTE_COLORS,
  type TexturePalette
} from './texturePalettes'

const serializeTexturePaletteDocument = (palettes: TexturePalette[]) =>
  JSON.stringify({ version: 1, palettes })

function memoryStore(initial?: string, idFactory?: () => string) {
  let source = initial
  const writes: string[] = []
  let nextId = 1
  const store = createTexturePaletteStore(
    {
      read: async () => {
        if (source == null) throw new DOMException('Missing palette', 'NotFoundError')
        return source
      },
      write: async next => {
        source = next
        writes.push(next)
      }
    },
    idFactory ?? (() => `generated-${nextId++}`)
  )
  return { store, writes, source: () => source }
}

describe('texture palette entries', () => {
  it('normalizes colors and rejects duplicate names case-insensitively', () => {
    expect(
      decodeTexturePalettes([
        { id: 'one', name: ' Warm ', colors: ['#FF0000', '#ff0000', '#00FF0080'] }
      ])
    ).toEqual([{ id: 'one', name: 'Warm', colors: ['#ff0000', '#00ff0080'] }])
    expect(() =>
      decodeTexturePalettes([
        { id: 'one', name: 'Warm', colors: [] },
        { id: 'two', name: ' warm ', colors: [] }
      ])
    ).toThrow('duplicate palette names')
  })
})

describe('texture palette store', () => {
  it('supports multiple palettes, rename, delete, and serialized writes', async () => {
    const memory = memoryStore()
    const first = await memory.store.create('Warm tones', ['#FF0000'])
    expect(first).toEqual({ id: 'generated-1', name: 'Warm tones', colors: ['#ff0000'] })
    await expect(memory.store.create('warm TONES', ['#00ff00'])).rejects.toThrow('already exists')

    const secondMemory = memoryStore(serializeTexturePaletteDocument([first]), () => 'generated-2')
    const second = await secondMemory.store.create('Cool tones', ['#0000FF'])
    expect(secondMemory.store.palettes[0]()).toEqual([
      first,
      { id: 'generated-2', name: 'Cool tones', colors: ['#0000ff'] }
    ])
    await secondMemory.store.rename(second.id, 'Cooler tones')
    await secondMemory.store.remove(first.id)
    expect(secondMemory.store.palettes[0]()).toEqual([
      { id: 'generated-2', name: 'Cooler tones', colors: ['#0000ff'] }
    ])
    expect(secondMemory.writes.length).toBe(3)
  })

  it('reorders colors and adds the current picker color without duplicates', async () => {
    const memory = memoryStore(
      serializeTexturePaletteDocument([
        { id: 'one', name: 'Palette', colors: ['#111111', '#222222'] }
      ])
    )
    await memory.store.load()
    await memory.store.reorder('one', 0, 1)
    expect((await memory.store.addColor('one', '#ABCDEF80')).added).toBe(true)
    expect((await memory.store.addColor('one', '#abcdef80')).added).toBe(false)
    expect(memory.store.palettes[0]()[0]?.colors).toEqual(['#222222', '#111111', '#abcdef80'])
  })

  it('removes a color but keeps at least one', async () => {
    const memory = memoryStore(
      serializeTexturePaletteDocument([
        { id: 'one', name: 'Palette', colors: ['#111111', '#222222'] }
      ])
    )
    await memory.store.load()
    await memory.store.removeColor('one', 0)
    expect(memory.store.palettes[0]()[0]?.colors).toEqual(['#222222'])
    await expect(memory.store.removeColor('one', 0)).rejects.toThrow('at least one color')
  })

  it('updates a selected color, including opacity, and rejects duplicate colors', async () => {
    const memory = memoryStore(
      serializeTexturePaletteDocument([
        { id: 'one', name: 'Palette', colors: ['#111111', '#222222'] }
      ])
    )
    await memory.store.load()

    const updated = await memory.store.updateColor('one', 0, '#ABCDEF80')
    expect(updated).toEqual({
      updated: true,
      palette: { id: 'one', name: 'Palette', colors: ['#abcdef80', '#222222'] }
    })
    expect(memory.store.palettes[0]()[0]?.colors).toEqual(['#abcdef80', '#222222'])
    await expect(memory.store.updateColor('one', 0, '#222222')).rejects.toThrow('already contains')

    const writesBeforeNoOp = memory.writes.length
    await expect(memory.store.updateColor('one', 0, '#abcdef80')).resolves.toMatchObject({
      updated: false
    })
    expect(memory.writes.length).toBe(writesBeforeNoOp)
  })

  it('serializes concurrent creates without losing either palette', async () => {
    const memory = memoryStore(
      undefined,
      (() => {
        let id = 0
        return () => `concurrent-${++id}`
      })()
    )
    const created = await Promise.all([
      memory.store.create('First', ['#111111']),
      memory.store.create('Second', ['#222222'])
    ])
    expect(created.map(palette => palette.name)).toEqual(['First', 'Second'])
    expect(memory.store.palettes[0]().map(palette => palette.name)).toEqual(['First', 'Second'])
  })

  it('treats a missing project file as an empty store and enforces the color limit', async () => {
    const memory = memoryStore()
    await memory.store.load()
    expect(memory.store.palettes[0]()).toEqual([])
    const colors = Array.from(
      { length: MAX_TEXTURE_PALETTE_COLORS },
      (_, index) => `#${index.toString(16).padStart(6, '0')}`
    )
    const full = await memory.store.create('Full', colors)
    await expect(memory.store.addColor(full.id, '#ffffff')).rejects.toThrow('at most')
  })

  it.each([
    new HostFailure({
      code: 'permission-denied',
      message: 'Cannot find access permission',
      paths: [],
      causes: []
    }),
    new HostFailure({
      code: 'internal',
      message: 'Missing storage connection',
      paths: [],
      causes: []
    }),
    new HostFailure({
      code: 'cancelled',
      message: 'Palette not found during cancellation',
      paths: [],
      causes: []
    }),
    new Error('No such file operation is available'),
    new Error('permission denied')
  ])('does not overwrite a palette after a non-missing error: %s', async error => {
    const write = vi.fn(async () => {})
    const store = createTexturePaletteStore({
      read: async () => {
        throw error
      },
      write
    })
    await expect(store.load()).rejects.toBe(error)
    await expect(store.create('New palette', ['#ff0000'])).rejects.toBe(error)
    expect(write).not.toHaveBeenCalled()
  })

  it('creates a palette after a typed missing-file error with an opaque message', async () => {
    const write = vi.fn(async () => {})
    const store = createTexturePaletteStore(
      {
        read: async () => {
          throw new HostFailure({
            code: 'not-found',
            message: '見つからない',
            paths: [],
            causes: []
          })
        },
        write
      },
      () => 'new'
    )
    await store.load()
    expect(store.palettes[0]()).toEqual([])
    await store.create('New palette', ['#ff0000'])
    expect(write).toHaveBeenCalledOnce()
  })

  it.each([
    ['not JSON', '{ "version": 1, "palettes": [', 'is not valid JSON'],
    ['another version', JSON.stringify({ version: 2, palettes: [] }), 'unsupported format'],
    [
      'an invalid palette',
      JSON.stringify({ version: 1, palettes: [{ id: 'one', name: 'Warm', colors: ['red'] }] }),
      'an invalid color'
    ]
  ])(
    'keeps a palette file that is %s instead of treating it as empty',
    async (_, source, message) => {
      const memory = memoryStore(source)
      await expect(memory.store.load()).rejects.toThrow(message)
      expect(memory.store.palettes[0]()).toEqual([])
      await expect(memory.store.create('New palette', ['#ff0000'])).rejects.toThrow(message)
      expect(memory.writes).toEqual([])
      expect(memory.source()).toBe(source)
    }
  )
})
