// @vitest-environment jsdom
import { beforeAll, expect, it, vi } from 'vite-plus/test'
import { json } from './language/json'
import { MarkSet } from './marks/markSet'
import { typeText } from './model/commands'
import { EditorDocument } from './model/document'
import { EditorModel } from './model/editorModel'
import { singleSelection } from './model/selection'
import { EditorView } from './view/editorView'
import { LabelSet } from './view/labels'
import { defineColor, defineMark, markValue, OUTLINE, paintOf, WAVE } from './view/palette'
import type { Surface } from './view/surface'

/** A feature that does not fit has to become cheaper. */
const LONGEST_KEYSTROKE_MS = 1

beforeAll(() => {
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {}
  }))
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    }
  )
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', { get: () => 1200 })
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', { get: () => 1000 })
})

/** Stands in for the graphics card, whose part of a frame is not the editor's work. */
const createSurface = (): Surface => ({
  element: document.createElement('canvas'),
  scale: devicePixelRatio,
  incomplete: false,
  configure() {},
  begin() {},
  box() {},
  row() {},
  number() {},
  text() {},
  color: () => 0,
  end() {},
  xOf: () => 0,
  dispose() {}
})

/** Finds the time that most keystrokes stay below, whatever else the computer is doing. */
function typicalKeystroke(view: EditorView, model: EditorModel): number {
  const times: number[] = []
  for (let index = 0; index < 400; index++) {
    const start = performance.now()
    typeText(model, 'x')
    view.reveal()
    view.flush()
    times.push(performance.now() - start)
  }
  return times.toSorted((a, b) => a - b)[200]!
}

it.each([1, 20])('types fast in %i MB with every feature on', megabytes => {
  const line = '    { "minecraft:entry": { "value": [1, 2.5], "color": "#ff8800", "on": true } },\n'
  const lines = Math.ceil((megabytes * 1e6) / line.length)
  const document_ = new EditorDocument(line.repeat(lines), json)
  const model = new EditorModel(document_)
  const view = new EditorView(document.body, model, { surface: createSurface(), wraps: true })

  const starts = Int32Array.from({ length: lines }, (_, index) => index * line.length)
  const wave = markValue(defineMark({ place: 'under', paint: paintOf(defineColor('red'), WAVE) }))
  const outline = markValue(
    defineMark({ place: 'text', paint: paintOf(defineColor('blue'), OUTLINE) })
  )
  const problems = new MarkSet()
  problems.set(
    starts.map(start => start + 7),
    starts.map(start => start + 22),
    starts.map((_, index) => (index % 2 ? wave : outline))
  )
  view.showMarks(problems)
  // A language server colors every word on the screen.
  const colors = new MarkSet()
  const words = Int32Array.from(
    { length: lines * 6 },
    (_, index) => starts[(index / 6) | 0]! + 6 + (index % 6) * 11
  )
  colors.set(
    words,
    words.map(from => from + 6),
    words.map((_, index) => 1 + (index % 8))
  )
  view.showColors(colors)
  const labels = new LabelSet()
  labels.setLabels(
    starts.map(start => start + 56),
    [...starts].map(() => ({ text: '  ', swatch: '#ff8800' }))
  )
  view.showLabels(labels)

  model.text.readBrackets(json.findBrackets!, Infinity)
  model.select(singleSelection(starts[lines >> 1]! + 34))
  view.reveal()
  view.flush()
  const time = typicalKeystroke(view, model)
  console.log(`Keystroke in ${megabytes} MB: ${time.toFixed(3)} ms`)
  expect(time).toBeLessThan(LONGEST_KEYSTROKE_MS)
  view.dispose()
})
