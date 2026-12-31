// @vitest-environment jsdom
import { beforeAll, expect, it, vi } from 'vite-plus/test'
import { MarkSet } from '../marks/markSet'
import type { Change } from '../model/changes'
import { EditorDocument } from '../model/document'
import { EditorModel } from '../model/editorModel'
import { createEditor, stubPage } from '../testPage'
import { defineColor, defineMark, markValue, paintOf } from '../view/palette'
import { overview } from './overview'

const PIXELS = new WeakMap<HTMLCanvasElement, Set<string>>()
let paints = 0

beforeAll(() => {
  stubPage(400, 400)
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (
    this: HTMLCanvasElement
  ) {
    const pixels = new Set<string>()
    PIXELS.set(this, pixels)
    return {
      clearRect() {
        paints++
        pixels.clear()
      },
      fillRect: (x: number, y: number) => pixels.add(`${x},${y}`)
    } as never
  })
})

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
const LINE = 'some words here\n'

const value = markValue(defineMark({ paint: paintOf(defineColor('error')), place: 'under' }), 0)

async function open() {
  const { view, model } = createEditor(LINE.repeat(300))
  const marks = new MarkSet()
  const hide = view.showMarks(marks)
  const set = (lines: number[]) => {
    const from = lines.map(line => model.text.lineStart(line) + 5)
    marks.set(
      from,
      from.map(at => at + 5),
      from.map(() => value)
    )
  }
  const mount = async () => {
    const stop = overview()(view)
    await wait(250)
    view.flush()
    await wait(20)
    const canvas = view.dom.parentElement!.lastElementChild!.querySelectorAll('canvas')
    return { stop, pixels: () => [...PIXELS.get(canvas[canvas.length - 1]!)!].sort() }
  }
  const edit = async (...changes: [from: number, to: number, insert: string][]) => {
    const list: Change[] = changes.map(([from, to, insert]) => ({
      from,
      to,
      insert: model.text.create(insert)
    }))
    model.edit({ changes: list })
    view.flush()
    await wait(5)
  }
  return { view, model, marks, hide, set, mount, edit }
}

it('is not drawn again while typing in a line', async () => {
  const { model, set, mount, edit } = await open()
  set([10, 100, 200])
  const { pixels, stop } = await mount()
  expect(pixels()).toHaveLength(3)
  paints = 0
  for (let i = 0; i < 5; i++) await edit([model.text.lineStart(50), model.text.lineStart(50), 'a'])
  expect(paints).toBe(0)
  // The mark goes with its text, before anything reports new ones.
  const at = model.text.lineStart(100)
  await edit([at + 5, at + 10, ''])
  expect(pixels()).toHaveLength(2)
  stop()
})

it('shows the same after edits as when it is opened then', async () => {
  const { model, set, mount, edit, view } = await open()
  let seed = 7
  const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n
  set([3, 40, 41, 90, 150, 220, 299])
  const live = await mount()
  for (let round = 0; round < 60; round++) {
    const { text } = model
    const from = random(text.length)
    const to = Math.min(text.length, from + random(4) * random(12))
    const insert = ['', 'x', '\n', 'ab\ncd', LINE.repeat(9)][random(5)]!
    if (random(5)) await edit([from, to, insert])
    else await edit([from >> 1, from >> 1, 'y\n'], [from, to, insert])
    if (!random(6)) {
      set([1, 1 + random(model.text.lines - 3)].sort((a, b) => a - b))
      view.flush()
      await wait(5)
    }
    if (round % 12) continue
    await wait(20)
    const shown = live.pixels()
    const fresh = await mount()
    expect(shown, `round ${round}`).toEqual(fresh.pixels())
    fresh.stop()
  }
  live.stop()
})

it('shows new marks in the frame of the editor', async () => {
  const { view, set, mount } = await open()
  set([10])
  const { pixels, stop } = await mount()
  set([10, 100, 200])
  view.flush()
  expect(pixels()).toHaveLength(3)
  stop()
})

it('stays when the language changes, which is an update without changes', async () => {
  const { model, set, mount } = await open()
  set([10, 100])
  const { pixels, stop } = await mount()
  model.document.language = { ...model.language }
  await wait(250)
  expect(pixels()).toHaveLength(2)
  stop()
})

it('is drawn again when one set of marks takes the place of another', async () => {
  const { view, model, set, marks, hide, mount } = await open()
  set([10])
  const other = new MarkSet()
  const at = model.text.lineStart(200) + 5
  other.set([at], [at + 5], [value])
  const { pixels, stop } = await mount()
  const first = pixels()
  hide()
  const hideOther = view.showMarks(other)
  view.flush()
  await wait(50)
  expect(pixels()).toHaveLength(1)
  expect(pixels()).not.toEqual(first)
  hideOther()
  view.showMarks(marks)
  view.flush()
  await wait(50)
  expect(pixels()).toEqual(first)
  stop()
})

it('shows the next document of the view in the same elements, from its first frame', async () => {
  const { view, set, mount } = await open()
  set([10, 100, 200])
  const { pixels, stop } = await mount()
  const strip = view.dom.parentElement!.lastElementChild
  const next = new EditorModel(new EditorDocument(LINE.repeat(300)))
  view.open(next)
  const marks = new MarkSet()
  const at = next.text.lineStart(150)
  marks.set([at], [at + 4], [value])
  view.showMarks(marks)
  view.flush()
  expect(view.dom.parentElement!.lastElementChild).toBe(strip)
  expect(pixels()).toHaveLength(1)
  // It follows the edits of the new document, and no longer those of the old one.
  next.edit({ changes: [{ from: at, to: at + 4, insert: next.text.create('') }] })
  view.flush()
  expect(pixels()).toHaveLength(0)
  stop()
})
