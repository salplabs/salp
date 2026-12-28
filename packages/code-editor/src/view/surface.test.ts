// @vitest-environment jsdom
import { beforeAll, beforeEach, expect, it, vi } from 'vite-plus/test'
import { singleSelection } from '../model/selection'
import { createEditor, stubPage } from '../testPage'
import { BoxList, drawFrame, SurfacePainter } from './drawn'
import type { Canvas, Surface } from './surface'

beforeAll(() => stubPage())
beforeEach(() => document.body.replaceChildren())

/** Notes which rows it draws. */
function createSurface() {
  const drawn: string[] = []
  const surface: Surface & Canvas = {
    element: document.createElement('canvas'),
    scale: devicePixelRatio,
    incomplete: false,
    createPainter: page => new SurfacePainter(page),
    createBoxes: () => new BoxList(),
    configure: vi.fn(),
    draw(view) {
      drawFrame(this, view)
    },
    begin: () => void (drawn.length = 0),
    box() {},
    row: ({ text }) => void drawn.push(text),
    gutter() {},
    number() {},
    text() {},
    color: () => 0,
    end() {},
    xOf: () => 0,
    dispose: vi.fn()
  }
  return { surface, drawn }
}
const TEXT = '{\n  "a": 1\n}'

it('takes over from the page and gives back, without losing the place', () => {
  const { view, model, rows } = createEditor(TEXT)
  model.select(singleSelection(3))
  view.focus()
  view.flush()
  const { surface, drawn } = createSurface()
  view.setSurface(surface)
  expect(drawn).toEqual(['{', '  "a": 1', '}'])
  // Only the row with the caret is in the page, for the keyboard.
  expect(rows()).toEqual(['  "a": 1'])
  expect(view.dom.querySelector('.salp-code-line-numbers > *')).toBeNull()
  expect(getSelection()!.anchorNode!.textContent).toBe('  "a": 1')

  view.setSurface()
  expect(surface.dispose).toHaveBeenCalledOnce()
  expect(rows()).toEqual(['{', '  "a": 1', '}'])
  expect(view.dom.querySelectorAll('.salp-code-line-numbers > *')).toHaveLength(3)
  expect(getSelection()!.focusOffset).toBe(1)
  model.edit({ changes: [{ from: 0, to: 1, insert: model.text.create('[') }] })
  view.flush()
  expect(rows()[0]).toBe('[')
  view.dispose()
})

it('waits until an IME is done', () => {
  const { view } = createEditor(TEXT)
  view.focus()
  view.flush()
  const send = (type: string) => view.content.dispatchEvent(new CompositionEvent(type))
  const { surface, drawn } = createSurface()
  send('compositionstart')
  view.setSurface(surface)
  expect(drawn).toEqual([])
  send('compositionend')
  expect(drawn).toHaveLength(3)
  view.dispose()
})

it('leaves lines with joined letters to the page', () => {
  const { view, model, rows } = createEditor('{\n  "a": "مرحبا"\n}')
  const { surface, drawn } = createSurface()
  view.setSurface(surface)
  expect(drawn).toEqual(['{', '}'])
  const shown = () => view.dom.querySelector('.salp-code-row-shown')?.textContent
  expect(shown()).toBe('  "a": "مرحبا"')
  model.edit({ changes: [{ from: 10, to: 15, insert: model.text.create('hi') }] })
  view.flush()
  expect(shown()).toBeUndefined()
  expect(drawn).toEqual(['{', '  "a": "hi"', '}'])
  model.undo()
  view.flush()
  expect(shown()).toBe('  "a": "مرحبا"')
  model.edit({ changes: [{ from: 0, to: model.text.length, insert: model.text.create('') }] })
  view.flush()
  expect(rows().join('')).toBe('')
  view.dispose()
})

it('does not keep a surface that comes too late', () => {
  const { view } = createEditor(TEXT)
  const { surface } = createSurface()
  view.dispose()
  view.setSurface(surface)
  expect(surface.dispose).toHaveBeenCalledOnce()
})
