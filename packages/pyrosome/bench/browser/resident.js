import { connectGpu } from '@salpland/gpu'
import { createGpuParticles } from '../../../particle-renderer/src/gpu'
import { gallerySurface } from '../../../../apps/ide/app/features/particle/runtime/gallerySurface'

const identity = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1])
// Two overlapping red quads. Texture RGB is deliberately green. One
// texel is transparent, the other supplies 50% coverage twice.
async function checkMask(device) {
  const texture = device.createTexture({
    size: [2, 1],
    format: 'rgba8unorm',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
  })
  device.queue.writeTexture({ texture }, new Uint8Array([0, 255, 0, 0, 0, 255, 0, 128]), {}, [2, 1])
  const color = device.createTexture({
    size: [2, 1],
    format: 'rgba8unorm',
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC
  })
  const depth = device.createTexture({
    size: [2, 1],
    format: 'depth24plus',
    usage: GPUTextureUsage.RENDER_ATTACHMENT
  })
  const read = device.createBuffer({
    size: 8,
    usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST
  })
  let mask
  try {
    mask = await createGpuParticles(
      device,
      'rgba8unorm',
      1,
      texture.createView(),
      [
        {
          seeds: new Float32Array(16),
          frequency: 0,
          acceleration: [0, 0, 0],
          extent: [1, 1],
          tint: [1, 0, 0, 1]
        }
      ],
      'mask'
    )
    if (mask.bytes !== 64 + 48 + 80) throw Error('Unexpected alpha mask scratch')
    const encoder = device.createCommandEncoder()
    device.createCommandEncoder = () => {
      throw Error('Mask dispatched compute')
    }
    mask.prepare(identity, { x: 0, y: 0, z: 0 }, 0)
    const pass = encoder.beginRenderPass({
      colorAttachments: [
        { view: color.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] }
      ],
      depthStencilAttachment: {
        view: depth.createView(),
        depthLoadOp: 'clear',
        depthClearValue: 1,
        depthStoreOp: 'discard'
      }
    })
    mask.draw(pass)
    pass.end()
    encoder.copyTextureToBuffer({ texture: color }, { buffer: read }, [2, 1])
    device.queue.submit([encoder.finish()])
    await read.mapAsync(GPUMapMode.READ)
    const pixels = new Uint8Array(read.getMappedRange())
    if (pixels.some((v, i) => Math.abs(v - (i === 4 || i === 7 ? 192 : 0)) > 1))
      throw Error('Mask coverage or color: ' + pixels)
    read.unmap()
  } finally {
    delete device.createCommandEncoder
    mask?.dispose()
    texture.destroy()
    depth.destroy()
    color.destroy()
    read.destroy()
  }
}

// Instrument only the diagnostic. Production storage never needs COPY_SRC.
async function checkOrder(device, format) {
  const create = device.createBuffer,
    bind = device.createBindGroup
  let order, args, particles
  const texture = device.createTexture({
    size: [1, 1],
    format: 'rgba8unorm',
    usage: GPUTextureUsage.TEXTURE_BINDING
  })
  // Multiple merge levels, a short unpaired run, count boundaries
  // on either side of the midpoint, ties and a fully clipped block.
  const populations = [777, 0, 128, 129, 256, 257, 4097, 511, 12500, 12500, 12500].map((n, j) => {
    const data = new Float32Array(n * 8)
    for (let i = 0; i < n; i++)
      data[8 * i] =
        j === 8
          ? i / n
          : j === 9
            ? (n - i) / n
            : j === 10
              ? 0.5
              : j === 7 || ((j === 0 || j === 6) && i % 13 === 0)
                ? 2
                : ((i * 29) % 64) / 64
    return data
  })
  const seeds = populations[0]
  const effect = {
    seeds,
    extent: [0.1, 0.1],
    frequency: 0,
    acceleration: [0, 0, 0],
    tint: [1, 1, 1, 1]
  }
  const flat = await createGpuParticles(device, format, 1, null, [effect])
  const overlay = await createGpuParticles(device, format, 1, null, [
    { ...effect, overlays: [effect.tint] }
  ])
  try {
    if (flat.bytes !== seeds.byteLength + 48 + 80 || overlay.bytes !== flat.bytes + 16)
      throw Error('Duplicated motion or unexpected flat sprite scratch')
    device.createCommandEncoder = () => {
      throw Error('Flat particles dispatched compute')
    }
    flat.prepare(identity, { x: 0, y: 0, z: 0 }, 0)
    flat.update(0, 0, seeds.subarray(0, 8))
    flat.prepare(identity, { x: 0, y: 0, z: 0 }, 1)
  } finally {
    delete device.createCommandEncoder
    flat.dispose()
    overlay.dispose()
  }
  try {
    device.createBuffer = function (desc) {
      return create.call(this, { ...desc, usage: desc.usage | GPUBufferUsage.COPY_SRC })
    }
    device.createBindGroup = function (desc) {
      const resources = desc.entries.map(e => e.resource)
      if (resources.length === 5 && resources[4]?.buffer) args = resources[4].buffer
      else if (resources[5]) order = resources[3].buffer
      return bind.call(this, desc)
    }
    const original = await createGpuParticles(
      device,
      format,
      1,
      texture.createView(),
      populations.map(seeds => ({ ...effect, seeds }))
    )
    particles = original.view()
    original.prepare(identity, { x: 1, y: 0, z: 0 }, 0)
    original.dispose()
  } finally {
    delete device.createBuffer
    delete device.createBindGroup
  }
  const read = device.createBuffer({
    size: order.size + args.size,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
  })
  try {
    for (const change of [false, true]) {
      if (change) {
        seeds[0] = 1.05
        particles.update(0, 0, seeds.subarray(0, 8))
      }
      particles.prepare(identity, { x: 0, y: 0, z: 0 }, 0)
      device.createCommandEncoder = () => {
        throw Error('Repeated unchanged particle compute')
      }
      try {
        particles.prepare(identity, { x: 0, y: 0, z: 0 }, 0)
      } finally {
        delete device.createCommandEncoder
      }
      const encoder = device.createCommandEncoder()
      encoder.copyBufferToBuffer(order, 0, read, 0, order.size)
      encoder.copyBufferToBuffer(args, 0, read, order.size, args.size)
      device.queue.submit([encoder.finish()])
      await read.mapAsync(GPUMapMode.READ)
      const result = new Uint32Array(read.getMappedRange())
      let base = 0
      for (const [j, data] of populations.entries()) {
        const visible = Array.from({ length: data.length / 8 }, (_, i) => i)
          .filter(i => data[i * 8] <= 1.1)
          .sort((a, b) => data[8 * b] - data[8 * a])
        if (result[order.size / 4 + j * 4 + 1] !== visible.length)
          throw Error('Incorrect indirect counts in effect ' + j)
        for (let i = 0; i < visible.length; i++)
          if (result[2 * (base + i) + 1] !== base + visible[i])
            throw Error('Unstable depth order in effect ' + j + ' at ' + i)
        base += 256 * Math.max(1, Math.ceil(data.length / 2048))
      }
      read.unmap()
    }
  } finally {
    read.destroy()
    particles.dispose()
    texture.destroy()
  }
}

