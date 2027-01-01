import { glWorld } from '../../src/worldGl'
import { gpuWorld } from '../../src/worldGpu'
import { glslFaceUv } from '../../src/blockUv'
import { WorldFrame } from '../../src/world'
import { gpuEntity } from '../../src/entityGpu'
import { glEntity } from '../../src/entityGl'
import { glTiles, gpuTiles } from '../../src/tiles'
import { gpuMaterial, glMaterial } from '../../src/material'
import { BILLBOARD_STRIDE } from '../../src/billboards'
import { createGlSurface } from '../../src/gl'
import { createBillboardSurface } from '../../src/gpu'

const frame = () => new Promise<number>(resolve => requestAnimationFrame(resolve))
const count = 10000
const stream = new Float32Array(count * BILLBOARD_STRIDE)
const matrix = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1])
const sprite = {
  width: 2,
  height: 2,
  data: new Uint8Array([255, 64, 16, 255, 0, 0, 0, 0, 16, 64, 255, 255, 255, 255, 255, 255])
}
const expected = [
  [12, 12, 255, 64, 16, 255],
  [20, 12, 0, 0, 0, 0],
  [12, 20, 16, 64, 255, 255],
  [20, 20, 255, 255, 255, 255],
  [1, 1, 0, 0, 0, 0]
]

async function bench(backend: 'gpu' | 'gl') {
  const open = performance.now()
  let lost = false
  const surface = await (backend === 'gpu' ? createBillboardSurface : createGlSurface)(
    320,
    200,
    () => {
      lost = true
    }
  )
  if (!surface) return null
  const other = surface.batch(sprite, 1, 'blend')
  const batch = surface.batch(sprite, 1, 'alpha')
  other.dispose()
  other.dispose()
  document.body.append(surface.canvas)
  const draw = (n: number) => {
    surface.begin()
    batch.draw(matrix, stream, n)
    surface.end()
  }
  try {
    stream.set([0, 0, 0, 0, 0, 0, 1, 0.5, 0.5, 1, 1, 1, 1, 0, 0, 1, 1])
    draw(1)
    const openMs = performance.now() - open
    const capture = document.createElement('canvas').getContext('2d', { willReadFrequently: true })!
    capture.imageSmoothingEnabled = false
    capture.drawImage(surface.canvas, 0, 0, 32, 32)
    for (const [x, y, ...rgba] of expected) {
      const pixel = capture.getImageData(x!, y!, 1, 1).data
      if (pixel.some((v, i) => Math.abs(v - rgba[i]!) > 1))
        throw new Error(`${backend} pixel ${x},${y} was ${pixel}, expected ${rgba}`)
    }
    for (let i = 0; i < count; i++) {
      stream.set(
        [
          ((i % 100) - 50) / 50,
          (Math.floor(i / 100) - 50) / 50,
          0,
          0,
          0,
          0,
          1,
          0.01,
          0.01,
          1,
          1,
          1,
          1,
          0,
          0,
          1,
          1
        ],
        i * BILLBOARD_STRIDE
      )
    }
    const submit = new Float64Array(120),
      intervals = new Float64Array(120)
    let last = await frame()
    for (let i = -20; i < submit.length; i++) {
      const now = await frame()
      const start = performance.now()
      matrix[12] = Math.sin(i * 0.05) * 0.1
      draw(count)
      if (i >= 0) {
        submit[i] = performance.now() - start
        intervals[i] = now - last
      }
      last = now
    }
    // Look straight down on the shared grid after a resize. The next
    // batch must restore its own pipeline and blend/depth state.
    surface.canvas.width = surface.canvas.height = 64
    const down = new Float32Array([0.25, 0, 0, 0, 0, 0, -0.25, 0, 0, 0.25, 0, 0, 0, 0, 0, 1])
    surface.begin()
    surface.ground(down, new Float32Array([1, 4, 0, 1]))
    surface.end()
    capture.globalCompositeOperation = 'copy'
    capture.drawImage(surface.canvas, 0, 0)
    const grid = capture.getImageData(28, 32, 1, 1).data
    if (grid[3]! < 10 || grid[0]! < 200) throw new Error(backend + ' missing ground ' + grid)
    matrix[12] = 0
    stream.set([0, 0, 0, 0, 0, 0, 1, 0.5, 0.5, 1, 1, 1, 1, 0, 0, 1, 1])
    draw(1)
    capture.drawImage(surface.canvas, 0, 0)
    if (capture.getImageData(24, 24, 1, 1).data[0] !== 255)
      throw new Error('Batch lost after ground')
    await checkMaterial(backend)
    await checkTiles(backend)
    await checkWorld(backend)
    await checkEntity(backend, false)
    await checkEntity(backend, true)
    if (lost) throw new Error('Device lost')
    submit.sort()
    intervals.sort()
    return {
      openMs,
      submitP50: submit[59],
      submitP95: submit[113],
      submitP99: submit[118],
      intervalP95: intervals[113],
      bytes: stream.byteLength
    }
  } finally {
    matrix[12] = 0
    batch.dispose()
    surface.canvas.remove()
    surface.dispose()
  }
}
Object.assign(window, { bench: Object.assign(bench, { isReady: true }) })

