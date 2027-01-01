import {
  TiledImage,
  createSprite,
  SpriteDocument,
  SpriteRenderer,
  spriteStripRegions
} from '@salplabs/editor-texture/sprite'
import { createPixelPatchHistory } from '../../app/features/texture/pixelHistory'
import { StudioDelta } from '../../app/features/texture/model/texturePixels'
import { encodeTextureFile } from '../../app/features/texture/textureEncode'

let workerResponses = 0
if (window.Worker) {
  window.Worker = class extends window.Worker {
    constructor(...args) {
      super(...args)
      this.addEventListener('message', event => {
        if (event.data?.bytes) workerResponses++
      })
    }
  }
}

const canvas = document.querySelector('canvas')
const button = document.querySelector('button')
const status = document.querySelector('pre')
const size = 1024
const renderer = new SpriteRenderer(canvas)
const overlays = {
  grid: false,
  tileMode: false,
  selection: null,
  marquee: null,
  brush: null,
  mirrorX: false,
  mirrorY: false
}
const frame = () => new Promise(resolve => requestAnimationFrame(() => resolve(performance.now())))
const stats = values => {
  if (!values.length) return 'no samples'
  values.sort((a, b) => a - b)
  return (
    [0.5, 0.95, 1].map(q => values[Math.ceil(q * values.length) - 1].toFixed(2)).join(' / ') + ' ms'
  )
}
let active, point
async function run(touch) {
  if (active) return
  const controller = (active = new AbortController())
  button.disabled = true
  workerResponses = 0
  status.textContent = touch ? 'Keep drawing for five seconds…' : 'Running brush sweep…'
  try {
    const doc = new SpriteDocument(createSprite(size, size, [new TiledImage(size, size)]))
    const history = createPixelPatchHistory()
    let state = { imageData: new ImageData(size, size) }
    const side = canvas.clientWidth
    renderer.resize(side, side, devicePixelRatio)
    renderer.camera = { x: 0, y: 0, zoom: side / size }
    renderer.setFrame(doc.sprite, 'f1')
    renderer.draw(overlays)
    const gaps = [],
      draws = [],
      ages = [],
      encodes = []
    const start = await frame()
    let last = start,
      next = start + 400,
      revision = 0,
      job,
      error
    do {
      const now = await frame()
      controller.signal.throwIfAborted()
      gaps.push(now - last)
      last = now
      const t = (now - start) / 1000
      const sample = touch
        ? point
        : { x: 512 + 470 * Math.sin(t * 5), y: 512 + 470 * Math.sin(t * 7) }
      point = undefined
      if (sample) {
        const gesture = doc.begin('Brush')
        gesture
          .pixels('l1', 'f1')
          .fillRect(
            { x: Math.floor(sample.x) - 8, y: Math.floor(sample.y) - 8, width: 16, height: 16 },
            0xffedb540 + (revision % 128)
          )
        const change = gesture.commit()
        if (change) {
          const after = new StudioDelta(state, spriteStripRegions(doc.sprite, change), ++revision)
          history.push({ before: state, after })
          state = after
          renderer.setFrame(doc.sprite, 'f1', change.pixels[0].bounds)
          renderer.draw(overlays)
          const done = performance.now()
          draws.push(done - now)
          if (touch) ages.push(done - sample.time)
        }
      }
      if (now >= next && !job && revision) {
        next = now + 400
        const begin = performance.now()
        job = encodeTextureFile('sample.png', state, controller.signal)
          .then(
            () => encodes.push(performance.now() - begin),
            cause => {
              error = cause
            }
          )
          .finally(() => {
            job = undefined
          })
      }
    } while (last - start < 5000 && !error)
    await job
    if (error) throw error
    const hz = (1000 * gaps.length) / (last - start)
    status.textContent = [
      (touch ? 'Touch' : 'Sweep') + ' · ' + hz.toFixed(1) + ' Hz · DPR ' + devicePixelRatio,
      gaps.length + ' callbacks · ' + draws.length + ' edits · ' + encodes.length + ' PNGs',
      workerResponses + ' encoded in a worker',
      'Median / p95 / max',
      'Frame gap ' + stats(gaps),
      'Edit to draw ' + stats(draws),
      ...(touch ? ['Latest input to draw ' + stats(ages)] : []),
      'PNG ' + stats(encodes),
      gaps.filter(gap => gap > 12.5).length + ' gaps over 1.5 × 8.33 ms'
    ].join('\n')
  } catch (error) {
    status.textContent = String(error)
  } finally {
    controller.abort()
    active = point = undefined
    button.disabled = false
  }
}
button.onclick = () => run(false)
function sample(event) {
  const box = canvas.getBoundingClientRect()
  point = {
    x: ((event.clientX - box.left) * size) / box.width,
    y: ((event.clientY - box.top) * size) / box.height,
    time: event.timeStamp
  }
}
canvas.onpointerdown = event => {
  if (active) return
  canvas.setPointerCapture(event.pointerId)
  sample(event)
  void run(true)
}
canvas.onpointermove = event => {
  if (canvas.hasPointerCapture(event.pointerId)) sample(event)
}
document.onvisibilitychange = () => {
  if (document.hidden) active?.abort('Interrupted. Run again with this page visible.')
}
