// Bundle this file for Node with esbuild, then run with --expose-gc.
// Compare the previous flat implementation and the sparse one in the same engine.
import { getHeapStatistics } from 'node:v8'
import {
  createSprite,
  SpriteDocument,
  TiledImage,
  spriteToStrip,
  spriteStripRegions,
  patchSpriteStrip
} from '@salpland/editor-texture/sprite'
import { makeImageData } from '@salpland/asset-source/imageData'
import { StudioDelta } from './model/texturePixels'
import { createPixelPatchHistory } from './pixelHistory'

const sparse = process.argv[2] === 'sparse'
for (const [size, count] of [
  [16, 1],
  [512, 4],
  [2048, 8]
]) {
  const sprite = createSprite(size, size)
  const bytes = new Uint8ClampedArray(size * size * 4).fill(171)
  const layers = Array.from({ length: count }, (_, i) => ({
    ...sprite.layers[0],
    id: 'l' + i,
    opacity: i ? 193 : 255,
    blend: i % 2 ? 'multiply' : 'normal'
  }))
  const cels = new Map(
    layers.map(l => [l.id + '/f1', { image: TiledImage.fromRgba(size, size, bytes) }])
  )
  const doc = new SpriteDocument({ ...sprite, layers, cels })
  const history = createPixelPatchHistory()
  let current = {
    imageData: makeImageData(size, size, spriteToStrip(doc.sprite).rgba),
    contentRevision: 0
  }
  function edit() {
    const before = current
    const revision = before.contentRevision + 1
    const gesture = doc.begin('brush')
    gesture.pixels('l0', 'f1').set(revision % size, 2, 0xff000000 + revision)
    const change = gesture.commit()
    if (sparse)
      current = new StudioDelta(before, spriteStripRegions(doc.sprite, change)[0], revision)
    else {
      const strip = patchSpriteStrip(
        doc.sprite,
        { width: size, height: size, rgba: before.imageData.data },
        change
      )
      history.hintPatch(revision - 1, revision, strip.dirty)
      current = { imageData: makeImageData(size, size, strip.rgba), contentRevision: revision }
    }
    history.push({ before, after: current })
  }
  for (let i = 0; i < 8; i++) edit()
  void current.imageData
  const samples = [],
    bursts = []
  global.gc()
  const buffers = process.memoryUsage().arrayBuffers
  const allocated = getHeapStatistics().total_allocated_bytes
  for (let i = 0; i < 12; i++) {
    const start = performance.now()
    for (let j = 0; j < 8; j++) {
      const t = performance.now()
      edit()
      samples.push(performance.now() - t)
    }
    void current.imageData
    bursts.push(performance.now() - start)
  }
  const heap = Math.round((getHeapStatistics().total_allocated_bytes - allocated) / samples.length)
  global.gc()
  const retained = process.memoryUsage().arrayBuffers - buffers
  for (const [name, times] of [
    ['edit', samples],
    ['burst', bursts]
  ]) {
    times.sort((a, b) => a - b)
    console.log(
      process.argv[2],
      size,
      name,
      ...[0.5, 0.95, 1].map(q => times[Math.ceil(times.length * q) - 1].toFixed(5)),
      heap,
      retained
    )
  }
  const result = spriteToStrip(doc.sprite).rgba
  if (!Buffer.from(result).equals(Buffer.from(current.imageData.data))) throw Error('Wrong strip')
}
