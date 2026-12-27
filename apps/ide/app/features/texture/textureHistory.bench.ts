/**
 * Undo history: today's `PixelPatchHistory` against the redesign's
 * `SpriteDocument`, on the same texture and
 * the same 3×3 brush stroke, at shallow and deep history.
 *
 * `PixelPatchHistory` diffs whole images on push and rebuilds states by
 * replaying every entry from its base on undo and redo. `SpriteDocument`
 * swaps the tiles a gesture replaced. Only history work is timed: no canvas
 * upload, preview encoding or resource commit, which add to both.
 *
 * Run with `pnpm -C apps/ide exec vp test bench --project node app/features/texture/textureHistory.bench.ts --run`.
 */
import { describe, test } from 'vite-plus/test'
import { cloneImageData, makeImageData } from '@salpland/asset-source/imageData'
import { createSprite, packRgba, SpriteDocument, TiledImage } from '@salpland/editor-texture/sprite'
import { createPixelPatchHistory, type PixelPatchHistory } from './pixelHistory'
import type { TextureResourceState } from './textureEditorResource'

const STROKE_DABS = 64
const RED = packRgba(255, 0, 0)

function noise(size: number): Uint8ClampedArray {
  const bytes = new Uint8ClampedArray(size * size * 4)
  let state = 0x2f6b4a1
  for (let index = 0; index < bytes.length; index++) {
    state ^= state << 13
    state ^= state >>> 17
    state ^= state << 5
    bytes[index] = state & 0xff
  }
  return bytes
}

/** A diagonal stroke of 3×3 dabs, as (x, y) of each painted pixel. */
function strokePixels(size: number, offset: number): [number, number][] {
  const pixels: [number, number][] = []
  for (let dab = 0; dab < STROKE_DABS; dab++) {
    const cx = (offset + dab * 3) % (size - 3)
    const cy = (offset * 7 + dab * 2) % (size - 3)
    for (let dy = 0; dy < 3; dy++) for (let dx = 0; dx < 3; dx++) pixels.push([cx + dx, cy + dy])
  }
  return pixels
}

function state(imageData: ImageData): TextureResourceState {
  return { imageData, contentRevision: 0 }
}

function painted(base: ImageData, offset: number): ImageData {
  const next = cloneImageData(base)
  for (const [x, y] of strokePixels(base.width, offset))
    next.data.set([255, 0, 0, 255], (y * base.width + x) * 4)
  return next
}

/** Old history with `depth` strokes pushed, plus the states a further stroke moves between. */
function oldHistory(size: number, depth: number) {
  const history: PixelPatchHistory = createPixelPatchHistory()
  let current = makeImageData(size, size, noise(size))
  for (let step = 0; step < depth; step++) {
    const next = painted(current, step)
    history.push({ before: state(current), after: state(next), label: 'Brush' })
    current = next
  }
  return { history, current, next: painted(current, depth) }
}

function newDocument(size: number, depth: number) {
  const document = new SpriteDocument(
    createSprite(size, size, [TiledImage.fromRgba(size, size, noise(size))])
  )
  for (let step = 0; step < depth; step++) stroke(document, size, step)
  return document
}

function stroke(document: SpriteDocument, size: number, offset: number) {
  const gesture = document.begin('Brush')
  const edit = gesture.pixels('l1', 'f1')!
  for (const [x, y] of strokePixels(size, offset)) edit.set(x, y, RED)
  gesture.commit()
}

for (const size of [256, 1024, 2048]) {
  for (const depth of [1, 50]) {
    describe(`${size}² texture, ${depth} strokes in history`, () => {
      test('undo then redo', async ({ bench }) => {
        const old = oldHistory(size, depth)
        await bench(`today: undo + redo`, () => {
          old.history.undo()
          old.history.redo()
        }).run({ time: 400, warmupTime: 100 })
        const document = newDocument(size, depth)
        await bench(`redesign: undo + redo`, () => {
          document.undo()
          document.redo()
        }).run({ time: 400, warmupTime: 100 })
      })

      test('commit a stroke then undo it', async ({ bench }) => {
        const old = oldHistory(size, depth)
        const before = state(old.current)
        const after = state(old.next)
        await bench(`today: push + undo`, () => {
          old.history.push({ before, after, label: 'Brush' })
          old.history.undo()
        }).run({ time: 400, warmupTime: 100 })
        const document = newDocument(size, depth)
        await bench(`redesign: paint + commit + undo`, () => {
          stroke(document, size, depth)
          document.undo()
        }).run({ time: 400, warmupTime: 100 })
      })
    })
  }
}
