// @vitest-environment jsdom
import { beforeAll, expect, it, vi } from 'vite-plus/test'
import { json } from '../language/json'
import { MarkSet } from '../marks/markSet'
import { EditorDocument } from '../model/document'
import { EditorModel } from '../model/editorModel'
import { mainRange, singleSelection } from '../model/selection'
import { EditorView, type EditorViewOptions } from './editorView'
import { editorCommands, runCommand } from './keymap'
import { LabelSet } from './labels'
import { moveByRows } from './movement'
import { defineColor, defineMark, markValue } from './palette'

const WIDTH = 400
const HEIGHT = 200

/** The page has no layout in tests, so the editor is 200 pixels high, with lines of 20. */
beforeAll(() => {
  vi.stubGlobal(
    'DOMRect',
    class {
      width = 0
    }
  )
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
  Range.prototype.getBoundingClientRect = () => new DOMRect()
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', { get: () => WIDTH })
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', { get: () => HEIGHT })
})

const create = (text: string, options: EditorViewOptions = {}) => {
  const model = new EditorModel(new EditorDocument(text, json))
  const view = new EditorView(document.body, model, { paint: 'spans', ...options })
  view.measure()
  view.flush()
  const rows = () => [...view.content.children].map(row => row.textContent)
  return { model, view, rows }
}

const LINE = 'one two three four five six seven eight nine ten eleven twelve'

it('wraps lines and moves through their rows', () => {
  const { model, view, rows } = create(`${LINE}\nshort\n${LINE}`, { wraps: true })
  const { wrapColumns } = view
  expect(rows().join('')).toBe(`${LINE}short${LINE}`)
  expect(rows().every(row => row!.trimEnd().length <= wrapColumns)).toBe(true)
  expect(view.layout.rowsOf(0)).toBeGreaterThan(1)

  model.select(singleSelection(2))
  let goals = moveByRows(view, 1, false)
  expect(mainRange(model.selection).head).toBe(rows()[0]!.length + 2)
  while (model.text.lineAt(mainRange(model.selection).head) === 0)
    goals = moveByRows(view, 1, false, goals)
  expect(mainRange(model.selection).head).toBe(LINE.length + 1 + 2)
  goals = moveByRows(view, -1, false, goals)
  expect(model.text.lineAt(mainRange(model.selection).head)).toBe(0)
  moveByRows(view, -99, false, goals)
  expect(mainRange(model.selection).head).toBe(0)
  view.dispose()
})

it('keeps the column across short lines', () => {
  const { model, view } = create('long line\n\n\tlong')
  model.select(singleSelection(7))
  const goals = moveByRows(view, 1, false)
  expect(mainRange(model.selection).head).toBe(10)
  moveByRows(view, 1, false, goals)
  // The tab is four columns wide.
  expect(mainRange(model.selection).head).toBe(15)
  view.dispose()
})

it('folds what is between two brackets and opens it for an edit', () => {
  const { model, view, rows } = create('{\n  "a": {\n    "b": 1,\n    "c": [\n    ]\n  }\n}')
  expect(view.foldableBelow(2)).toBe(0)
  view.toggleFold(1)
  view.flush()
  expect(rows()).toEqual(['{', '  "a": {', '  }', '}'])
  expect(view.content.querySelector('[data-label]')?.getAttribute('data-label')).toBe(' ⋯ ')
  model.select(singleSelection(3))
  moveByRows(view, 1, false)
  expect(model.text.lineAt(mainRange(model.selection).head)).toBe(5)

  const at = model.text.lineStart(3)
  model.edit({ changes: [{ from: at, to: at, insert: model.text.create('x') }] })
  view.flush()
  expect(rows()).toHaveLength(7)
  view.dispose()
})

it('draws marks, colors and labels that move with the text', () => {
  const { model, view, rows } = create('{ "key": 12 }')
  const boxes = (color: string) =>
    [...view.canvas.querySelectorAll<HTMLElement>('.salp-code-box')]
      .filter(box => box.style.getPropertyValue('--salp-code-paint').includes(color))
      .map(({ style }) => [
        parseFloat(style.left) / view.charWidth,
        parseFloat(style.width) / view.charWidth
      ])
  const style = defineMark({ paint: defineColor('test'), place: 'text' })
  const marks = new MarkSet()
  marks.set([2], [7], [markValue(style, 5)])
  view.showMarks(marks)
  const colors = new MarkSet()
  colors.set([9], [11], [7])
  view.showColors(colors)
  view.flush()
  expect(boxes('test')).toEqual([[2, 5]])
  expect(view.content.querySelector('.salp-code-type')?.textContent).toBe('12')

  const labels = new LabelSet()
  labels.setLabels([0, 9], [{ text: 'ab' }, { text: 'n: ' }])
  view.showLabels(labels)
  model.edit({ changes: [{ from: 0, to: 0, insert: model.text.create('\n') }] })
  view.flush()
  expect(rows()).toEqual(['', '{ "key": 12 }'])
  expect(boxes('test')).toEqual([[4, 5]])
  const labelled = [...view.content.querySelectorAll<HTMLElement>('[data-label]')]
  expect(labelled.map(({ dataset, textContent }) => [dataset.label, textContent])).toEqual([
    ['ab', '{'],
    ['n: ', '12']
  ])
  view.dispose()
})

it('runs commands for keys, but not in a read-only editor', () => {
  const { model, view } = create('{\n  "a": 1,\n  "b": 2\n}')
  const press = (key: string, modifiers: KeyboardEventInit = {}) => {
    const event = new KeyboardEvent('keydown', { key, cancelable: true, ...modifiers })
    view.content.dispatchEvent(event)
    return event.defaultPrevented
  }
  const ctrl = { ctrlKey: true }
  model.select(singleSelection(4))
  expect(press('ArrowDown', { shiftKey: true })).toBe(true)
  expect(mainRange(model.selection)).toEqual({ anchor: 4, head: 14 })
  expect(press('ArrowRight', ctrl)).toBe(true)
  expect(mainRange(model.selection).head).toBe(15)
  press('ArrowUp', { ...ctrl, altKey: true })
  expect(model.selection.ranges.map(({ head }) => head)).toEqual([5, 15])
  press('Escape')
  expect(press('Escape')).toBe(false)

  model.select(singleSelection(0))
  press('|', { ...ctrl, shiftKey: true, code: 'Backslash' })
  expect(mainRange(model.selection).head).toBe(model.text.length - 1)
  press('u', ctrl)
  expect(mainRange(model.selection).head).toBe(0)
  // Not a command: AltGr on a German keyboard.
  expect(press('{', { ...ctrl, altKey: true, code: 'Digit7' })).toBe(false)

  const before = model.text.toString()
  runCommand(view, editorCommands.toggleComment)
  expect(model.text.toString()).toBe(`// ${before}`)
  view.setOptions({ readOnly: true })
  expect(runCommand(view, editorCommands.deleteLine)).toBe(false)
  press('Enter')
  press('Backspace')
  expect(model.text.toString()).toBe(`// ${before}`)
  view.dispose()
})

it('points out characters that cannot be seen', () => {
  const { view } = create('{\u200b}')
  expect(view.canvas.querySelectorAll('.salp-code-outline')).toHaveLength(1)
  view.dispose()
})
