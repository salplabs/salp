import { expect, it, vi } from 'vitest'
import type { BlockTextureStore, LoadedBlockTexture } from './blockTextures'
import { createBlockIconCache } from './blockIcons'
import type { StudioBlock } from './studioTypes'

const block = (name: string) => ({ name: `minecraft:${name}`, states: {}, version: 1 })
const settle = async () => {
  for (let step = 0; step < 6; step++) await Promise.resolve()
}

/** A store whose model lookups wait until released; blocks without one have no textures. */
function store() {
  const held: Array<() => void> = []
  const fake = {
    model: vi.fn(
      (_block: StudioBlock) => new Promise<null>(resolve => held.push(() => resolve(null)))
    ),
    load: vi.fn(async () => null)
  }
  return { store: fake as unknown as BlockTextureStore, fake, held }
}

it('renders a few icons at once, newest requests first', async () => {
  const test = store()
  const icons = createBlockIconCache(test.store, { concurrency: 2 })
  const rendered = ['stone', 'dirt', 'sand', 'clay'].map(name => icons.icon(block(name)))
  await settle()
  expect(test.fake.model.mock.calls.map(([entry]) => entry.name)).toEqual([
    'minecraft:stone',
    'minecraft:dirt'
  ])
  test.held.shift()!()
  await settle()
  // The newest waiting request (the card that appeared last) starts next.
  expect(test.fake.model.mock.calls.at(-1)![0]!.name).toBe('minecraft:clay')
  while (test.held.length) {
    test.held.shift()!()
    await settle()
  }
  expect(await Promise.all(rendered)).toEqual([null, null, null, null])
})

it('keeps a bounded number of icons, dropping the least recently used', async () => {
  const test = store()
  const icons = createBlockIconCache(test.store, { size: 2, concurrency: 8 })
  void icons.icon(block('stone'))
  void icons.icon(block('dirt'))
  void icons.icon(block('stone'))
  void icons.icon(block('sand'))
  await settle()
  expect(test.fake.model).toHaveBeenCalledTimes(3)
  // Stone was used again after dirt, so dirt was dropped.
  void icons.icon(block('stone'))
  void icons.icon(block('dirt'))
  await settle()
  expect(test.fake.model.mock.calls.map(([entry]) => entry.name)).toEqual([
    'minecraft:stone',
    'minecraft:dirt',
    'minecraft:sand',
    'minecraft:dirt'
  ])
})

it('drops queued renders when cleared', async () => {
  const test = store()
  const icons = createBlockIconCache(test.store, { concurrency: 1 })
  void icons.icon(block('stone'))
  const queued = icons.icon(block('dirt'))
  await settle()
  icons.clear()
  expect(await queued).toBeNull()
  test.held.shift()!()
  await settle()
  expect(test.fake.model).toHaveBeenCalledOnce()
})

it('ignores a delayed color from the previous block library', async () => {
  const { store: textures } = store()
  const previous = Promise.withResolvers<LoadedBlockTexture | null>()
  vi.mocked(textures.load).mockReturnValueOnce(previous.promise)
  const icons = createBlockIconCache(textures)
  const redraw = vi.fn()
  expect(icons.color(block('stone'), redraw)).toBeNull()
  icons.clear()
  previous.resolve({ color: 0xffffff } as LoadedBlockTexture)
  await settle()
  expect(redraw).not.toHaveBeenCalled()
  expect(icons.color(block('stone'))).toBeNull()
})