async function checkMaterial(backend: 'gpu' | 'gl') {
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = 128
  const ctx = document.createElement('canvas').getContext('2d', { willReadFrequently: true })!
  const pass = await (backend === 'gpu' ? gpuMaterial : glMaterial)(canvas, () => {
    throw new Error('material device lost')
  })
  if (!pass) throw new Error('No material pass')
  const p = new Float32Array(52)
  p.set([
    1, 0, 0, 3.5, 0, 1, 0, 3.5, 0, 0, 1, 0, 0, 0, 2.8, 1.35, 1, 0.04, 2, 2, 0.5, 0.5, 0.16, 129, 1,
    1, 1, 1
  ])
  p[32] = 0.5
  p[48] = 1
  const pixels = { width: 2, height: 4, data: new Uint8ClampedArray(32) }
  pixels.data.set([255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 255, 255], 16)
  function sample(x: number, y: number, rgba: number[]) {
    const pixel = ctx.getImageData(x, y, 1, 1).data
    if (pixel.some((v, i) => Math.abs(v - rgba[i]!) > 2))
      throw new Error(backend + ' material ' + p[23] + ' received ' + pixel + ' expected ' + rgba)
  }
  try {
    pass.upload(0, pixels, 0)
    pass.draw(p)
    ctx.drawImage(canvas, 0, 0)
    sample(42, 42, [0, 0, 0, 0])
    pass.upload(0, pixels, 1)
    pass.upload(2, pixels, 1)
    pass.upload(3, pixels, 1)
    for (const mask of [129, 1, 5, 521, 1545]) {
      p[23] = mask
      pass.draw(p)
      ctx.clearRect(0, 0, 128, 128)
      ctx.drawImage(canvas, 0, 0)
      sample(
        42,
        42,
        mask === 129
          ? [255, 0, 0, 255]
          : mask === 1
            ? [255, 23, 23, 255]
            : mask === 5
              ? [255, 21, 22, 255]
              : [255, 4, 4, 255]
      )
      if (mask === 129) sample(42, 84, [0, 0, 255, 255])
    }
    // Change the right column only. The left column in the source is
    // deliberately wrong, so an accidental full upload cannot pass.
    pixels.data.fill(0)
    pixels.data.set([0, 0, 255, 255], 20)
    pixels.data.set([0, 255, 0, 255], 28)
    pass.upload(0, pixels, 1, { left: 1, top: 0, right: 2, bottom: 2 })
    p[23] = 129
    pass.draw(p)
    ctx.clearRect(0, 0, 128, 128)
    ctx.drawImage(canvas, 0, 0)
    sample(42, 42, [255, 0, 0, 255])
    sample(84, 42, [0, 0, 255, 255])
    sample(42, 84, [0, 0, 255, 255])
    sample(84, 84, [0, 255, 0, 255])
  } finally {
    pass.dispose()
  }
}

async function checkTiles(backend: 'gpu' | 'gl') {
  const canvas = document.createElement('canvas')
  const pass = await (backend === 'gpu' ? gpuTiles : glTiles)(canvas, () => {
    throw new Error('tile device lost')
  })
  if (!pass) throw new Error('Missing tile pass')
  const ctx = document.createElement('canvas').getContext('2d', { willReadFrequently: true })!
  const vertices = new Float32Array([
    -0.75, -0.75, 0.5, 0, 1, 0, 0.75, -0.75, 0.5, 1, 1, 0, 0, 0.75, 0.5, 0.5, 0, 0
  ])
  const bytes = new Uint8Array(vertices.buffer)
  const indices = new Uint32Array([0, 1, 2])
  const pixels = new Uint8Array([0, 0, 0, 255, 255, 64, 16, 128])
  try {
    for (const code of [1, 65, 129]) {
      canvas.width = canvas.height = code === 1 ? 32 : 64
      for (let i = 0; i < 3; i++) bytes.set([255, 255, 255, code], i * 24 + 20)
      pass.draw({
        vertices,
        count: 3,
        indices,
        solid: code === 129 ? 0 : 3,
        pixels,
        size: 1,
        layers: 2
      })
      ctx.clearRect(0, 0, 64, 64)
      ctx.drawImage(canvas, 0, 0)
      const pos = canvas.width / 2
      const pixel = ctx.getImageData(pos, pos, 1, 1).data
      const expected = [255, 64, 16, code === 129 ? 128 : 255]
      if (pixel.some((v, i) => Math.abs(v - expected[i]!) > 3))
        throw new Error(backend + ' tile ' + code + ' received ' + pixel)
      if (ctx.getImageData(0, 0, 1, 1).data[3] !== 0)
        throw new Error('Expected transparent background')
      if (!canvas.toDataURL().startsWith('data:image/png')) throw new Error('Missing tile PNG')
    }
  } finally {
    pass.dispose()
  }
}