async function checkGallery() {
  const root = document.createElement('div')
  root.style.cssText = 'position:relative;width:210px;height:60px'
  document.body.append(root)
  const tiles = [0, 110].map(x => {
    const canvas = document.createElement('canvas')
    canvas.style.cssText = 'position:absolute;width:100px;height:60px;left:' + x + 'px'
    root.append(canvas)
    return { canvas, visible: true }
  })
  const surface = await gallerySurface(root, () => {})
  const { renderer } = surface
  const image = { width: 1, height: 1, data: new Uint8Array([255, 255, 255, 255]) }
  const draws = tiles.map(() => renderer.batch(image, 1, 'blend'))
  try {
    for (const count of [2, 1]) {
      tiles[1].visible = count === 2
      surface.layout(tiles)
      surface.begin()
      for (const [i, tile] of tiles.entries()) {
        if (!surface.select(tile)) continue
        renderer.begin()
        draws[i].draw(
          identity,
          new Float32Array([0, 0, 0, 0, 0, 0, 1, 2, 2, 1 - i, i, 0, 1, 0, 0, 1, 1]),
          1
        )
        renderer.end()
      }
      surface.end()
      const canvas = document.createElement('canvas')
      canvas.width = renderer.canvas.width
      canvas.height = renderer.canvas.height
      const ctx = canvas.getContext('2d')
      ctx.drawImage(renderer.canvas, 0, 0)
      const pixel = x => ctx.getImageData(x, 50, 1, 1).data
      if (
        canvas.width !== (count === 2 ? 420 : 200) ||
        pixel(100)[0] !== 255 ||
        (count === 2 && (pixel(210)[3] || pixel(320)[1] !== 255))
      )
        throw Error('Gallery clipping or resize')
      if (renderer.canvas.style.pointerEvents !== 'none' || !renderer.canvas.style.clipPath)
        throw Error('Gallery overlay')
    }
    tiles[0].visible = false
    surface.layout(tiles)
    if (!renderer.canvas.hidden) throw Error('Gallery did not go idle')
  } finally {
    for (const draw of draws) draw.dispose()
    renderer.dispose()
    surface.dispose()
    root.remove()
  }
}
export async function checkResident() {
  const { device, format } = await connectGpu()
  device.pushErrorScope('validation')
  await checkOrder(device, format)
  await checkMask(device)
  await checkGallery()
  const error = await device.popErrorScope()
  if (error) throw Error(error.message)
  const canvas = document.createElement('canvas')
  canvas.width = 1280
  canvas.height = 720
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  const read = view => {
    ctx.globalCompositeOperation = 'copy'
    ctx.drawImage(view, 0, 0)
    return ctx.getImageData(0, 0, view.width, view.height).data
  }
  const results = {}
  for (const kind of [
    'combinedGpu',
    'combinedColorGpu',
    'combinedLayers',
    'combinedMask',
    'combinedFlat'
  ]) {
    let worst = 0,
      maxMean = 0
    const frames = 120
    await window.stress('gpu', kind, 50000, frames, true, false, true, false, (view, reference) => {
      const pixels = read(view)
      reference()
      const control = read(view)
      let changed = 0,
        absolute = 0
      for (let j = 0; j < pixels.length; j += 4) {
        let delta = 0
        for (let k = j; k < j + 4; k++) delta += Math.abs(pixels[k] - control[k])
        if (delta) changed++
        absolute += delta
      }
      worst = Math.max(worst, changed)
      maxMean = Math.max(maxMean, absolute / pixels.length)
      if (changed > view.width * view.height * 0.001 || absolute / pixels.length > 0.05)
        throw Error('Particle output diverged ' + changed)
    })
    results[kind] = { frames, worst, maxMean }
  }
  return results
}
