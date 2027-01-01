// @vitest-environment jsdom
import { guides } from './extensions/guides'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { beforeAll, expect, it } from 'vite-plus/test'
import { Search, SelectionMatches, StickyLines } from './features'
import { json } from './language/json'
import { MarkSet } from './marks/markSet'
import { typeText } from './model/commands'
import { EditorDocument } from './model/document'
import { EditorModel } from './model/editorModel'
import { singleSelection } from './model/selection'
import { stubPage } from './testPage'
import { EditorView } from './view/editorView'
import { LabelSet } from './view/labels'
import { defineColor, defineMark, markValue, OUTLINE, paintOf, WAVE } from './view/palette'
import { BoxList, drawFrame, SurfacePainter } from './view/drawn'
import type { Canvas, Surface } from './view/surface'

/**
 * A feature that does not fit has to become cheaper. The limits leave room for a busy computer;
 * `pnpm bench:browser` has closer ones, and also counts what the browser does.
 */
// Runners in CI are slower, and share the machine with the tests of other packages.
const SLOWER = process.env.CI ? 3 : 1
const LONGEST_FRAME_MS = SLOWER
const LONGEST_OPENING_MS = 5 * SLOWER
const LARGEST_HEAP_MB = 3

beforeAll(() => stubPage(1200, 1000))

/** Stands in for the graphics card, whose part of a frame is not the editor's work. */
const createSurface = (): Surface & Canvas => ({
  element: document.createElement('canvas'),
  scale: devicePixelRatio,
  incomplete: false,
  createPainter: dom => new SurfacePainter(dom),
  createBoxes: () => new BoxList(),
  configure() {},
  resize() {},
  draw(view) {
    drawFrame(this, view)
  },
  begin() {},
  gutter() {},
  box() {},
  row() {},
  number() {},
  text() {},
  color: () => 0,
  end() {},
  xOf: () => 0,
  dispose() {}
})

const BLOCK = 40
const LINE = '    { "minecraft:entry": { "value": [1, 2.5], "color": "#ff8800", "on": true } },\n'
const LINES = Math.floor(1e6 / LINE.length)
/** Objects in objects, so that there are lines to keep at the top. The outer one is the file. */
const MEGABYTE = Array.from({ length: LINES }, (_, line) => {
  const at = line % BLOCK
  const text =
    line === 0
      ? '{ "all": {'
      : line === LINES - 1
        ? '}}'
        : at === 0
          ? '  "block": {'
          : at === 1
            ? '    "part": {'
            : at === BLOCK - 1
              ? '  }},'
              : ''
  return text ? `${text.padEnd(LINE.length - 1)}\n` : LINE
}).join('')

const median = (values: number[]) => values.toSorted((a, b) => a - b)[values.length >> 1]!

/** The time that most runs stay below, whatever else the computer is doing. */
function typicalTime(runs: number, run: (index: number) => void): number {
  const times: number[] = []
  for (let index = 0; index < runs; index++) {
    const start = performance.now()
    run(index)
    times.push(performance.now() - start)
  }
  return median(times)
}

function open(text: string) {
  const model = new EditorModel(new EditorDocument(text, json))
  const view = new EditorView(document.body, model, { wraps: true })
  view.use(guides)
  view.setSurface(createSurface())
  view.flush()
  return { model, view }
}

/** Decorates every line in every way there is. */
function decorate(view: EditorView): void {
  const { lines } = view.model.text
  const starts = Int32Array.from({ length: lines - 1 }, (_, index) => index * LINE.length)
  const wave = markValue(
    defineMark({ place: 'under', paint: paintOf(defineColor('red'), WAVE) }),
    0
  )
  const outline = markValue(
    defineMark({ place: 'text', paint: paintOf(defineColor('blue'), OUTLINE) }),
    0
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
    { length: starts.length * 6 },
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
  new StickyLines(view)
  new SelectionMatches(view)
  const search = new Search(view)
  search.query = { text: 'color' }
}

it.each([1, 20])('draws fast in %i MB with every feature on', megabytes => {
  const { model, view } = open(MEGABYTE.repeat(megabytes))
  decorate(view)
  model.text.readBrackets(Infinity)
  const middle = model.text.lineStart(model.text.lines >> 1) + 34
  model.select(singleSelection(middle))
  view.reveal()
  view.flush()
  const scrollBy = (pixels: number) => {
    view.dom.scrollTop += pixels
    view.dom.dispatchEvent(new Event('scroll'))
  }
  const times = {
    type: typicalTime(300, () => {
      typeText(model, 'x')
      view.reveal()
      view.flush()
    }),
    'scroll by a line': typicalTime(300, () => scrollBy(view.lineHeight)),
    'jump 3 pages': typicalTime(300, index => scrollBy((index % 100 < 50 ? 3 : -3) * view.height))
  }
  for (const [name, time] of Object.entries(times)) {
    console.log(`${megabytes} MB, ${name}: ${time.toFixed(3)} ms`)
    expect(time, name).toBeLessThan(LONGEST_FRAME_MS)
  }
  view.dispose()
})

it('opens fast', () => {
  const time = typicalTime(31, () => open(MEGABYTE).view.dispose())
  console.log(`Open 1 MB: ${time.toFixed(2)} ms`)
  expect(time).toBeLessThan(LONGEST_OPENING_MS)
})

it('needs little more memory than the text', () => {
  setFlagsFromString('--expose-gc')
  const collectGarbage = runInNewContext('gc') as () => void
  const heap = () => {
    collectGarbage()
    return process.memoryUsage().heapUsed / 1e6
  }
  open(MEGABYTE).view.dispose()
  const before = heap()
  // Not a string that this file keeps in memory anyway.
  const { model, view } = open(MEGABYTE.replaceAll('entry', 'thing'))
  model.text.readBrackets(Infinity)
  const size = heap() - before
  console.log(`Memory with 1 MB open: ${size.toFixed(2)} MB`)
  expect(size).toBeGreaterThan(0.5)
  expect(size).toBeLessThan(LARGEST_HEAP_MB)
  view.dispose()
})

it('keeps scratch storage proportional to typical mark and token counts', () => {
  const { view, model } = open(MEGABYTE)
  try {
    expect(view.rows.all.length).toBeGreaterThan(10)
    const bytes = view.rows.all.reduce((sum, row) => sum + row.painted.data.byteLength, 0)
    expect(bytes / view.rows.all.length).toBeLessThanOrEqual(192)
    expect(view['marks'].from.byteLength).toBeLessThanOrEqual(64)
  } finally {
    view.dispose()
    model.dispose()
  }
})
