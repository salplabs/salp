import { StudioDelta } from '../../app/features/texture/model/texturePixels'
import { createPixelPatchHistory } from '../../app/features/texture/pixelHistory'
import { encodeTextureFile } from '../../app/features/texture/textureEncode'
import { decodeImageBytes, encodeImageBytes } from '../../app/shared/image/imageCodec'

let responses = 0,
  stages
if (window.scheduler?.yield) {
  const yieldTask = scheduler.yield.bind(scheduler)
  scheduler.yield = async () => {
    const start = performance.now()
    const sample = stages
    await yieldTask()
    if (sample) sample.yieldMs += performance.now() - start
  }
}
const NativeWorker = window.Worker
window.Worker = class extends NativeWorker {
  constructor(...args) {
    super(...args)
    stages.spawn = performance.now()
    this.addEventListener('message', event => {
      if (event.data?.pixels) {
        responses++
        stages.receive = performance.now()
        Object.assign(stages, event.data.stages)
      }
    })
  }
  postMessage(message, transfer) {
    stages.send = performance.now()
    super.postMessage(message, transfer)
    stages.sent = performance.now()
  }
}
const frame = () => new Promise(resolve => requestAnimationFrame(() => resolve(performance.now())))
window.measure = async function (size, extension, threaded, noise = false, tiled = false) {
  const path = 'blocks/bench.' + extension
  const imageData = new ImageData(size, size)
  const data = imageData.data
  for (let i = 0; i < data.length; i += 4) {
    data[i] = i >>> 2
    data[i + 1] = i >>> 10
    data[i + 2] = i >>> 18
    data[i + 3] = i >>> 8
  }
  if (tiled) {
    // Repeated 64 × 8 blocks with changing colors and opacity.
    for (let y = 0; y < size; y++)
      for (let x = 0; x < size; x++) {
        const tile = (y >>> 3) * Math.ceil(size / 64) + (x >>> 6)
        const offset = (y * size + x) * 4
        data[offset] = tile & 255
        data[offset + 1] = (tile >>> 3) & 255
        data[offset + 2] = (tile * 71) & 255
        data[offset + 3] = tile % 3 ? 255 : 0
      }
  }
  if (noise) {
    let n = 1234567
    for (let i = 0; i < data.length; i += 4) {
      n ^= n << 13
      n ^= n >>> 17
      n ^= n << 5
      data[i] = n & 255
      data[i + 1] = (n >>> 8) & 255
      data[i + 2] = (n >>> 16) & 255
      data[i + 3] = n >>> 24
    }
  }
  const history = createPixelPatchHistory()
  const before = { imageData }
  const after = new StudioDelta(
    before,
    [0, size - 1].map(y => ({
      rect: { x: 1, y, width: 1, height: 1 },
      pixels: Uint32Array.of(0x00443322)
    })),
    1
  )
  history.push({ before, after })
  const signal = new AbortController().signal
  const prior = responses
  stages = { yieldMs: 0 }
  let last = await frame()
  const start = last
  let finished = false,
    worst = 0
  const monitor = (async () => {
    do {
      const t = await frame()
      worst = Math.max(worst, t - last)
      last = t
    } while (!finished)
  })()
  const result = threaded
    ? encodeTextureFile(path, after, signal)
    : encodeImageBytes(path, after.imageData)
  const dispatch = performance.now() - start
  const bytes = await result
  const elapsed = performance.now() - start
  finished = true
  await monitor
  if (threaded && responses === prior) throw Error('Worker fell back')
  if (threaded) {
    const original = await encodeImageBytes(path, after.imageData)
    if (original.length !== bytes.length) throw Error('Encoded length differs')
    for (let i = 0; i < original.length; i++)
      if (original[i] !== bytes[i]) throw Error('Encoded bytes differ')
  }
  const decoded = await decodeImageBytes(path, bytes)
  const expected = after.imageData.data
  for (let i = 0; i < expected.length; i++)
    if (decoded.data[i] !== expected[i]) throw Error('Changed sample ' + i)
  if (expected[4] !== 34 || expected[expected.length - size * 4 + 4] !== 34 || expected[7] !== 0)
    throw Error('Lost linked pixels')
  const { spawn, send, sent, receive, arrival, scanned, ready, encoded, wasm } = stages
  const profile = threaded
    ? {
        spawn: spawn ? spawn - start : 0,
        copy: send - (spawn ?? start) - stages.yieldMs,
        yieldMs: stages.yieldMs,
        transfer: sent - send,
        queue: Math.max(0, arrival - performance.timeOrigin - sent),
        init: ready - scanned,
        codec: encoded - ready + (scanned - arrival),
        wasm,
        back: Math.max(0, receive + performance.timeOrigin - encoded),
        finish: start + elapsed - receive
      }
    : undefined
  return { dispatch, elapsed, worst, bytes: bytes.length, ...profile }
}
