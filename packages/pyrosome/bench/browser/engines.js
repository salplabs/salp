import { Graph, GraphView, NONE } from '../../../catena/src/index'
import { EditorDocument, EditorModel, EditorView } from '../../../pegea/src/index'
import { json } from '../../../pegea/src/language/json'
import { connectGpu, drawWithGpu } from '../../../pegea/src/gpu'
import { shareFrames } from '@salpland/gpu'
import { frameLoop } from '../../src/orbit'
import { openEntity } from '../../src/entity'

// Run on a fresh page so the standalone and hosted cases start with cold devices.
export async function engines(hosted) {
  if (hosted) shareFrames()
  const next = () => new Promise(resolve => requestAnimationFrame(resolve))
  const host = document.createElement('div')
  host.style.cssText = 'width:480px;height:320px'
  document.body.append(host)
  const model = new EditorModel(new EditorDocument('{"example":42}', json))
  const editor = new EditorView(host, model)
  const graph = new Graph()
  const node = graph.addNode(0, 0, NONE)
  graph.sizeNode(node, 180, 90)
  const flow = new GraphView(graph, { legalTypes: () => 0, connect() {} })
  flow.setTheme({
    kinds: ['#64748b'],
    pins: [],
    wires: [],
    dashed: [],
    font: 'sans-serif',
    card: '#1e2128',
    header: '#262a33',
    border: '#3a404c',
    text: '#eef0f4',
    muted: '#a3abba',
    accent: '#4c9ffe',
    warning: '#f87171',
    grid: '#2b303a'
  })
  const container = host.cloneNode()
  container.append(flow.element)
  document.body.append(container)
  flow.measure()
  const canvas = document.createElement('canvas')
  document.body.append(canvas)
  const submit = GPUQueue.prototype.submit
  const write = GPUQueue.prototype.writeBuffer
  let pass, loop
  try {
    const [text, graphGpu, entity] = await Promise.all([
      connectGpu(),
      flow.useGpu(),
      openEntity(canvas, false, () => {}, false, true)
    ])
    pass = entity
    if (!text || !graphGpu) throw Error('Expected three WebGPU surfaces')
    drawWithGpu(editor)
    loop = frameLoop(() => {
      pass.draw([])
      return false
    })
    for (let i = 0; i < 8; i++) await next()
    const counts = []
    const { device } = text.gpu
    device.pushErrorScope('validation')
    GPUQueue.prototype.submit = function (commands) {
      if (this !== device.queue) throw Error('Separate WebGPU device')
      counts.push(commands.length)
      return submit.call(this, commands)
    }
    let lists = 0,
      tables = 0
    GPUQueue.prototype.writeBuffer = function (buffer, ...args) {
      if (buffer.usage & GPUBufferUsage.VERTEX) lists++
      if (buffer.usage & GPUBufferUsage.STORAGE) tables++
      return write.call(this, buffer, ...args)
    }
    flow.invalidate()
    await next()
    if (lists) throw Error('Unchanged graph uploaded vertex data')
    graph.moveNode(node, 5, 5)
    flow.invalidate()
    await next()
    if (lists || !tables) throw Error('Small move must update the table and reuse visibility')
    const extra = graph.addNode(10, 10, NONE)
    graph.sizeNode(extra, 120, 80)
    flow.invalidate()
    await next()
    if (!lists) throw Error('New graph node did not refresh visibility')
    counts.length = 0
    editor.requestRender()
    flow.invalidate()
    loop.request()
    await next()
    const first = counts.splice(0)
    if (hosted === 'edit') {
      // Join real text edits and graph moves to the two heavy 3D views.
      // The stress driver waits for startTrace after its usual warm-up.
      const frames = 60
      const trace = window.stress('gpu', 'combined', 50000, frames, true, false, true)
      async function waitFor(key) {
        const deadline = performance.now() + 10000
        while (!window[key]) {
          if (performance.now() > deadline) throw Error('Timed out waiting for ' + key)
          await Promise.race([trace, next()])
        }
      }
      await waitFor('startTrace')
      window.startTrace()
      await next()
      counts.length = 0
      for (let i = 0; i < frames; i++) {
        if (
          !model.edit({
            changes: [{ from: 12, to: 13, insert: model.text.create(String(i % 10)) }]
          })
        )
          throw Error('Rejected live edit')
        graph.moveNode(node, 10 + i, 10)
        flow.invalidate()
        await next()
      }
      await waitFor('endTrace')
      const groups = counts.splice(0)
      window.endTrace()
      const result = await trace
      if (result.rows.length !== frames || groups.length !== frames || groups.some(n => n !== 4))
        throw Error('Expected four display passes per edit: ' + groups)
      const error = await device.popErrorScope()
      if (error) throw Error(error.message)
      return {
        frames,
        buffers: groups[0],
        interval: result.rows.map(row => row.interval).sort((a, b) => a - b)[
          Math.ceil(frames * 0.95) - 1
        ]
      }
    }
    flow.invalidate()
    flow.dispose()
    editor.requestRender()
    loop.request()
    await next()
    const second = counts.splice(0)
    await next()
    if (counts.length) throw Error('Idle editors submitted a frame')
    const error = await device.popErrorScope()
    if (error) throw Error(error.message)
    return [first, second]
  } finally {
    GPUQueue.prototype.writeBuffer = write
    GPUQueue.prototype.submit = submit
    loop?.dispose()
    pass?.dispose()
    if (flow.element.isConnected) flow.dispose()
    editor.dispose()
    model.dispose()
    host.remove()
    container.remove()
    canvas.remove()
  }
}
