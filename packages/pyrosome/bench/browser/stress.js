import { install, meters, destroyDevice } from './meters'
import { Scene, PerspectiveCamera } from '../../../scene/src/index'
import { BedrockModelInstance } from '../../../model-viewer/lib/scene/BedrockModelInstance'
import { ViewportRenderer } from '../../../model-viewer/lib/scene/viewportRenderer'
import { createEntityTextureMaterial } from '../../../model-viewer/lib/entityTextureMaterial'
import { markPaint } from '../../../model-viewer/lib/scene/imageCache'
import { ParticleRenderOrder } from '../../../particle-renderer/src/particleRenderOrder'
import { createRenderer } from '../../../particle-renderer/src/particleRendering'
import { WorldFrame, openWorld, PAGE_WIDTH } from '../../src/world'
import { createDraftReader } from '../../../../apps/ide/app/shared/preview/documentFrames'
const frame = () => new Promise(r => requestAnimationFrame(r))
const canvas = () => Object.assign(document.createElement('canvas'), { width: 1280, height: 720 })
const image = () => ({ width: 16, height: 16, data: new Uint8Array(1024).fill(255) })
function particles(count) {
  const effects = []
  for (let k = 0; k < 4; k++) {
    const n = count / 4,
      active = Array.from({ length: n }, (_, slot) => ({ slot, activeIndex: slot }))
    const billboardBatch = createRenderer(image(), n, 'blend')
    billboardBatch.count = n
    const positions = new Float64Array(n * 3),
      order = new ParticleRenderOrder(),
      data = billboardBatch.data
    for (let i = 0; i < n; i++) {
      positions[3 * i] = (i % 100) - 50
      positions[3 * i + 1] = (Math.floor(i / 100) % 100) - 50
      data.set([0, 0, 0, 0, 0, 0, 1, 0.45, 0.45, 1, k / 4, 0.5, 0.5, 0, 0, 1, 1], i * 17)
    }
    effects.push({ billboardBatch, active, positions, order })
  }
  return {
    effects,
    step(t, camera, row) {
      let motion = 0,
        sort = 0,
        pack = 0
      for (const {
        billboardBatch: { data, count },
        active,
        positions,
        order
      } of effects) {
        const a = performance.now()
        for (let i = 0; i < count; i++) positions[3 * i + 2] = Math.sin(i * 1.71 + t) * 32
        const b = performance.now()
        const sorted = order.sort(active, count, camera, positions)
        const c = performance.now()
        for (let i = 0; i < count; i++) {
          const j = sorted[i].slot * 3
          data[17 * i] = positions[j]
          data[17 * i + 1] = positions[j + 1]
          data[17 * i + 2] = positions[j + 2]
        }
        motion += b - a
        sort += c - b
        pack += performance.now() - c
      }
      row.motion = motion
      row.sort = sort
      row.pack = pack
    }
  }
}
async function terrain(target, n) {
  const pass = await openWorld(target),
    f = new WorldFrame(),
    regions = Math.ceil(n / PAGE_WIDTH)
  const atlas = {
    ...image(),
    pixels: new Uint8Array(16384).fill(255),
    layers: 1,
    size: 64,
    uploaded: 1,
    colors: new Uint8Array(16384),
    table: new Uint8Array(16384),
    version: 1
  }
  atlas.table[4] = 1
  const page = new Uint32Array(4 * PAGE_WIDTH),
    edit = new Uint32Array(4),
    origins = new Int32Array(1024 * Math.ceil(regions / 256))
  const bucket = { firsts: new Int32Array(1), counts: new Int32Array([PAGE_WIDTH * 6]), length: 1 }
  for (let i = 0; i < 16; i += 5) f.data[i] = f.data[i + 16] = 1
  f.data[16] = f.data[21] = 1 / 512
  f.data[43] = 2000
  f.data.fill(1, 44)
  for (let i = 0; i < PAGE_WIDTH; i++)
    page.set([(i % 64) << 20, 0x10000 + ((i >> 6) << 4), 0x100010, 0xff05], 4 * i)
  function stream(r) {
    origins[4 * r] = ((r % 16) - 8) * 64
    origins[4 * r + 1] = ((r >> 4) - 8) * 32
    pass.origins(origins, r)
    for (let j = 3; j < page.length; j += 4) page[j] = 0xff05 | (r << 16)
    pass.page(r, 1)
    pass.upload(r, 0, page)
  }
  for (let r = 0; r < regions; r++) stream(r)
  return {
    step(i) {
      const r = i % regions
      f.words[32] = i
      pass.page(r, 0)
      stream(r)
      for (let k = 0; k < 4; k++) edit[k] = page[k]
      edit[3] ^= 0x5500
      pass.upload(r, 0, edit)
      pass.begin(f, atlas)
      for (let j = 0; j < regions; j++) pass.draw(j, bucket, 0)
      pass.end()
    },
    dispose: () => pass.dispose()
  }
}
function pixels(c) {
  const copy = canvas(),
    ctx = copy.getContext('2d')
  ctx.drawImage(c, 0, 0)
  const data = ctx.getImageData(0, 0, c.width, c.height).data
  let hash = 0,
    visible = 0
  for (let i = 0; i < data.length; i++) {
    hash = Math.imul(hash ^ data[i], 16777619)
    if (i % 4 === 3 && data[i]) visible++
  }
  if (!visible) throw Error('Blank frame')
  return [hash, visible]
}
window.install = install
window.stress = async function (backend, kind, n, frames, aa = false, recover = false) {
  const combined = kind === 'combined',
    crowd = kind === 'crowd',
    sparse = kind === 'sparse',
    model = combined || sparse || crowd || kind === 'model'
  const target = canvas(),
    worldCanvas = canvas(),
    views = [],
    scene = new Scene(),
    camera = new PerspectiveCamera(55, 16 / 9, 0.1, 2000)
  const rigs = [],
    bones = [],
    texture = { image: image(), version: 0 },
    material = createEntityTextureMaterial(texture, 'cutout'),
    binding = { material, key: 'one' }
  const source = {
    description: { identifier: 'geometry.stress', texture_width: 16, texture_height: 16 },
    bones: []
  }
  const changed = [{ kind: 'cube-geometry', bone: 'b0', cube: 0 }]
  const read = createDraftReader(),
    doc = {}
  let restored
  const start = performance.now()
  const renderer =
    kind === 'world'
      ? null
      : new ViewportRenderer(target, { share: false, antialias: aa, restored: () => restored() })
  if (renderer) views.push(target)
  const world =
    combined || kind === 'world' ? await terrain(worldCanvas, combined ? 262144 : n) : null
  if (world) views.push(worldCanvas)
  const sprites = combined || kind === 'particles' ? particles(n) : undefined
  if (model) {
    const per = crowd ? 16 : sparse ? 8 : 50
    for (let i = 0; i < n; i += per) {
      const name = 'b' + i,
        cubes = []
      for (let j = i; j < Math.min(n, i + per); j++)
        cubes.push({
          origin: [(j % 200) - 100, (Math.floor(j / 200) % 110) - 55, -Math.floor(j / 22000) * 2],
          size: [1, 1, 1],
          uv: [0, 0]
        })
      source.bones.push({ name, cubes, pivot: cubes[0].origin.slice() })
    }
    const add = geometry => {
      const rig = new BedrockModelInstance(geometry, () => binding)
      rigs.push(rig)
      scene.add(rig.root)
      for (const bone of rig.boneMap.values()) bones.push(bone)
    }
    if (crowd) for (const bone of source.bones) add({ ...source, bones: [bone] })
    else {
      add(source)
      add({ ...source, bones: source.bones.slice(0, 5) })
      add({ ...source, bones: source.bones.slice(-5) })
    }
  }
  await renderer?.ready
  if (renderer && backend === 'gpu' && !target.getContext('webgpu'))
    throw Error('Unexpected GL fallback')
  for (const v of views) document.body.append(v)
  const rect = { left: 0, top: 0, right: 1, bottom: 1 }
  function step(i, row, timer) {
    const t = i * 0.025
    camera.position.set(Math.sin(t) * 20, 0, 125)
    camera.lookAt(0, 0, 0)
    const change = performance.now()
    if (sparse) bones[64].rotation.y = t
    else for (let j = 0; j < bones.length; j++) bones[j].rotation.y = 0.1 * Math.sin(t + j)
    if (model && !crowd && !sparse) {
      source.bones[0].cubes[0].origin[0] = -100 + Math.sin(t)
      rigs[0].updateGeometry(source, changed)
      texture.image.data[0] = i & 255
      markPaint(texture, rect)
    }
    if (combined) read(doc, { revision: i + 1, source: '{"x":' + i + '}' })
    row.edit = performance.now() - change
    sprites?.step(t, camera.position, row)
    const a = performance.now()
    scene.updateMatrixWorld(true)
    const b = performance.now()
    renderer?.render(scene, camera, sprites)
    timer?.next(i - 12)
    world?.step(i)
    row.hierarchy = b - a
    row.submit = performance.now() - b
  }
  try {
    step(0, {})
    const open = performance.now() - start
    const before = views.map(pixels)
    if (recover && renderer && !world) {
      const ready = new Promise(r => (restored = r))
      if (backend === 'gpu') destroyDevice()
      else {
        const ext = target.getContext('webgl2').getExtension('WEBGL_lose_context')
        target.addEventListener(
          'webglcontextlost',
          () => setTimeout(() => ext.restoreContext(), 50),
          { once: true }
        )
        ext.loseContext()
      }
      await ready
      step(0, {})
      if (JSON.stringify(before) !== JSON.stringify(views.map(pixels)))
        throw Error('Loss changed frame')
    }
    for (let i = 0; i < 12; i++) {
      await frame()
      step(i, {})
    }
    const rows = Array.from({ length: frames }, () => ({})),
      timer = meters(frames, views, backend)
    await new Promise(resolve => (window.startTrace = resolve))
    let prev = await frame()
    for (let i = 0; i < frames; i++) {
      const now = await frame(),
        row = rows[i]
      timer.begin(i)
      const a = performance.now()
      step(i + 12, row, timer)
      row.cpu = performance.now() - a
      row.interval = now - prev
      prev = now
      timer.end(row)
    }
    await new Promise(resolve => (window.endTrace = resolve))
    await timer.finish(rows)
    step(frames + 12, {})
    const after = views.map(pixels)
    return { open, before, after, rows }
  } finally {
    for (const v of views) v.remove()
    renderer?.dispose()
    world?.dispose()
    for (const rig of rigs) rig.dispose()
    material.dispose()
  }
}
