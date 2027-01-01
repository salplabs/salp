// Pass the path to a bundled src/sprite/index.ts (ES module). No browser or GPU needed.
import { gzipSync } from 'node:zlib'
import { readFileSync } from 'node:fs'
import { getHeapStatistics } from 'node:v8'
const file = process.argv[2]
const bundle = readFileSync(file)
console.log(file, bundle.length, gzipSync(bundle).length)
const {
  createSprite,
  TiledImage,
  SpriteDocument,
  SpriteRenderer,
  compositeFrame,
  spriteToStrip,
  spriteStripRegions,
  writeStripRegion
} = await import(file)
let uploaded = 0
globalThis.ImageData = class {
  constructor(data) {
    uploaded += data.byteLength
  }
}
const context = { putImageData() {}, fillRect() {} }
const canvas = () => ({ getContext: () => context })
globalThis.document = { createElement: canvas }
for (const [size, count] of [
  [16, 1],
  [512, 4],
  [2048, 8]
]) {
  const base = createSprite(size, size)
  const layers = Array.from({ length: count }, (_, i) => ({
    ...base.layers[0],
    id: 'l' + i,
    opacity: i ? 193 : 255,
    blend: i % 2 ? 'multiply' : 'normal'
  }))
  const cels = new Map()
  const bytes = new Uint8ClampedArray(size * size * 4).fill(171)
  for (const layer of layers)
    cels.set(layer.id + '/f1', { image: TiledImage.fromRgba(size, size, bytes) })
  const sprite = { ...base, layers, cels }
  const doc = new SpriteDocument(sprite)
  const renderer = new SpriteRenderer(canvas())
  renderer.setFrame(sprite, 'f1')
  const rect = { x: 1, y: 2, width: 1, height: 1 }
  const strip = new Uint32Array(spriteToStrip(sprite).rgba.buffer)
  const onion = { before: 'f2', after: 'f3' }
  function run(name, n, fn) {
    for (let i = 0; i < 8; i++) fn(i)
    global.gc()
    const times = new Float64Array(n)
    uploaded = 0
    const memory = process.memoryUsage()
    const allocated = getHeapStatistics().total_allocated_bytes
    for (let i = 0; i < n; i++) {
      const start = performance.now()
      fn(i)
      times[i] = performance.now() - start
    }
    const heap = (getHeapStatistics().total_allocated_bytes - allocated) / n
    global.gc()
    const retained = process.memoryUsage().arrayBuffers - memory.arrayBuffers
    times.sort()
    console.log(
      size,
      count,
      name,
      ...[0.5, 0.95, 1].map(q => times[Math.ceil(q * n) - 1].toFixed(5)),
      Math.round(heap),
      retained,
      uploaded / n
    )
  }
  run('sample', 500, i => {
    rect.x = i % size
    compositeFrame(sprite, 'f1', { rect })
  })
  run('stroke', 120, i => {
    const gesture = doc.begin('brush')
    gesture.pixels('l0', 'f1').set(1, 2, 0xff000000 + i)
    const change = gesture.commit()
    renderer.setFrame(sprite, 'f1', change.pixels[0].bounds)
    doc.undo()
    doc.redo()
  })
  run('strip', size > 512 ? 24 : 80, i => {
    const gesture = doc.begin('brush')
    gesture.pixels('l0', 'f1').set(1, 2, 0xff000000 + i)
    for (const { rect, pixels } of spriteStripRegions(sprite, gesture.commit()))
      writeStripRegion(strip, size, rect, pixels)
  })
  if (size <= 512) {
    renderer.setFrame(sprite, 'f1', undefined, onion)
    run('onion', 32, () => renderer.setFrame(sprite, 'f1', rect, onion))
  }
  run('unchanged', 100, () => renderer.setFrame(sprite, 'f1', null))
}
