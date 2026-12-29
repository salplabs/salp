// Instrument only the benchmark realm. Read all pass timestamps in one transfer after the trace.
let geometry = 0
export function geometryBytes() {
  return geometry
}
let device,
  querySet,
  computePass,
  cursor,
  submissions = 0,
  uploads = 0,
  draws = 0
function hook(proto, key, count) {
  const original = proto[key]
  proto[key] = function () {
    count(arguments)
    return original.apply(this, arguments)
  }
}
// Timing starts after packing. Only a successful reply proves that the
// fixture used the real worker instead of the synchronous fallback.
export let compilation
export function install(backend) {
  const post = Worker.prototype.postMessage
  Worker.prototype.postMessage = function (message, ...rest) {
    if (!message?.geometry) return post.call(this, message, ...rest)
    const packed = message.boxes?.counts.reduce((sum, n) => sum + n, 0) ?? 0
    const start = performance.now()
    post.call(this, message, ...rest)
    const dispatch = performance.now() - start
    // Record before the worker callback resolves the model creation promise.
    const receive = this.onmessage
    this.onmessage = event => {
      this.onmessage = receive
      if (event.data.id === message.id && event.data.ok) compilation = { packed, dispatch }
      receive.call(this, event)
    }
  }
  if (backend === 'gl') Object.defineProperty(navigator, 'gpu', { value: undefined })
  else if (window.GPUAdapter) {
    hook(GPUQueue.prototype, 'submit', () => submissions++)
    hook(GPUDevice.prototype, 'createBuffer', ([d]) => {
      if (d.mappedAtCreation) geometry += d.size
    })
    const request = GPUAdapter.prototype.requestDevice
    GPUAdapter.prototype.requestDevice = async function (options) {
      device = await request.call(
        this,
        this.features.has('timestamp-query')
          ? { ...options, requiredFeatures: ['timestamp-query'] }
          : options
      )
      return device
    }
    const bundleDraws = new WeakMap()
    for (const method of ['draw', 'drawIndirect']) {
      const record = GPURenderBundleEncoder.prototype[method]
      GPURenderBundleEncoder.prototype[method] = function (...args) {
        bundleDraws.set(this, (bundleDraws.get(this) ?? 0) + 1)
        return record.apply(this, args)
      }
    }
    const finish = GPURenderBundleEncoder.prototype.finish
    GPURenderBundleEncoder.prototype.finish = function (...args) {
      const bundle = finish.apply(this, args)
      bundleDraws.set(bundle, bundleDraws.get(this))
      return bundle
    }
    hook(GPURenderPassEncoder.prototype, 'executeBundles', ([bundles]) => {
      for (const bundle of bundles) draws += bundleDraws.get(bundle) ?? 0
    })
    const timestampWrites = {}
    const compute = { timestampWrites }
    for (const method of ['beginRenderPass', 'beginComputePass']) {
      const begin = GPUCommandEncoder.prototype[method]
      GPUCommandEncoder.prototype[method] = function (desc) {
        if (!querySet) return begin.call(this, desc)
        if (method === 'beginComputePass') computePass[cursor / 2] = 1
        timestampWrites.querySet = querySet
        timestampWrites.beginningOfPassWriteIndex = cursor++
        timestampWrites.endOfPassWriteIndex = cursor++
        if (!desc) return begin.call(this, compute)
        return begin.call(this, { ...desc, timestampWrites })
      }
    }
    hook(
      GPUQueue.prototype,
      'writeBuffer',
      a =>
        (uploads +=
          (a[4] ?? (a[2].length ?? a[2].byteLength) - (a[3] ?? 0)) * (a[2].BYTES_PER_ELEMENT ?? 1))
    )
    hook(GPUQueue.prototype, 'writeTexture', a => (uploads += a[3][0] * a[3][1] * 4))
    for (const key of ['draw', 'drawIndexed'])
      hook(GPURenderPassEncoder.prototype, key, () => draws++)
  }
  const gl = WebGL2RenderingContext.prototype
  hook(gl, 'bufferData', a => {
    if (a[2] === gl.STATIC_DRAW && a[1]?.byteLength) geometry += a[1].byteLength
  })
  // R8 visibility and RGBA32F pose textures correspond to mapped storage
  // buffers on WebGPU. Neither backend counts skin textures or uniforms.
  hook(gl, 'texStorage2D', a => {
    if (a[2] === gl.R8 || a[2] === gl.RGBA32F) geometry += a[3] * a[4] * (a[2] === gl.R8 ? 1 : 16)
  })
  const get = gl.getExtension
  const seen = new WeakSet()
  gl.getExtension = function (name) {
    const extension = get.call(this, name)
    if (extension && name === 'WEBGL_multi_draw' && !seen.has(extension)) {
      seen.add(extension)
      hook(extension, 'multiDrawElementsWEBGL', () => draws++)
    }
    return extension
  }
  hook(
    gl,
    'bufferSubData',
    a => (uploads += (a[4] || a[2].length - (a[3] ?? 0)) * (a[2].BYTES_PER_ELEMENT ?? 1))
  )
  hook(
    gl,
    'texSubImage2D',
    a => (uploads += a[4] * a[5] * (a[6] === gl.RED ? 1 : 4) * (a[8]?.BYTES_PER_ELEMENT ?? 1))
  )
  for (const key of ['drawElements', 'drawArraysInstanced', 'drawElementsInstanced', 'drawArrays'])
    hook(gl, key, () => draws++)
}
export function destroyDevice() {
  device.destroy()
}
export function meters(frames, canvases, backend) {
  const split = new Uint32Array(frames),
    ends = new Uint32Array(frames + 1),
    contexts = []
  let end = 0
  cursor = 0
  if (backend === 'gpu' && device?.features.has('timestamp-query')) {
    computePass = new Uint8Array(frames * 4)
    querySet = device.createQuerySet({ type: 'timestamp', count: frames * 8 })
  }
  if (backend === 'gl')
    for (const canvas of canvases) {
      const gl = canvas.getContext('webgl2'),
        ext = gl.getExtension('EXT_disjoint_timer_query_webgl2')
      if (ext)
        contexts.push({ gl, ext, queries: Array.from({ length: frames }, () => gl.createQuery()) })
    }
  return {
    begin(i) {
      submissions = uploads = draws = 0
      if (contexts.length) {
        const { gl, ext, queries } = contexts[0]
        gl.beginQuery(ext.TIME_ELAPSED_EXT, queries[i])
      }
    },
    next(i) {
      split[i] = cursor
      if (contexts.length === 2) {
        contexts[0].gl.endQuery(contexts[0].ext.TIME_ELAPSED_EXT)
        const { gl, ext, queries } = contexts[1]
        gl.beginQuery(ext.TIME_ELAPSED_EXT, queries[i])
      }
    },
    end(row) {
      if (contexts.length) {
        const { gl, ext } = contexts.at(-1)
        gl.endQuery(ext.TIME_ELAPSED_EXT)
      }
      ends[++end] = cursor
      row.submissions = submissions
      row.bytes = uploads
      row.draws = draws
    },
    async finish(rows) {
      if (querySet) {
        const size = cursor * 8
        const resolve = device.createBuffer({
          size,
          usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC
        })
        const read = device.createBuffer({
          size,
          usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
        })
        const encoder = device.createCommandEncoder()
        encoder.resolveQuerySet(querySet, 0, cursor, resolve, 0)
        encoder.copyBufferToBuffer(resolve, 0, read, 0, size)
        device.queue.submit([encoder.finish()])
        await read.mapAsync(GPUMapMode.READ)
        const timestamps = new BigUint64Array(read.getMappedRange())
        for (let i = 0; i < frames; i++) {
          let ns = 0n
          for (let j = ends[i]; j < ends[i + 1]; j += 2) {
            if (canvases.length === 2 && j === split[i]) rows[i].entities = Number(ns) / 1e6
            if (computePass[j / 2])
              rows[i].compute =
                (rows[i].compute ?? 0) + Number(timestamps[j + 1] - timestamps[j]) / 1e6
            ns += timestamps[j + 1] - timestamps[j]
          }
          if (canvases.length === 2) rows[i].terrain = Number(ns) / 1e6 - rows[i].entities
          rows[i].gpu = Number(ns) / 1e6
        }
        read.unmap()
        read.destroy()
        resolve.destroy()
        querySet.destroy()
        querySet = undefined
      }
      if (contexts.length && contexts.length === canvases.length) {
        const until = performance.now() + 5000
        for (const { gl, queries } of contexts)
          while (!gl.getQueryParameter(queries.at(-1), gl.QUERY_RESULT_AVAILABLE)) {
            if (gl.isContextLost() || performance.now() > until) throw Error('GL timer unavailable')
            await new Promise(r => requestAnimationFrame(r))
          }
        if (contexts.every(({ gl, ext }) => !gl.getParameter(ext.GPU_DISJOINT_EXT)))
          for (let i = 0; i < frames; i++) {
            rows[i].gpu = 0
            for (let k = 0; k < contexts.length; k++) {
              const { gl, queries } = contexts[k]
              const time = gl.getQueryParameter(queries[i], gl.QUERY_RESULT) / 1e6
              if (contexts.length === 2) rows[i][k ? 'terrain' : 'entities'] = time
              rows[i].gpu += time
            }
          }
      }
      for (const { gl, queries } of contexts) for (const q of queries) gl.deleteQuery(q)
    }
  }
}
