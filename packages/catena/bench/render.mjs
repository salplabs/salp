import { fileURLToPath } from 'node:url'
import { openBrowser, servePage, pause } from '@salpland/pegea/bench'

// A separate run because observing WebGPU changes CPU timings. This function lives only
// in the benchmark page and disappears with its browser. Resolve after the entire batch.

function instrument() {
  const orig = GPUAdapter.prototype.requestDevice
  const state = (window.measure = {
    bytes: 0,
    vertices: 0,
    buffer: 0,
    texture: 0,
    transient: 0,
    errors: []
  })
  GPUAdapter.prototype.requestDevice = async function (desc) {
    const timestamps = this.features.has('timestamp-query')
    state.timestamps = timestamps
    const d = await orig.call(this, {
      ...desc,
      requiredFeatures: timestamps ? ['timestamp-query'] : []
    })
    d.addEventListener('uncapturederror', event => state.errors.push(String(event.error.message)))
    let q, resolve, read
    if (timestamps) {
      q = d.createQuerySet({ type: 'timestamp', count: 1024 })
      resolve = d.createBuffer({
        size: 8192,
        usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC
      })
      read = d.createBuffer({
        size: 8192,
        usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST
      })
    }
    let n = 0
    window.getTiming = async () => {
      if (!timestamps) return []
      let e = d.createCommandEncoder()
      e.resolveQuerySet(q, 0, n, resolve, 0)
      e.copyBufferToBuffer(resolve, 0, read, 0, 8 * n)
      d.queue.submit([e.finish()])
      await read.mapAsync(GPUMapMode.READ)
      let a = new BigUint64Array(read.getMappedRange()),
        result = []
      for (let i = 0; i < n; i += 2) result.push(Number(a[i + 1] - a[i]) / 1e6)
      read.unmap()
      n = 0
      return result
    }
    for (const [name, key] of [
      ['createBuffer', 'buffer'],
      ['createTexture', 'texture']
    ]) {
      const f = d[name].bind(d)
      d[name] = desc => {
        const v = f(desc),
          size = v.size ?? v.width * v.height * (v.format === 'r8unorm' ? 1 : 4),
          destroy = v.destroy.bind(v)
        // This is a usage hint. It cannot tell us whether the driver allocates memory.
        const transient = key === 'texture' && v.usage & GPUTextureUsage.TRANSIENT_ATTACHMENT
        if (transient) state.transient += size
        if (v.format === 'depth32float' && GPUTextureUsage.TRANSIENT_ATTACHMENT && !transient)
          state.errors.push('Depth attachment must be transient when supported')
        state[key] += size
        v.destroy = () => {
          if (transient) state.transient -= size
          state[key] -= size
          destroy()
        }
        return v
      }
    }
    const write = d.queue.writeBuffer.bind(d.queue)
    d.queue.writeBuffer = (...args) => {
      state.bytes +=
        (args[4] ?? args[2].length ?? args[2].byteLength) * (args[2].BYTES_PER_ELEMENT ?? 1)
      write(...args)
    }
    const begin = GPUCommandEncoder.prototype.beginRenderPass
    GPUCommandEncoder.prototype.beginRenderPass = function (desc) {
      const pass = begin.call(
        this,
        timestamps
          ? {
              ...desc,
              timestampWrites: {
                querySet: q,
                beginningOfPassWriteIndex: n++,
                endOfPassWriteIndex: n++
              }
            }
          : desc
      )
      const draw = pass.draw.bind(pass)
      pass.draw = (...args) => {
        state.vertices += args[0] * (args[1] ?? 1)
        draw(...args)
      }
      return pass
    }
    return d
  }
}

const root = fileURLToPath(new URL('browser', import.meta.url))
await servePage(root, async url => {
  const browser = await openBrowser()
  const { evaluate } = browser
  try {
    await browser.load(url)
    await evaluate(`(${instrument.toString()})()`)
    await evaluate('bench.open(4800,true).then(bench.nextFrame)')
    await pause(300)
    for (const action of ['pan', 'hover', 'rename', 'connect', 'overview']) {
      await evaluate(action === 'overview' ? 'bench.overview()' : 'bench.look(1,-760,-40)')
      await pause(250)
      const run = frames => evaluate(`bench.run('${action}',${frames})`)
      await run(8)
      await evaluate('getTiming()')
      await evaluate('measure.vertices=measure.bytes=0')
      const frames = 42
      await run(frames)
      const times = await evaluate('getTiming()')
      const { vertices, bytes, buffer, texture, transient, errors, timestamps } =
        await evaluate('measure')
      if (errors.length) throw new Error(errors.join('\n'))
      times.sort((a, b) => a - b)
      const ms = timestamps
        ? [0.5, 0.95, 1].map(q => times[Math.ceil(times.length * q) - 1])
        : 'unavailable'
      console.log(action, {
        ms,
        vertices: vertices / frames,
        bytes: bytes / frames,
        buffer,
        texture,
        transient
      })
      if (action !== 'overview' && vertices / frames > 60000)
        throw new Error('Too many offscreen vertices')
      if (buffer > (action === 'overview' ? 600000 : 450000))
        throw new Error('Too much GPU buffer storage')
      if (
        (action === 'rename' && bytes / frames > 512) ||
        (action === 'connect' && bytes / frames > 1200)
      )
        throw new Error('Too many bytes per edit')
      if (timestamps && times.length < frames) throw new Error('Missing GPU passes')
    }
    // The letters stay for the next graph, but a graph of the same kind adds nothing to them.
    const afterClose = async () => {
      await evaluate('bench.close()')
      return evaluate('measure')
    }
    const first = await afterClose()
    await evaluate('bench.open(4800,true).then(bench.nextFrame)')
    await pause(300)
    const { buffer, texture, errors } = await afterClose()
    console.log('after close', { buffer, texture })
    if (
      buffer > first.buffer ||
      texture > first.texture ||
      texture > 1e6 ||
      buffer > 2e4 ||
      errors.length
    )
      throw new Error(`After close: ${buffer} buffer bytes, ${texture} texture bytes, ${errors}`)
  } finally {
    await browser.close()
  }
})
