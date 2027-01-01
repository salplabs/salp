// @vitest-environment jsdom
import { beforeAll, expect, it } from 'vite-plus/test'
import { javascript } from '../language/javascript'
import { plainText, type Language } from '../language/language'
import { json } from '../language/json'
import { mainRange } from '../model/selection'
import { createEditor, stubPage } from '../testPage'
import { StickyLines } from './stickyLines'

beforeAll(() => stubPage(400, 400))

const lines = (count: number, text: string) => `${text}\n`.repeat(count)

function scrolledTo(text: string, top: number, language: Language = json) {
  const { view, model } = createEditor(text, {}, language)
  if (language.findBrackets) model.text.readBrackets(Infinity)
  view.flush()
  const sticky = new StickyLines(view)
  const scrollTo = (top: number) => {
    view.dom.scrollTop = top
    view.dom.dispatchEvent(new Event('scroll'))
  }
  scrollTo(top)
  const rows = () =>
    [...view.dom.querySelectorAll('.salp-code-sticky-row')].map(row => [
      Number(row.lastChild!.textContent),
      row.firstChild!.textContent
    ])
  return { view, model, rows, scrollTo, sticky }
}

const NESTED = `{\n  "a": {\n    "b": {\n${lines(20, '      "x": 1,')}    }\n  }\n}\n`

it('keeps the lines of the blocks around the top', () => {
  const { rows, scrollTo, view } = scrolledTo(NESTED, 0)
  expect(rows()).toEqual([])
  scrollTo(100)
  expect(rows()).toEqual([
    [2, '  "a": {'],
    [3, '    "b": {']
  ])
  expect(view.stickyHeight).toBe(40)
  // The end of the inner block arrives and pushes its row up.
  scrollTo(23 * 20 - 30)
  expect(view.stickyHeight).toBe(30)
})

it('follows edits of the lines that it shows', () => {
  const { rows, model, view } = scrolledTo(NESTED, 100)
  model.edit({ changes: [{ from: 5, to: 6, insert: model.text.create('name') }] })
  view.flush()
  expect(rows()[0]).toEqual([2, '  "name": {'])
  model.edit({ changes: [{ from: 0, to: 0, insert: model.text.create('\n') }] })
  view.flush()
  expect(rows()[0]![0]).toBe(3)
})

it('shows where a function with many parameters starts', () => {
  const code = `function run(\n  a,\n  b\n) {\n${lines(20, '  a()')}}\n`
  expect(scrolledTo(code, 200, javascript).rows()).toEqual([[1, 'function run(']])
})

it('goes by indentation without brackets', () => {
  const text = `outer\n${lines(20, '  inner')}next\n`
  expect(scrolledTo(text, 100, plainText).rows()).toEqual([[1, 'outer']])
})

it('goes to a line that is clicked', () => {
  const { view, model, rows } = scrolledTo(NESTED, 200)
  view.dom
    .querySelectorAll('.salp-code-sticky-row')[1]!
    .dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }))
  view.flush()
  expect(mainRange(model.selection).head).toBe(model.text.lineStart(2) + 4)
  expect(view.scrollTop).toBe(40)
  expect(rows()).toHaveLength(2)
})

it('waits for the brackets above in a large file instead of holding up the jump', () => {
  const { view, model } = createEditor(
    `{\n  "a": {\n${lines(120_000, '    "x": { "y": 1 },')}  }\n}\n`
  )
  view.dom.scrollTop = 2_300_000
  view.dom.dispatchEvent(new Event('scroll'))
  const sticky = new StickyLines(view)
  const count = (part = '') => view.dom.querySelectorAll(`.salp-code-sticky-row ${part}`).length
  expect(count()).toBe(0)
  expect(model.text.readBrackets(0)).toBe(false)
  model.text.readBrackets(Infinity)
  view.requestRender()
  view.flush()
  expect(count('.salp-code-bracket-1')).toBe(1)
  sticky.dispose()
  view.dispose()
})

it('shows the same blocks on an empty line as on the next one', () => {
  const text = `a\n  b\n${'    c\n\n'.repeat(20)}  d\ne\n`
  const { rows, scrollTo } = scrolledTo(text, 160, plainText)
  const expected = [
    [1, 'a'],
    [2, '  b']
  ]
  expect(rows()).toEqual(expected)
  scrollTo(180)
  expect(rows()).toEqual(expected)
})
