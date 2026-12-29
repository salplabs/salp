import { SharedGlView } from '../../../model-viewer/lib/scene/sharedGl'
import { connectGpu, clock, shareFrames } from '@salpland/gpu'
import { Model } from '../../../model-viewer/lib/Model'
import skin from '../../../../apps/site/content/guides/custom-mob/pack/RP/textures/entity/overbite.png'
import { blocks } from './blocks'
import { populate } from './mobs'
import { install, meters, destroyDevice, geometryBytes, compilation } from './meters'
import { Scene, PerspectiveCamera } from '../../../scene/src/index'
import { compileBedrockGeometryAsync } from '../../../model-viewer/lib/core/compileAsync'
import {
  BoneColumns,
  RenderControllerRuntime
} from '../../../model-viewer/lib/Animations/renderControllers'
import { BedrockModelInstance } from '../../../model-viewer/lib/scene/BedrockModelInstance'
import { ViewportRenderer } from '../../../model-viewer/lib/scene/viewportRenderer'
import { createEntityTextureMaterial } from '../../../model-viewer/lib/entityTextureMaterial'
import { loadSharedImage, markPaint } from '../../../model-viewer/lib/scene/imageCache'
import { ParticleRenderOrder } from '../../../particle-renderer/src/particleRenderOrder'
import { createRenderer } from '../../../particle-renderer/src/particleRendering'
import { WorldFrame, openWorld, PAGE_WIDTH } from '../../src/world'
import { createDraftReader } from '../../../../apps/ide/app/shared/preview/documentFrames'
const frame = () => new Promise(r => requestAnimationFrame(r))
const canvas = () => Object.assign(document.createElement('canvas'), { width: 1280, height: 720 })
const image = () => ({ width: 16, height: 16, data: new Uint8Array(1024).fill(255) })
function spriteImage(colored) {
  const sprite = image()
  if (colored)
    for (let i = 0; i < 256; i++) {
      sprite.data[4 * i] = (i % 16) * 17
      sprite.data[4 * i + 1] = (i >> 4) * 17
      sprite.data[4 * i + 2] = 255 - (i % 16) * 17
      sprite.data[4 * i + 3] = 64 + (i % 8) * 25
    }
  return sprite
}
function particles(count, burst, colored) {
  const effects = []
  for (let k = 0; k < 4; k++) {
    const n = count / 4,
      slots = Uint32Array.from({ length: n }, (_, slot) => slot)
    const billboardBatch = createRenderer(spriteImage(colored), n, 'blend')
    billboardBatch.count = n
    const positions = new Float64Array(n * 3),
      order = new ParticleRenderOrder(),
      direct = burst && !!billboardBatch.writeCenters,
      data = direct ? billboardBatch.begin(n, n, true) : billboardBatch.data
    if (direct) data.set([0, 0, 0, 1, 0.45, 0.45, 1, k / 4, 0.5, 0.5, 0, 0, 1, 1])
    for (let i = 0; i < n; i++) {
      positions[3 * i] = (i % 100) - 50
      positions[3 * i + 1] = (Math.floor(i / 100) % 100) - 50
      if (!direct)
        data.set([0, 0, 0, 0, 0, 0, 1, 0.45, 0.45, 1, k / 4, 0.5, 0.5, 0, 0, 1, 1], i * 17)
    }
    effects.push({ direct, data, billboardBatch, slots, positions, order })
  }
  return {
    effects,
    step(t, camera, row) {
      let motion = 0,
        sort = 0,
        pack = 0
      for (const { billboardBatch, direct, data, slots, positions, order } of effects) {
        const count = billboardBatch.count
        const a = performance.now()
        for (let i = 0; i < count; i++) positions[3 * i + 2] = Math.sin(i * 1.71 + t) * 32
        const b = performance.now()
        const sorted = order.indices(count, count, camera, positions, slots)
        const c = performance.now()
        if (direct) billboardBatch.writeCenters(slots, sorted, positions, count)
        else
          for (let i = 0; i < count; i++) {
            const j = slots[sorted[i]] * 3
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
async function residentParticles(count, aa, flat, layered, mask, colored) {
  const { createGpuParticles } = await import('../../../particle-renderer/src/gpu')
  const { device, format } = await connectGpu()
  const texture = flat
    ? null
    : device.createTexture({
        size: [16, 16],
        format: 'rgba8unorm',
        usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING
      })
  if (texture)
    device.queue.writeTexture({ texture }, spriteImage(colored).data, { bytesPerRow: 64 }, [16, 16])
  const tint = k => [1, k / 4, 0.5, 0.5]
  const effects = Array.from({ length: layered ? 1 : 4 }, (_, k) => {
    const seeds = new Float32Array(count * 2)
    for (let i = 0; i < count / 4; i++) {
      seeds[i * 8] = (i % 100) - 50
      seeds[i * 8 + 1] = (Math.floor(i / 100) % 100) - 50
      seeds[i * 8 + 3] = 32 * Math.cos(i * 1.71)
      seeds[i * 8 + 7] = 32 * Math.sin(i * 1.71)
    }
    return {
      seeds,
      frequency: 1,
      acceleration: [0, 0, 0],
      extent: [0.45, 0.45],
      tint: tint(k),
      overlays: layered ? [tint(1), tint(2), tint(3)] : undefined
    }
  })
  const particles = await createGpuParticles(
    device,
    format,
    aa ? 4 : 1,
    texture?.createView() ?? null,
    effects,
    mask ? 'mask' : 'rgba'
  )
  return {
    particles,
    dispose() {
      particles.dispose()
      texture?.destroy()
    }
  }
}
async function terrain(target, n, withBlocks, shared, lost) {
  const pass = await openWorld(target, lost, shared?.acquire),
    f = new WorldFrame(),
    regions = Math.ceil(n / PAGE_WIDTH)
  const models = withBlocks ? blocks(pass) : undefined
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
  if (withBlocks) {
    // Look across the placed shapes and the 8 streamed rows behind them.
    f.data[16] = 1 / 256
    f.data[21] = 1 / 144
    f.data[26] = 1 / 8
    f.words[33] = -128
  }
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
    step(i, drawModels = true) {
      const r = i % regions
      f.words[32] = i
      if (withBlocks) f.words[35] = i * 16
      pass.page(r, 0)
      stream(r)
      for (let k = 0; k < 4; k++) edit[k] = page[k]
      edit[3] ^= 0x5500
      pass.upload(r, 0, edit)
      shared?.begin()
      pass.begin(f, atlas)
      for (let j = 0; j < regions; j++) pass.draw(j, bucket, 0)
      if (drawModels) models?.draw()
      pass.end()
      shared?.present()
    },
    dispose() {
      models?.dispose()
      pass.dispose()
    }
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
window.stress = async function (
  backend,
  kind,
  n,
  frames,
  aa = false,
  recover = false,
  host = false,
  readback = false,
  verify,
  probe
) {
  if (host) {
    if (!kind.startsWith('combined') || (backend === 'gl' && !aa))
      throw Error('Use combined or combinedBurst and --aa for the shared GL context')
    shareFrames()
  }
  const colored = kind === 'combinedColor' || kind === 'combinedColorGpu'
  if (colored) kind = kind === 'combinedColor' ? 'combined' : 'combinedGpu'
  const flat = kind === 'combinedFlat'
  const layered = kind === 'combinedLayers'
  const mask = kind === 'combinedMask'
  const resident = kind === 'combinedGpu' || flat || layered || mask
  if (resident && (backend !== 'gpu' || n % 4))
    throw Error('Use WebGPU and a multiple of four particles')
  const combined = kind === 'combined' || kind === 'combinedBurst' || resident,
    terrainOnly = kind === 'world' || kind === 'voxel',
    crowd = kind === 'crowd',
    sparse = kind === 'sparse',
    studio = kind === 'studio' || kind === 'studioWarm',
    worker = kind === 'worker',
    model = studio || combined || sparse || crowd || worker || kind === 'model'
  const target = canvas(),
    worldCanvas = canvas(),
    shared = host && backend === 'gl' ? new SharedGlView(worldCanvas, true) : undefined,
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
  let editor, paint, restored, controller, columns, passes, post, compiled, constructed
  const baseBytes = geometryBytes()
  const previous = compilation
  const start = performance.now()
  const renderer = terrainOnly
    ? null
    : new ViewportRenderer(target, { share: !!shared, antialias: aa, restored: () => restored() })
  if (renderer) views.push(target)
  let worldLost = false
  const openTerrain = () =>
    terrain(worldCanvas, combined ? 262144 : n, kind === 'voxel', shared, () => {
      worldLost = true
    })
  let world = combined || terrainOnly ? await openTerrain() : null
  if (world) views.push(worldCanvas)
  let gpu = resident ? await residentParticles(n, aa, flat, layered, mask, colored) : undefined
  const sprites =
    (combined && !resident) || kind === 'particles' || kind === 'burst'
      ? particles(n, kind === 'burst' || kind === 'combinedBurst', colored)
      : undefined
  const mobs = kind === 'mobs' ? await populate(scene, rigs, bones, n) : undefined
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
    if (studio) {
      // A single editable model goes through Model.create, including worker
      // dispatch, skin decode, alpha classification and material resolution.
      source.description.texture_width = source.description.texture_height = 128
      for (const bone of source.bones) {
        for (let i = 0; i < bone.cubes.length; i++) {
          const cube = bone.cubes[i]
          cube.size[1] += (i % 4) / 8
          cube.uv = [(i * 7) % 120, (i * 13) % 120]
          cube.mirror = !!(i & 1)
        }
      }
      editor = new Model(source, skin)
      await editor.create()
      scene.add(editor.getGroup())
      for (const bone of editor.getBoneMap().values()) bones.push(bone)
      const context = new OffscreenCanvas(128, 128).getContext('2d')
      context.drawImage(await loadSharedImage(skin), 0, 0)
      paint = context.getImageData(0, 0, 128, 128)
      editor.setTextureImage(paint)
      constructed = performance.now() - start
    } else if (crowd) for (const bone of source.bones) add({ ...source, bones: [bone] })
    else {
      if (worker) {
        const sent = performance.now()
        const pending = compileBedrockGeometryAsync(source)
        post = performance.now() - sent
        const result = await pending
        compiled = performance.now() - sent
        add(result)
      } else add(source)
      add({ ...source, bones: source.bones.slice(0, 5) })
      add({ ...source, bones: source.bones.slice(-5) })
      constructed = performance.now() - start
      if (!sparse) {
        const names = ['default', 'layer', 'trim']
        controller = new RenderControllerRuntime(
          {
            render_controllers: names,
            materials: { default: 'body' },
            textures: { default: 'skin' },
            geometry: { layer: 'overlay', trim: 'trim' }
          },
          Object.fromEntries(
            names.map(name => [
              name,
              {
                geometry: 'Geometry.' + name,
                materials: [{ '*': 'Material.default' }],
                textures: ['Texture.default']
              }
            ])
          ),
          { query: { hurt_time: 0, is_on_fire: 0 } }
        )
        columns = new BoneColumns(source.bones.map(b => b.name))
        passes = [
          new BoneColumns(columns.names.slice(0, 5)),
          new BoneColumns(columns.names.slice(-5))
        ]
      }
    }
  }
  await renderer?.ready
  if (renderer && backend === 'gpu' && !target.getContext('webgpu'))
    throw Error('Unexpected GL fallback')
  for (const v of views) document.body.append(v)
  const rect = { left: 0, top: 0, right: 1, bottom: 1 }
  function animate(t) {
    for (let j = 0; j < bones.length; j++) bones[j].rotation.y = 0.1 * Math.sin(t + j)
  }
  function step(i, row, timer, split = false) {
    const t = i * 0.025
    camera.position.set(Math.sin(t) * 20, 0, 125)
    camera.lookAt(0, 0, 0)
    const change = performance.now()
    if (sparse) bones[64].rotation.y = t
    else animate(t)
    if (controller) {
      const a = performance.now()
      const current = controller.draw(columns)
      if (current.passes.length !== 2) throw Error('Missing controller pass')
      for (let j = 0; j < 2; j++) current.passes[j].show(passes[j])
      row.controller = performance.now() - a
    }
    if (model && !crowd && !sparse) {
      source.bones[0].cubes[0].origin[0] = -100 + Math.sin(t)
      if (editor) {
        editor.updateGeometry(source, changed, { keepSelectionProxy: true })
        paint.data[0] = i & 255
        editor.setTextureImage(paint, rect)
      } else {
        rigs[0].updateGeometry(source, changed)
        texture.image.data[0] = i & 255
        markPaint(texture, rect)
      }
    }
    if (combined) read(doc, { revision: i + 1, source: '{"x":' + i + '}' })
    row.edit = performance.now() - change
    sprites?.step(t, camera.position, row)
    const a = performance.now()
    scene.updateMatrixWorld(true)
    const b = performance.now()
    renderer?.render(scene, camera, sprites, undefined, gpu?.particles, t)
    timer?.next(i - 12)
    if (!split) world?.step(i)
    row.hierarchy = b - a
    row.submit = performance.now() - b
  }
  try {
    const initial = {}
    const ready = performance.now() - start
    step(0, initial)
    const open = performance.now() - start
    // CDP excludes Wasm linear memory from backingStorageSize. Include
    // the whole page-rounded allocation, including unused tail space.
    if (gpu) initial.residentBytes = gpu.particles.bytes
    if (sprites)
      initial.streamBuffers = sprites.effects.reduce(
        (total, effect) => total + effect.data.buffer.byteLength,
        0
      )
    if (mobs || model) {
      initial.cubes = mobs?.cubes ?? n
      initial.bufferBytes = geometryBytes() - baseBytes
    }
    const transfer = compilation !== previous ? compilation : undefined
    if ((studio || worker) && n >= 2000 && !transfer) throw Error('Missing geometry worker reply')
    if (verify) {
      const control = particles(n, true, colored)
      for (let i = 0; i < frames; i++) {
        step(i, {})
        verify(target, () => {
          control.step(i * 0.025, camera.position, {})
          renderer.render(scene, camera, control)
        })
      }
      return
    }
    const before = views.map(pixels)
    if (probe === 'cold') {
      window.coldStats = { ready, submitted: open, verified: performance.now() - start }
      await new Promise(resolve => (window.firstDraw = resolve))
    }
    if (kind === 'voxel') {
      world.step(0, false)
      if (pixels(worldCanvas)[0] === before[0][0]) throw Error('No visible block models')
    }
    if (recover && renderer && (!world || shared || backend === 'gpu')) {
      const ready = new Promise(r => (restored = r))
      if (backend === 'gpu') destroyDevice()
      else {
        const source = shared?.source ?? target
        const ext = source.getContext('webgl2').getExtension('WEBGL_lose_context')
        source.addEventListener(
          'webglcontextlost',
          () => setTimeout(() => ext.restoreContext(), 50),
          { once: true }
        )
        ext.loseContext()
      }
      await ready
      if (gpu) {
        gpu.dispose()
        gpu = await residentParticles(n, aa, flat, layered, mask, colored)
      }
      if (world) {
        if (!worldLost) throw Error('Terrain and model did not share graphics loss')
        world.dispose()
        world = await openTerrain()
      }
      step(0, {})
      if (JSON.stringify(before) !== JSON.stringify(views.map(pixels)))
        throw Error('Loss changed frame')
    }
    for (let i = 0; i < 12; i++) {
      await frame()
      step(i, {})
    }
    const rows = Array.from({ length: frames }, () => ({})),
      timer = meters(frames, shared ? [shared.source] : views, backend)
    await new Promise(resolve => (window.startTrace = resolve))
    // A separate blocking diagnostic forces both visible outputs through the
    // same readback path. It includes the cost of the readback itself.
    const sink = readback ? canvas().getContext('2d', { willReadFrequently: true }) : null
    const fingerprints = []
    let prev = await frame()
    let started,
      now,
      i = 0
    function modelFrame(time) {
      now = time
      timer.begin(i)
      started = performance.now()
      if (probe === 'driver') {
        const row = rows[i]
        row.controller = performance.now() - started
        row.edit = performance.now() - started
        timer.next(i)
        row.hierarchy = performance.now() - started
        row.submit = performance.now() - started
      } else step(i + 12, rows[i], timer, true)
    }
    function terrainFrame() {
      const start = performance.now()
      if (probe !== 'driver') world.step(i + 12)
      rows[i].submit += performance.now() - start
    }
    for (; i < frames; i++) {
      if (host) {
        // Resolve after both clients so timing includes the queue submission
        // at the end of the scheduler's synchronous callback.
        await new Promise(resolve => {
          clock.requestAnimationFrame(modelFrame)
          clock.requestAnimationFrame(terrainFrame)
          clock.requestAnimationFrame(resolve)
        })
      } else {
        now = await frame()
        timer.begin(i)
        started = performance.now()
        step(i + 12, rows[i], timer)
      }
      const row = rows[i]
      row.cpu = performance.now() - started
      row.interval = now - prev
      prev = now
      timer.end(row)
      if (sink) {
        const outputs = views.map(view => {
          sink.globalCompositeOperation = 'copy'
          sink.drawImage(view, 0, 0)
          return sink.getImageData(0, 0, view.width, view.height).data
        })
        row.ready = performance.now() - started
        for (const data of outputs) {
          let hash = 0
          for (let k = 0; k < data.length; k += 97) hash = Math.imul(hash ^ data[k], 16777619)
          fingerprints.push(hash)
        }
      }
    }
    await new Promise(resolve => (window.endTrace = resolve))
    await timer.finish(rows)
    step(frames + 12, {})
    const after = views.map(pixels)
    return {
      open,
      opening: { post, compiled, constructed, initial, transfer },
      before,
      after,
      fingerprints,
      rows
    }
  } finally {
    for (const v of views) v.remove()
    gpu?.dispose()
    renderer?.dispose()
    world?.dispose()
    shared?.dispose()
    for (const rig of rigs) rig.dispose()
    editor?.dispose()
    mobs?.dispose()
    material.dispose()
  }
}

// Two consumers follow the same model. The second skips a pose and a paint.
// A newly opened third surface always performs a full upload.
window.checkConsumers = async function (backend, aa) {
  const fail = backend === 'fail'
  let warnings = 0
  const warn = console.warn
  console.warn = (...args) => {
    if (String(args[0]).includes('Pyrosome')) warnings++
    else warn(...args)
  }
  if (fail)
    GPUDevice.prototype.createRenderPipelineAsync = async () => {
      throw Error('forced pipeline rejection')
    }
  if (backend === 'gl') Object.defineProperty(navigator, 'gpu', { value: undefined })
  const scene = new Scene(),
    camera = new PerspectiveCamera(55, 1, 0.1, 100)
  camera.position.z = 6
  const texture = { image: image(), version: 0 },
    material = createEntityTextureMaterial(texture, 'cutout')
  const data = texture.image.data
  for (let i = 0; i < 256; i++) {
    data[i * 4] = (i * 19) & 255
    data[i * 4 + 1] = i
    if (i % 11 === 0) data[i * 4 + 3] = 0
  }
  const cube = { origin: [-2, -2, -2], size: [4, 4, 4], uv: [0, 0] }
  const source = {
    description: { identifier: 'geometry.paint', texture_width: 16, texture_height: 16 },
    bones: [
      {
        name: 'joint',
        cubes: [
          cube,
          ...Array.from({ length: 31 }, (_, i) => ({ ...cube, origin: [100 + i * 5, 0, 0] }))
        ]
      }
    ]
  }
  const rig = new BedrockModelInstance(source, () => ({ material, key: 'one' }))
  scene.add(rig.root)
  const views = [],
    renderers = []
  async function add() {
    const c = canvas()
    c.width = c.height = 128
    views.push(c)
    const renderer = new ViewportRenderer(c, { share: false, antialias: aa })
    renderers.push(renderer)
    await renderer.ready
    if (!c.getContext(backend === 'gpu' ? 'webgpu' : 'webgl2')) throw Error('Wrong backend')
  }
  function draw(i) {
    scene.updateMatrixWorld(true)
    renderers[i].render(scene, camera)
    return pixels(views[i])[0]
  }
  try {
    await add()
    await add()
    const first = draw(0)
    if (draw(1) !== first) throw Error('Initial views differ')
    const original = data.slice()
    const bone = rig.boneMap.get('joint')
    bone.rotation.y = 0.35
    for (const x of [0, 8]) {
      for (let y = 0; y < 16; y++) for (let j = x; j < x + 8; j++) data[(16 * y + j) * 4] = 0
      markPaint(texture, { left: x, top: 0, right: x + 8, bottom: 16 })
    }
    const painted = draw(0)
    await add()
    if (painted === first || draw(2) !== painted) throw Error('Coalesced paint differs')
    bone.rotation.y = -0.3
    rig.root.scale.x = -1
    cube.origin[0] = -0.5
    const changes = [{ kind: 'cube-geometry', bone: 'joint', cube: 0 }]
    rig.updateGeometry(source, changes)
    data[4] = 255
    markPaint(texture, { left: 1, top: 0, right: 2, bottom: 1 })
    const clipped = draw(0)
    if (draw(1) !== clipped || draw(2) !== clipped) throw Error('Lagging consumer differs')
    cube.origin[0] = -2
    rig.updateGeometry(source, changes)
    bone.rotation.y = 0
    rig.root.scale.x = 1
    data.set(original)
    markPaint(texture)
    if (draw(0) !== first || draw(1) !== first) throw Error('Undo differs')
    // Skip the first cube change on view 1. Its next range only covers a
    // different (offscreen) cube, so the stale view needs a full refresh.
    cube.origin[0] = -1
    rig.updateGeometry(source, changes)
    draw(0)
    source.bones[0].cubes[1].origin[0]++
    rig.updateGeometry(source, [{ ...changes[0], cube: 1 }])
    if (draw(1) !== draw(0)) throw Error('Stale geometry after skipped revision')
    // A formerly solid texture can acquire holes through a local brush edit.
    for (let i = 3; i < data.length; i += 4) data[i] = 255
    markPaint(texture)
    const solid = draw(0)
    if (draw(1) !== solid) throw Error('Solid paint differs')
    for (let i = 3; i < data.length / 2; i += 8) data[i] = 0
    markPaint(texture, { left: 0, top: 0, right: 16, bottom: 8 })
    const cutout = draw(0)
    if (cutout === solid || cutout !== draw(1) || cutout !== draw(2))
      throw Error('Stale cutout coverage')
    // Request writable UVs after every view has cached the box stream.
    // The next draw must expand, retire old buffers and keep the same pixels.
    if (
      !rig.renderMeshes[0].geometry.getAttribute('uv').array.length ||
      draw(0) !== cutout ||
      draw(1) !== cutout
    )
      throw Error('Expanded UVs differ')
    if (warnings !== +fail) throw Error('Unexpected fallback reports ' + warnings)
    return [first, painted, clipped, solid, cutout]
  } finally {
    console.warn = warn
    for (const renderer of renderers) renderer.dispose()
    rig.dispose()
    material.dispose()
  }
}
window.checkEngines = hosted => import('./engines').then(module => module.engines(hosted))

window.checkResident = () => import('./resident').then(m => m.checkResident())
window.isolateSort = () => import('./sort').then(m => m.isolate())
