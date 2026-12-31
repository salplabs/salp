import { expect, it, vi } from 'vite-plus/test'
import { LineLayout } from '../layout/lineLayout'
import { json } from '../language/json'
import { EditorDocument } from '../model/document'
import { EditorModel } from '../model/editorModel'
import type { EditorView } from '../view/editorView'
import { minimap, width } from './minimap'

it('bounds tokenization, storage and uploads by the window and the changed rows', () => {
  let reads = 0,
    uploads = 0
  const model = new EditorModel(
    new EditorDocument(Array.from({ length: 2000 }, (_, i) => '  ' + i + ' true').join('\n'), {
      ...json,
      tokenize(...args) {
        reads++
        return json.tokenize(...args)
      }
    })
  )
  const layout = new LineLayout(20, model.text.lines)
  model.subscribe(update => layout.apply(update))
  const view = {
    model,
    layout,
    height: 800,
    lineHeight: 20,
    tabSize: 2,
    rows: { get: () => undefined },
    segmentStart: () => 0
  } as unknown as EditorView
  const palette = Uint32Array.from({ length: width }, (_, i) => i + 1)
  let painted = new Uint32Array(0)
  const canvas = {
    style: {},
    getContext: () => ({
      fillRect() {},
      getImageData: () => ({ data: palette }),
      createImageData: (w: number, h: number) => ({ data: new Uint32Array(w * h) }),
      putImageData: ({ data }: { data: Uint32Array }) => {
        uploads++
        painted = data.slice()
      }
    })
  } as unknown as HTMLCanvasElement
  const map = minimap(view, canvas, [])
  model.document.subscribe(map.update)
  let top = 200
  map.render(top, true)
  expect(reads).toBe(400)
  expect(painted.byteLength).toBe(128000)
  map.render(top, false)
  expect(uploads).toBe(1)
  function check(max: number) {
    reads = 0
    map.render(top, false)
    expect(reads).toBeLessThanOrEqual(max)
    const result = painted
    map.render(top, true)
    expect(result).toEqual(painted)
  }
  top++
  check(1)
  top -= 10
  check(10)
  function insert(line: number, str: string) {
    const from = model.text.lineStart(line)
    model.edit({ changes: [{ from, to: from, insert: model.text.create(str) }] })
  }
  const old = uploads
  const at = model.text.lineStart(205) + 2
  model.edit({ changes: [{ from: at, to: at + 1, insert: model.text.create('8') }] })
  map.render(top, false)
  expect(uploads).toBe(old)
  insert(210, '123')
  check(1)
  insert(250, '123')
  insert(260, '23')
  check(2)
  insert(270, 'false\n')
  check(2)
  model.undo()
  check(2)
  insert(240, '*/')
  check(1)
  insert(230, '/*')
  check(11)
  insert(1800, 'x')
  check(0)
  insert(10, 'true\n')
  check(1)
  // Most of the window is below the last line. A key there looks up only the row it is in.
  top = model.text.lines - 5
  map.render(top, false)
  insert(model.text.lines - 1, 'x')
  const lookups = vi.spyOn(layout, 'lineAt')
  map.render(top, false)
  expect(lookups).toHaveBeenCalledTimes(1)
  check(0)
  insert(model.text.lines - 1, 'true\n')
  check(2)
  model.undo()
  check(2)
  // Below a document that ends in the window, only its own rows are looked up, and those of lines
  // that go away are cleared.
  top = 0
  const { length } = model.text
  const from = model.text.lineStart(30)
  model.edit({ changes: [{ from, to: length, insert: model.text.create('') }] })
  lookups.mockClear()
  map.render(top, true)
  expect(lookups).toHaveBeenCalledTimes(31)
  expect(painted.subarray(0, 30 * width).some(Boolean)).toBe(true)
  model.edit({
    changes: [{ from: model.text.lineStart(12), to: from, insert: model.text.create('') }]
  })
  map.render(top, false)
  expect(painted.subarray(0, 12 * width).some(Boolean)).toBe(true)
  expect(painted.subarray(12 * width).some(Boolean)).toBe(false)
  check(0)
  model.undo()
  model.undo()
  check(400)
  // The next document of the view is drawn in full, and then follows its own edits.
  const next = new EditorModel(new EditorDocument('1\n'.repeat(2000), model.language))
  next.subscribe(update => layout.apply(update))
  next.document.subscribe(map.update)
  layout.open(next.text.lines)
  Object.assign(view, { model: next })
  top = 200
  check(400)
  next.edit({ changes: [{ from: 600, to: 600, insert: next.text.create('2') }] })
  check(1)
  model.dispose()
})
