import { createRoot, createSignal, flush } from '@solidjs/signals'
import { describe, expect, it } from 'vitest'
import { packRgba, type PackedColor } from '@salplabs/editor-texture/sprite'
import { createTexturePaletteStore } from '~/shared/assets/texturePalettes'
import { createStudioPalettes, movedIndex } from './studioPalettes'

function setup() {
  let source: string | undefined
  let id = 0
  const store = createTexturePaletteStore(
    {
      read: async () => {
        if (source == null) throw new DOMException('Missing palette', 'NotFoundError')
        return source
      },
      write: async next => {
        source = next
      }
    },
    () => `palette-${++id}`
  )
  const red = packRgba(255, 0, 0)
  const [textureColors, setTextureColors] = createSignal<readonly PackedColor[]>([red])
  const palettes = createRoot(() =>
    createStudioPalettes({ store: () => store, textureColors, setTextureColors })
  )
  flush()
  return { store, palettes, red, textureColors }
}

describe('studio palettes', () => {
  it('saves the shown colors as a project palette and edits it', async () => {
    const { store, palettes, red, textureColors } = setup()
    const blue = packRgba(0, 0, 255)
    expect(await palettes.create('Reds')).toBe(true)
    flush()
    expect(palettes.active()?.name).toBe('Reds')

    palettes.add(blue)
    await Promise.resolve()
    await new Promise(resolve => setTimeout(resolve))
    flush()
    expect(store.palettes[0]()[0]?.colors).toEqual(['#ff0000', '#0000ff'])
    expect(palettes.colors()).toEqual([red, blue])
    // The texture's own colors stay as they were.
    expect(textureColors()).toEqual([red])

    palettes.pick(null)
    flush()
    expect(palettes.colors()).toEqual([red])
  })

  it('changes the texture colors when no saved palette is shown', () => {
    const { palettes, red, textureColors } = setup()
    const green = packRgba(0, 255, 0)
    palettes.add(green)
    flush()
    expect(textureColors()).toEqual([red, green])
    palettes.remove(0)
    flush()
    expect(textureColors()).toEqual([green])
  })

  it('reorders and edits swatches of the texture colors in place', () => {
    const { palettes, red, textureColors } = setup()
    const green = packRgba(0, 255, 0)
    const blue = packRgba(0, 0, 255)
    palettes.add(green)
    flush()
    palettes.move(0, 1)
    flush()
    expect(textureColors()).toEqual([green, red])
    palettes.update(1, blue)
    flush()
    expect(textureColors()).toEqual([green, blue])
  })

  it('reorders a saved palette and writes an edited swatch once it settles', async () => {
    const { store, palettes } = setup()
    const green = packRgba(0, 255, 0)
    const blue = packRgba(0, 0, 255)
    await palettes.create('Ramp')
    palettes.add(green)
    await settle()
    palettes.move(1, 0)
    await settle()
    expect(store.palettes[0]()[0]?.colors).toEqual(['#00ff00', '#ff0000'])

    palettes.update(1, blue)
    flush()
    // The new color shows at once; the file follows when the edit settles.
    expect(palettes.colors()).toEqual([green, blue])
    expect(store.palettes[0]()[0]?.colors).toEqual(['#00ff00', '#ff0000'])
    await palettes.flush()
    flush()
    expect(store.palettes[0]()[0]?.colors).toEqual(['#00ff00', '#0000ff'])
    expect(palettes.colors()).toEqual([green, blue])
  })

  it('shows a reorder at once and lands an edit made meanwhile on the moved swatch', async () => {
    const { store, palettes, red } = setup()
    const green = packRgba(0, 255, 0)
    const blue = packRgba(0, 0, 255)
    await palettes.create('Ramp')
    palettes.add(green)
    await settle()
    const moving = palettes.move(0, 1)
    flush()
    expect(palettes.colors()).toEqual([green, red])
    // A second move waits for the first; the swatch edit queues behind it.
    expect(palettes.move(0, 1)).toBe(false)
    palettes.update(1, blue)
    flush()
    expect(palettes.colors()).toEqual([green, blue])
    expect(await moving).toBe(true)
    await palettes.flush()
    flush()
    expect(store.palettes[0]()[0]?.colors).toEqual(['#00ff00', '#0000ff'])
    expect(palettes.colors()).toEqual([green, blue])
  })

  it('keeps showing an earlier swatch edit until its write lands', async () => {
    const { store, palettes } = setup()
    const green = packRgba(0, 255, 0)
    const blue = packRgba(0, 0, 255)
    const white = packRgba(255, 255, 255)
    await palettes.create('Ramp')
    palettes.add(green)
    await settle()
    palettes.update(0, blue)
    palettes.update(1, white)
    flush()
    expect(palettes.colors()).toEqual([blue, white])
    await palettes.flush()
    await settle()
    expect(store.palettes[0]()[0]?.colors).toEqual(['#0000ff', '#ffffff'])
    expect(palettes.colors()).toEqual([blue, white])
  })
})

describe('movedIndex', () => {
  it('follows a swatch through a move and back', () => {
    expect([0, 1, 2, 3].map(index => movedIndex(index, 0, 2))).toEqual([2, 0, 1, 3])
    expect([2, 0, 1, 3].map(index => movedIndex(index, 2, 0))).toEqual([0, 1, 2, 3])
  })
})

async function settle() {
  await new Promise(resolve => setTimeout(resolve))
  flush()
}