async function checkEntity(backend: 'gpu' | 'gl', aa: boolean) {
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = 32
  const pass = await (backend === 'gpu' ? gpuEntity : glEntity)(
    canvas,
    true,
    () => {
      throw new Error('Entity device lost')
    },
    aa
  )
  if (!pass) throw new Error('Missing entity pass')
  const ctx = document.createElement('canvas').getContext('2d', { willReadFrequently: true })!
  const mesh = {
    positions: new Float32Array([-0.5, -0.5, 0, 0.5, -0.5, 0, -0.5, 0.5, 0, 0.5, 0.5, 0]),
    normals: new Float32Array([0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0]),
    uvs: new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]),
    indices: new Uint32Array([0, 1, 2, 2, 1, 3]),
    bones: new Uint16Array([1, 1, 1, 1]),
    pose: new Float32Array(24),
    visibility: new Uint8Array([0, 255])
  }
  mesh.pose.set([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0], 12)
  const params = new Float32Array(56)
  for (let i = 0; i < 32; i += 16) for (let j = 0; j < 16; j += 5) params[i + j] = 1
  params.set([0, 0, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1], 32)
  params[52] = 1
  const item = {
    mesh,
    params,
    images: [sprite],
    first: 0,
    count: 6,
    blend: false,
    cull: true,
    mirrored: false
  }
  const list = [item]
  function draw() {
    pass!.draw(list)
    ctx.globalCompositeOperation = 'copy'
    ctx.drawImage(canvas, 0, 0)
  }
  function pixel(x: number, y: number, rgba: number[]) {
    const value = ctx.getImageData(x, y, 1, 1).data
    if (value.some((v, i) => Math.abs(v - rgba[i]!) > 2))
      throw new Error(backend + ' entity ' + x + ',' + y + ' got ' + value + ' expected ' + rgba)
  }
  try {
    draw()
    for (const [x, y, ...rgba] of expected) pixel(x!, y!, rgba)
    // Check every texel, including the transparent surround and both poses.
    // Mirroring reverses winding. Integer boundaries avoid AA coverage ambiguity.
    for (const mirror of [true, false]) {
      item.mirrored = mirror
      params[0] = mirror ? -1 : 1
      mesh.pose[15] = mirror ? 0.25 : 0
      draw()
      const frame = ctx.getImageData(0, 0, 32, 32).data
      for (let y = 0; y < 32; y++)
        for (let x = 0; x < 32; x++) {
          const u = mirror ? 27 - x : x
          const sample =
            expected[
              u < 8 || u >= 24 || y < 8 || y >= 24 ? 4 : (u >= 16 ? 1 : 0) + (y >= 16 ? 2 : 0)
            ]!
          for (let c = 0; c < 4; c++)
            if (Math.abs(frame[(y * 32 + x) * 4 + c]! - sample[2 + c]!) > 2)
              throw Error(backend + ' unexpected entity coverage at ' + x + ',' + y)
        }
    }
    // A material swap keeps the original mesh resident. Mutating its CPU
    // positions without an edit notification must not cause another upload.
    const positions = mesh.positions.slice()
    mesh.positions.fill(0)
    const replacement = { ...sprite, data: sprite.data.slice() }
    replacement.data.set([16, 64, 255, 255])
    item.images[0] = replacement
    pass.releaseModels([mesh], item.images)
    draw()
    pixel(12, 12, [16, 64, 255, 255])
    mesh.positions.set(positions)
    item.images[0] = sprite
    pass.releaseModels([mesh], item.images)
    const left = params.slice()
    left[12] = -0.5
    params[12] = 0.5
    list.push({ ...item, params: left })
    draw()
    pixel(4, 12, [255, 64, 16, 255])
    pixel(20, 12, [255, 64, 16, 255])
    list.pop()
    params[12] = 0
    mesh.visibility[1] = 0
    draw()
    pixel(12, 12, [0, 0, 0, 0])
    mesh.visibility[1] = 255
    mesh.pose[15] = 0.5
    item.images.push({ data: new Uint8Array([0, 0, 255, 128]), width: 1, height: 1 })
    params[53] = 1
    item.blend = true
    params[52] = 129
    draw()
    pixel(12, 12, [0, 0, 0, 0])
    pixel(20, 12, [127, 32, 136, 255])
    pixel(28, 12, [0, 0, 128, 128])
  } finally {
    pass.dispose()
  }
}

