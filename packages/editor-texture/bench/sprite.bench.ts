/**
 * CPU budgets of the redesigned document core:
 * opening pixels, compositing layers, and splitting and writing flipbook
 * strips. History is compared with today's editor in
 * `apps/ide/app/features/texture/textureHistory.bench.ts`.
 *
 * Run with `pnpm -C packages/editor-texture bench`.
 */
import { describe, test } from 'vite-plus/test'
import { computeFlipbookLayout } from '../src/flipbook'
import {
  applySpriteEdit,
  compositeFrame,
  createSprite,
  spriteFromTexture,
  spriteToStrip,
  TiledImage,
  type Sprite
} from '../src/sprite'
import { randomRgba } from '../src/sprite/testImages'

const RUN = { time: 400, warmupTime: 100, iterations: 10 }

for (const size of [1024, 4096]) {
  describe(`open a ${size}² texture`, () => {
    const rgba = randomRgba(size, size, size)
    test('tile RGBA bytes', async ({ bench }) => {
      await bench(`tile ${size}² RGBA`, () => {
        TiledImage.fromRgba(size, size, rgba)
      }).run(RUN)
    })
    test('read back RGBA bytes', async ({ bench }) => {
      const image = TiledImage.fromRgba(size, size, rgba)
      await bench(`untile ${size}² RGBA`, () => {
        image.toRgba()
      }).run(RUN)
    })
  })
}

/** `layers` layers of noise; upper layers translucent and blended. */
function layered(size: number, layers: number): Sprite {
  let sprite = createSprite(size, size, [
    TiledImage.fromRgba(size, size, randomRgba(size, size, 1))
  ])
  for (let index = 1; index < layers; index++) {
    sprite = applySpriteEdit(sprite, { kind: 'addLayer' })!
    const layerId = sprite.layers[index]!.id
    sprite = applySpriteEdit(sprite, {
      kind: 'setCel',
      layerId,
      frameId: 'f1',
      image: TiledImage.fromRgba(size, size, randomRgba(size, size, index + 1))
    })!
    sprite = applySpriteEdit(sprite, {
      kind: 'updateLayer',
      layerId,
      props: { opacity: 200, blend: index % 2 ? 'normal' : 'multiply' }
    })!
  }
  return sprite
}

for (const [size, layers] of [
  [256, 1],
  [256, 8],
  [2048, 8]
] as const) {
  describe(`composite ${layers} layer(s) at ${size}²`, () => {
    const sprite = layered(size, layers)
    const out = new Uint32Array(size * size)
    test('whole frame', async ({ bench }) => {
      await bench(`composite ${size}² × ${layers}`, () => {
        compositeFrame(sprite, 'f1', { out })
      }).run(RUN)
    })
    test('one dirty tile', async ({ bench }) => {
      const tile = new Uint32Array(32 * 32)
      await bench(`composite one 32² tile of ${size}² × ${layers}`, () => {
        compositeFrame(sprite, 'f1', { rect: { x: 64, y: 64, width: 32, height: 32 }, out: tile })
      }).run(RUN)
    })
  })
}

describe('composite 8 layers at 2048² over an opaque base', () => {
  const size = 2048
  const base = randomRgba(size, size, 1)
  for (let index = 3; index < base.length; index += 4) base[index] = 255
  const sprite = applySpriteEdit(layered(size, 8), {
    kind: 'setCel',
    layerId: 'l1',
    frameId: 'f1',
    image: TiledImage.fromRgba(size, size, base)
  })!
  const out = new Uint32Array(size * size)
  test('whole frame', async ({ bench }) => {
    await bench('composite 2048² × 8, opaque base', () => {
      compositeFrame(sprite, 'f1', { out })
    }).run(RUN)
  })
})

describe('flipbook strip, 64 frames of 64²', () => {
  const rgba = randomRgba(64, 64 * 64, 3)
  const layout = computeFlipbookLayout(64, 64 * 64, { flipbook_texture: 'textures/blocks/x' })
  const sprite = spriteFromTexture(64, 64 * 64, rgba, layout)
  test('split', async ({ bench }) => {
    await bench('split a strip into frames', () => {
      spriteFromTexture(64, 64 * 64, rgba, layout)
    }).run(RUN)
  })
  test('write', async ({ bench }) => {
    await bench('write frames back to a strip', () => {
      spriteToStrip(sprite)
    }).run(RUN)
  })
})
