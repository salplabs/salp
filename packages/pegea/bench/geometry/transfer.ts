import { connectGpu, drawWithGpu } from '../../src/gpu'
import { EditorDocument, EditorModel, EditorView } from '../../src'

/** Actual WebGPU commands on the geometry page, independent of the GPU clock. */
export async function checkTransfer(errors: string[]) {
  const { gpu, atlases } = (await connectGpu())!
  const { device } = gpu
  const { queue } = device
  const write = queue.writeBuffer
  const draw = GPURenderPassEncoder.prototype.draw
  let bytes = 0,
    calls = 0,
    instances = 0,
    red = -1
  const model = new EditorModel(
    new EditorDocument(
      Array.from({ length: 120 }, (_, i) => 'abcdefghijklmnopqrstuvwxyz' + i).join('\n')
    )
  )
  const view = new EditorView(document.getElementById('editor')!, model)
  device.pushErrorScope('validation')
  try {
    queue.writeBuffer = function (buffer, offset, data, start = 0, size) {
      if (data instanceof Float32Array && data.length > 4) red = data[4]!
      if (data instanceof Int32Array) bytes += 4 * (size ?? data.length - start)
      write.call(this, buffer, offset, data, start, size)
    }
    GPURenderPassEncoder.prototype.draw = function (n, count = 1, first, base) {
      calls++
      instances += count
      draw.call(this, n, count, first, base)
    }
    view.dom.style.setProperty('--salp-code-punctuation', '#f00')
    drawWithGpu(view)
    view.flush()
    if (red !== 1) errors.push('GPU palette')
    view.dom.style.setProperty('--salp-code-punctuation', '#00f')
    view.measure()
    if (Number(red) !== 0) errors.push('GPU theme refresh')
    const atlas = [...atlases.values()].find(a => a.users)!
    const texture = atlas.texture.width * atlas.texture.height * 4
    if (texture > 2048 * 192 * 4) errors.push('ASCII atlas ' + texture)
    calls = instances = bytes = 0
    view.scrollToLine(1)
    view.flush()
    const rows = view.rows.all.length
    Object.assign(window, { transfer: { texture, bytes, instances, calls, rows } })
    if (!bytes || bytes > 1900 || !instances || instances > rows * 36 || calls > 3)
      errors.push('one-line transfer ' + [bytes, instances, calls, rows])
    view.scrollToLine(0)
    instances = calls = 0
    model.edit({
      changes: [{ from: 0, to: model.text.lineEnd(0), insert: model.text.create('W'.repeat(250)) }]
    })
    view.flush()
    if (!instances || instances > rows * 36 + 256 || calls > 3)
      errors.push('one wide row expanded the screen ' + [instances, calls])
    // Incremental advances must match a fresh segmentation, including a
    // combining mark after a fast append and a joined emoji split across edits.
    model.edit({
      changes: [{ from: 0, to: model.text.lineEnd(0), insert: model.text.create('世界 a') }]
    })
    view.flush()
    for (const tail of ['x', 'abc', 'y', '\u0301', '👩', '\u200d', '💻', ' ', 'a', 'b']) {
      const from = model.text.lineEnd(0)
      model.edit({ changes: [{ from, to: from, insert: model.text.create(tail) }] })
      view.flush()
      const row = view.rows.get(0)!
      const positions = () =>
        Array.from({ length: row.text.length + 1 }, (_, i) => view.renderer!.xOf(row, i))
      const incremental = positions()
      view.measure()
      view.flush()
      if (positions().some((x, i) => x !== incremental[i]))
        errors.push('incremental shaping ' + tail)
    }
    // Exercise growth in both directions and then clear the previous tails.
    for (const content of [
      Array.from({ length: 400 }, (_, i) => String.fromCharCode(0x4e00 + i)).join(''),
      'a',
      ''
    ]) {
      model.edit({
        changes: [{ from: 0, to: model.text.lineEnd(1), insert: model.text.create(content) }]
      })
      view.flush()
    }
  } finally {
    queue.writeBuffer = write
    GPURenderPassEncoder.prototype.draw = draw
    view.dispose()
    model.dispose()
    const error = await device.popErrorScope()
    if (error) errors.push(error.message)
  }
}