async function checkWorld(backend: 'gpu' | 'gl') {
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = 64
  const pass =
    backend === 'gpu'
      ? await gpuWorld(canvas, glslFaceUv(true))
      : glWorld(canvas, glslFaceUv(false))
  if (!pass) throw Error('World pass unavailable')
  const ctx = document.createElement('canvas').getContext('2d', { willReadFrequently: true })!
  const frame = new WorldFrame()
  frame.data.set([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1])
  frame.data.copyWithin(16, 0, 16)
  frame.data[43] = 500
  frame.data.fill(1, 44)
  const pixels = new Uint8Array(64 * 64 * 4)
  for (let i = 0; i < 4096; i++) pixels.set([255, 0, 0, 255], i * 4)
  const a = {
    pixels,
    layers: 1,
    size: 64,
    uploaded: 1,
    colors: new Uint8Array(16384),
    table: new Uint8Array(16384),
    version: 1
  }
  a.table[4] = 1
  pass.page(0, 1)
  pass.origins(new Int32Array(1024), 0)
  pass.upload(0, 0, new Uint32Array([0xfff80000, 0x1fff8, 0x00100010, 0xff05]))
  const shape = pass.shape()
  const vertices = new Float32Array(7 * 3)
  for (let i = 0; i < 3; i++) {
    vertices.set([i === 0 ? -8 : i === 1 ? 8 : 0, i === 2 ? 8 : -8, 0, 0, 0], 7 * i)
    new Uint32Array(vertices.buffer).set([0xff00ff00, 0], 7 * i + 5)
  }
  shape.update(vertices, new Uint32Array([0, 1, 2]))
  const batch = shape.instances(0, 0, 0, 1)
  batch.update(new Int16Array(3), 0, 3)
  for (let mode = 0; mode < 5; mode++) {
    pass.begin(frame, a)
    if (mode < 3)
      pass.draw(0, { firsts: new Int32Array(1), counts: new Int32Array([6]), length: 1 }, mode)
    else batch.draw(0, 3, 1, mode === 4)
    pass.end()
    ctx.globalCompositeOperation = 'copy'
    ctx.drawImage(canvas, 0, 0)
    const pixel = ctx.getImageData(32, 32, 1, 1).data

    const channel = mode < 3 ? 0 : 1
    if (pixel[channel]! < 220 || pixel[1 - channel]! > 5 || pixel[3]! < (mode === 2 ? 190 : 250))
      throw Error(`World mode ${mode} returned ${pixel}`)
  }
  // Start one quad into a page. Only the final quad in the next 16-bit
  // index window is visible. A stale shape index buffer or wrong base loses it.
  pass.page(0, 9)
  pass.upload(0, 16385, new Uint32Array([0xfff80000, 0x1fff8, 0x00100010, 0xff05]))
  pass.begin(frame, a)
  batch.draw(0, 3, 1, false)
  pass.draw(0, { firsts: new Int32Array([24]), counts: new Int32Array([16385 * 6]), length: 1 }, 0)
  pass.end()
  ctx.drawImage(canvas, 0, 0)
  const last = ctx.getImageData(32, 32, 1, 1).data
  if (last[0]! < 220 || last[1]! > 5) throw Error('Missing second terrain index window ' + last)
  // Compare whole and split ranges, including a partial AO change, a
  // hole and a replacement page. Vary the atlas so a stretched UV fails.
  const strip = new Uint32Array(32 * 4)
  for (let i = 0; i < 32; i++) strip.set([(i - 16) << 16, 0x1fff8, 0x100001, 0xff05], i * 4)
  a.pixels = pixels.slice()
  for (let i = 0; i < 4096; i++) a.pixels[i * 4 + 1] = (i % 64) * 4
  pass.page(0, 1)
  pass.upload(0, 0, strip)
  const render = (length: number) => {
    pass.begin(frame, a)
    pass.draw(
      0,
      {
        firsts: new Int32Array([0, 24 * 7]),
        counts: new Int32Array([length === 1 ? 192 : 42, 150]),
        length
      },
      0
    )
    pass.end()
    ctx.drawImage(canvas, 0, 0)
    return ctx.getImageData(0, 0, 64, 64).data
  }
  let previous: Uint8ClampedArray | undefined
  for (const i of [-1, 3, 28]) {
    if (i === 3) pass.upload(0, i, new Uint32Array([-13 << 16, 0x1fff8, 0x100001, 0x5505]))
    if (i === 28) pass.upload(0, i, new Uint32Array(4))
    const result = render(1),
      original = render(2)
    if (result.every((v, k) => v === previous?.[k]) || result.some((v, k) => v !== original[k]))
      throw Error('Terrain strip changed frame or missed edit ' + i)
    previous = result
  }
  batch.dispose()
  shape.dispose()
  pass.dispose()
}
