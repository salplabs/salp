import { createGpuParticles } from '../../../particle-renderer/src/gpu'

// Capture actual production dispatches once. Repeating the prefix inside
// one timed pass amortizes the browser's timestamp rounding. Counts from
// repeated dispatches are discarded before drawing a single sorted frame.
export async function isolate() {
  const adapter = await navigator.gpu.requestAdapter()
  const device = await adapter.requestDevice({ requiredFeatures: ['timestamp-query'] })
  const { queue } = device
  const format = navigator.gpu.getPreferredCanvasFormat()
  const size = [1280, 720]
  const make = format =>
    device
      .createTexture({ size, format, sampleCount: 4, usage: GPUTextureUsage.RENDER_ATTACHMENT })
      .createView()
  const color = make(format),
    depth = make('depth24plus')
  const output = device.createTexture({
    size,
    format,
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC
  })
  const target = output.createView()
  const texture = device.createTexture({
    size: [16, 16],
    format: 'rgba8unorm',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
  })
  queue.writeTexture(
    { texture },
    Uint8Array.from({ length: 1024 }, (_, i) => (i * 31 + 29) % 256),
    { bytesPerRow: 64 },
    [16, 16]
  )
  const matrix = new Float32Array([0.012, 0, 0, 0, 0, 0.012, 0, 0, 0, 0, 0.01, 0, 0, 0, 0, 1])
  const eye = { x: 0, y: 0, z: 125 }
  const results = []
  device.pushErrorScope('validation')
  try {
    for (const count of [257, 4097, 12500, 32768]) {
      const effects = Array.from({ length: 4 }, (_, k) => {
        const seeds = new Float32Array(count * 8)
        for (let i = 0; i < count; i++) {
          seeds[i * 8] = (i % 100) - 50
          seeds[i * 8 + 1] = (Math.floor(i / 100) % 100) - 50
          seeds[i * 8 + 3] = 32 * Math.cos(i * 1.71 + k)
          seeds[i * 8 + 7] = 32 * Math.sin(i * 1.71 + k)
        }
        return {
          seeds,
          tint: [1, k / 4, 0.5, 0.5],
          frequency: 1,
          acceleration: [0, 0, 0],
          extent: [0.45, 0.45]
        }
      })
      const create = device.createBuffer,
        bind = device.createBindGroup,
        encode = device.createRenderBundleEncoder
      let desc, render, colors, particles
      try {
        device.createBuffer = d =>
          create.call(device, { ...d, usage: d.usage | GPUBufferUsage.COPY_SRC })
        device.createBindGroup = d => {
          if (d.entries.length === 6) desc = d
          return bind.call(device, d)
        }
        device.createRenderBundleEncoder = d => {
          const enc = encode.call(device, d)
          const pipeline = enc.setPipeline,
            vertex = enc.setVertexBuffer
          enc.setPipeline = p => {
            render = p
            pipeline.call(enc, p)
          }
          enc.setVertexBuffer = (slot, buffer, ...rest) => {
            colors = buffer
            vertex.call(enc, slot, buffer, ...rest)
          }
          return enc
        }
        particles = await createGpuParticles(device, format, 4, texture.createView(), effects)
      } finally {
        delete device.createBuffer
        delete device.createBindGroup
        delete device.createRenderBundleEncoder
      }
      particles.prepare(matrix, eye, 0.75)
      const order = desc.entries[3].resource.buffer
      const readOrder = device.createBuffer({
        size: order.size,
        usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST
      })
      const copy = device.createCommandEncoder()
      copy.copyBufferToBuffer(order, 0, readOrder, 0, order.size)
      queue.submit([copy.finish()])
      await readOrder.mapAsync(GPUMapMode.READ)
      const perm = new Uint32Array(readOrder.getMappedRange())
      const packed = device.createBuffer({
        size: desc.entries[2].resource.buffer.size,
        usage: GPUBufferUsage.STORAGE,
        mappedAtCreation: true
      })
      const identity = device.createBuffer({
        size: order.size,
        usage: GPUBufferUsage.STORAGE,
        mappedAtCreation: true
      })
      const seeds = new Float32Array(packed.getMappedRange()),
        indices = new Uint32Array(identity.getMappedRange())
      const stride = order.size / 8 / effects.length
      for (let k = 0; k < 4; k++)
        for (let i = 0; i < count; i++) {
          const slot = stride * k + i,
            from = perm[2 * slot + 1] - stride * k
          if (!perm[2 * slot] || from < 0 || from >= count) throw Error('Unexpected clipped key')
          for (let j = 0; j < 8; j++) seeds[slot * 8 + j] = effects[k].seeds[from * 8 + j]
          indices[slot * 2 + 1] = slot
        }
      packed.unmap()
      identity.unmap()
      readOrder.unmap()
      readOrder.destroy()
      const controls = [false, true].map(linear => {
        const enc = device.createRenderBundleEncoder({
          colorFormats: [format],
          depthStencilFormat: 'depth24plus',
          sampleCount: 4
        })
        enc.setPipeline(render)
        const entries = desc.entries.slice()
        if (linear) {
          entries[2] = { binding: 2, resource: { buffer: packed } }
          entries[3] = { binding: 3, resource: { buffer: identity } }
        }
        enc.setBindGroup(0, device.createBindGroup({ ...desc, entries }))
        for (let i = 0; i < 4; i++) {
          enc.setVertexBuffer(0, colors, i * 16, 16)
          enc.draw(4, count, i * 4)
        }
        return [enc.finish()]
      })
      particles.prepare(matrix, eye, 0)
      const steps = []
      let args, uniform, pipeline, group
      const write = queue.writeBuffer
      const submit = queue.submit
      try {
        queue.writeBuffer = (...a) => {
          uniform = a
          write.call(queue, ...a)
        }
        queue.submit = () => {}
        device.createCommandEncoder = () => ({
          clearBuffer(buffer) {
            args = buffer
          },
          beginComputePass() {
            return {
              setPipeline(p) {
                pipeline = p
              },
              setBindGroup(_, g) {
                group = g
              },
              dispatchWorkgroups(x, y) {
                steps.push({ pipeline, group, x, y })
              },
              end() {}
            }
          },
          finish() {}
        })
        particles.prepare(matrix, eye, 0.75)
        device.createCommandEncoder = () => {
          throw Error('Replay dispatched compute')
        }
        queue.writeBuffer = () => {
          throw Error('Replay wrote a frame')
        }
        particles.prepare(matrix, eye, 0.75)
      } finally {
        delete queue.writeBuffer
        delete queue.submit
        delete device.createCommandEncoder
      }
      if (!args || !uniform || !steps.length || queue.submit !== submit)
        throw Error('Missing capture')
      const rounds = 24
      const frameBytes = size[0] * size[1] * 4
      const check = device.createBuffer({
        size: frameBytes * 3 + args.size,
        usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST
      })
      const querySet = device.createQuerySet({ type: 'timestamp', count: rounds * 14 })
      let cursor = 0
      const stamp = () => ({
        querySet,
        beginningOfPassWriteIndex: cursor++,
        endOfPassWriteIndex: cursor++
      })
      const repeat = 32
      for (let r = 0; r < rounds; r++) {
        const encoder = device.createCommandEncoder()
        function compute(n, times) {
          encoder.clearBuffer(args)
          const pass = encoder.beginComputePass({ timestampWrites: stamp() })
          for (let j = 0; j < times; j++)
            for (let i = 0; i < n; i++) {
              const op = steps[i]
              if (!i || steps[i - 1].pipeline !== op.pipeline) pass.setPipeline(op.pipeline)
              pass.setBindGroup(0, op.group)
              pass.dispatchWorkgroups(op.x, op.y)
            }
          pass.end()
        }
        compute(1, repeat)
        compute(steps.length, repeat)
        compute(steps.length, 1)
        function draw(enc, mode) {
          const pass = enc.beginRenderPass({
            timestampWrites: stamp(),
            colorAttachments: [
              {
                view: color,
                resolveTarget: target,
                loadOp: 'clear',
                clearValue: [0, 0, 0, 0],
                storeOp: 'discard'
              }
            ],
            depthStencilAttachment: {
              view: depth,
              depthLoadOp: 'clear',
              depthClearValue: 1,
              depthStoreOp: 'discard'
            }
          })
          if (!mode) particles.draw(pass)
          else pass.executeBundles(controls[mode - 1])
          pass.end()
        }
        queue.writeBuffer(...uniform)
        draw(encoder)
        queue.submit([encoder.finish()])
        for (let j = 0; j < 3; j++) {
          const replay = device.createCommandEncoder()
          queue.writeBuffer(...uniform)
          const mode = (r + j) % 3
          draw(replay, mode)
          if (r === rounds - 1)
            replay.copyTextureToBuffer(
              { texture: output },
              { buffer: check, bytesPerRow: size[0] * 4, offset: mode * frameBytes },
              size
            )
          queue.submit([replay.finish()])
        }
      }
      const bytes = cursor * 8
      const resolve = device.createBuffer({
        size: bytes,
        usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC
      })
      const read = device.createBuffer({
        size: bytes,
        usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST
      })
      const encoder = device.createCommandEncoder()
      encoder.copyBufferToBuffer(args, 0, check, frameBytes * 3, args.size)
      encoder.resolveQuerySet(querySet, 0, cursor, resolve, 0)
      encoder.copyBufferToBuffer(resolve, 0, read, 0, bytes)
      queue.submit([encoder.finish()])
      await read.mapAsync(GPUMapMode.READ)
      const timestamps = new BigUint64Array(read.getMappedRange())
      const times = Array.from({ length: 7 }, (_, i) =>
        Array.from({ length: rounds }, (_, r) => {
          const j = r * 14 + 2 * (i < 4 ? i : 4 + ((i - 4 + 24 - r) % 3))
          return Number(timestamps[j + 1] - timestamps[j]) / 1e6 / (i < 2 ? repeat : 1)
        })
      )
      await check.mapAsync(GPUMapMode.READ)
      const values = new Uint32Array(check.getMappedRange())
      const pixels = frameBytes / 4
      for (let k = 0; k < 4; k++)
        if (values[3 * pixels + 4 * k + 1] !== count) throw Error('Incorrect indirect count')
      for (let i = 0; i < pixels; i++)
        if (values[i] !== values[pixels + i] || values[i] !== values[2 * pixels + i])
          throw Error('Replay changed pixels')
      check.unmap()
      check.destroy()
      results.push({
        count,
        steps: steps.length,
        stages: ['local', 'full', 'single', 'draw', 'indirect', 'direct', 'linear'],
        times
      })
      read.unmap()
      read.destroy()
      resolve.destroy()
      querySet.destroy()
      packed.destroy()
      identity.destroy()
      particles.dispose()
    }
    const error = await device.popErrorScope()
    if (error) throw Error(error.message)
    return results
  } finally {
    device.destroy()
  }
}
