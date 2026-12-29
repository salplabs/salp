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
    editor.requestRender()
    flow.invalidate()
    loop.request()
    await next()
    const first = counts.splice(0)
    flow.invalidate()
    flow.dispose()
    editor.requestRender()
    loop.request()
    await next()
    const error = await device.popErrorScope()
    if (error) throw Error(error.message)
    return [first, counts]
  } finally {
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
