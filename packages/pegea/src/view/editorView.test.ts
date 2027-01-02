// @vitest-environment jsdom
import { beforeAll, describe, expect, it, vi } from 'vite-plus/test'
import { StickyLines } from '../extensions/stickyLines'
import { pasteFromClipboard } from '../features/clipboard'
import { json } from '../language/json'
import { MarkSet } from '../marks/markSet'
import { insertText } from '../model/commands'
import { EditorDocument } from '../model/document'
import { EditorModel } from '../model/editorModel'
import { insertNewline } from '../model/newline'
import { mainRange, singleSelection } from '../model/selection'
import { createEditor, lineNumbers, rowTokens, stubPage } from '../testPage'
import { EditorView } from './editorView'
import { editorCommands } from '../commands'
import { runCommand } from './keymap'
import { LabelSet } from './labels'
import { moveByRows } from './movement'
import { defineColor, defineMark, markValue } from './palette'

beforeAll(() => stubPage())
const create = createEditor

const LINE = 'one two three four five six seven eight nine ten eleven twelve'

const modelOf = (text: string) => new EditorModel(new EditorDocument(text, json))

describe('another document in the same view', () => {
  it('takes over the elements and the keyboard, and nothing of the last document', () => {
    const { model, view, rows } = create('{\n  "a": {\n    "b": 1\n  }\n}\n' + 'x\n'.repeat(200))
    const marks = new MarkSet()
    marks.set([2], [3], [markValue(defineMark({ paint: 1, place: 'text' }), 0)])
    view.showMarks(marks)
    view.toggleFold(1)
    view.focus()
    view.scrollToLine(90)
    view.flush()
    const elements = view.rows.all.map(({ element }) => element)

    const next = modelOf('first\nsecond')
    view.open(next)
    view.flush()
    expect(view.model).toBe(next)
    expect(rows()).toEqual(['first', 'second'])
    expect(view.rows.all.every(({ element }) => elements.includes(element))).toBe(true)
    expect(view.canvas.querySelectorAll('.pegea-box:not(:empty)')).toHaveLength(0)
    expect(view.scrollPosition).toEqual({ line: 0, offset: 0 })
    expect(view.hasFocus).toBe(true)

    // The last document may still change in another editor.
    model.edit({ changes: [{ from: 0, to: 0, insert: model.text.create('late') }] })
    view.flush()
    expect(rows()).toEqual(['first', 'second'])
    next.edit({ changes: [{ from: 0, to: 0, insert: next.text.create('the ') }] })
    view.flush()
    expect(rows()).toEqual(['the first', 'second'])
    expect(view.layout.hiddenBelow(1)).toBeFalsy()
    view.dispose()
  })

  it('starts at a place, and knows it before the first frame', () => {
    const { view } = create('short')
    const place = { line: 50, offset: 5, left: 0 }
    view.open(modelOf('line\n'.repeat(200)), view.options, place)
    expect(view.scrollPosition).toMatchObject({ line: 50, offset: 5 })
    view.flush()
    expect(view.scrollPosition).toEqual({ line: 50, offset: 5 })
    expect(view.dom.scrollTop).toBe(view.scrollTop)
    view.dispose()
  })

  it('does not paste into it what was asked for in the last one', async () => {
    const { model, view } = create('one')
    let paste = (_: string) => {}
    vi.stubGlobal('navigator', {
      ...navigator,
      clipboard: { readText: () => new Promise<string>(resolve => (paste = resolve)) }
    })
    const isPasted = pasteFromClipboard(view)
    const next = modelOf('two')
    view.open(next)
    paste('text')
    expect(await isPasted).toBe(false)
    expect([model.text.toString(), next.text.toString()]).toEqual(['one', 'two'])
    view.dispose()
  })

  it('ends what an IME was composing', () => {
    const { model, view } = create('one')
    view.focus()
    const field = view.input.element as HTMLTextAreaElement
    field.dispatchEvent(new Event('compositionstart', { bubbles: true }))
    field.value = 'にone'
    const next = modelOf('two')
    view.open(next)
    expect(field.value).toBe('')
    expect(view.input.composed).toBeUndefined()
    field.dispatchEvent(new Event('compositionend', { bubbles: true }))
    expect([model.text.toString(), next.text.toString()]).toEqual(['one', 'two'])
    view.dispose()
  })
})

it('places every row right after the width changed', () => {
  const { view } = create(`${LINE}\n${LINE}\nshort\nshort\nshort`, { wraps: true })
  stubPage(200)
  view.measure()
  const gaps = view.rows.all.map(({ element }) => parseInt(element.style.marginTop))
  expect(gaps).toEqual(gaps.map(() => 0))
  stubPage()
  view.dispose()
})

it('goes back to a place near the end of wrapped lines, and stays there', () => {
  const text = Array(40).fill(LINE).join('\n')
  const { view } = create(text, { wraps: true })
  view.scrollToLine(34, 5)
  const place = view.scrollPosition
  expect(place).toEqual({ line: 34, offset: 5 })
  view.flush()
  expect(view.scrollPosition).toEqual(place)
  // As a tab that opens again does, before anything was drawn.
  const { model } = view
  const again = new EditorView(document.body, model, { wraps: true })
  again.scrollToLine(place.line, place.offset)
  again.flush()
  expect(again.scrollPosition).toEqual(place)
  // Lines are measured again after these.
  again.setOptions({ whitespace: true })
  again.flush()
  expect(again.scrollPosition).toEqual(place)
  expect(again.dom.scrollTop).toBe(again.scrollTop)
  view.dispose()
  again.dispose()
})

it('stays where it is when it gets the focus', () => {
  const { view } = create('line\n'.repeat(200))
  view.scrollToLine(100)
  view.flush()
  // WebKit scrolls to the caret, although it should not.
  view.content.addEventListener('focus', () => (view.dom.scrollTop = 0))
  view.focus()
  expect(view.hasFocus).toBe(true)
  expect(view.dom.scrollTop).toBe(2000)
  view.dispose()
})

it('wraps at the width of narrow fields, and keeps the rows while it is hidden', () => {
  stubPage(100)
  const text = `\t\tmath.sin(variable.emitter_age) 😀😀😀😀😀😀`
  const { view, rows } = create(text, { wraps: true, gutter: false })
  const { wrapColumns } = view
  expect(wrapColumns * view.charWidth).toBeLessThanOrEqual(100)
  expect(
    rows()
      .slice(1)
      .every(row => row!.trimEnd().length <= wrapColumns)
  ).toBe(true)
  stubPage(0)
  view.measure()
  view.flush()
  expect(view.wrapColumns).toBe(wrapColumns)
  stubPage(10)
  view.measure()
  view.flush()
  expect(view.wrapColumns).toBe(4)
  expect(rows().length).toBeGreaterThan(5)
  stubPage()
  view.dispose()
})

it('keeps the number of the active line apart when numbers come back', () => {
  const { view } = create('a\nb')
  view.setOptions({ lineNumbers: false })
  expect(view.dom.querySelector('.pegea-line-numbers > *')).toBeNull()
  view.setOptions({ lineNumbers: true })
  view.flush()
  expect(lineNumbers(view)).toEqual(['1', '2'])
  expect(view.dom.querySelector('.pegea-line-number-active')?.textContent).toBe('1')
  view.dispose()
})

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

it('keeps the column beyond an emoji at the edge of a long line slice', () => {
  const first = 'a'.repeat(5000)
  const second = 'b'.repeat(3999) + '😀' + 'c'.repeat(2000)
  const { model, view } = create(first + '\n' + second, { wraps: false })
  model.select(singleSelection(first.length))
  moveByRows(view, 1, false)
  expect(mainRange(model.selection).head).toBe(first.length + 1 + 5000)
  insertText(model, 'x')
  expect(model.text.toString()).toBe(
    first + '\n' + second.slice(0, 5000) + 'x' + second.slice(5000)
  )
  view.dispose()
})

it('counts tabs and wide characters across long row slices in both directions', () => {
  const first = 'a'.repeat(3999) + '界\t' + 'a'.repeat(1000)
  const second = 'b'.repeat(3999) + '😀\t' + 'c'.repeat(2000)
  const { model, view } = create(first + '\n' + second, { wraps: false, tabSize: 4 })
  model.select(singleSelection(first.length))
  expect(moveByRows(view, 1, false)).toEqual([5004])
  expect(mainRange(model.selection).head).toBe(first.length + 1 + 5002)
  moveByRows(view, -1, false)
  expect(mainRange(model.selection).head).toBe(first.length)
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
    [...view.canvas.querySelectorAll<HTMLElement>('.pegea-box')]
      .filter(box => box.style.getPropertyValue('--pegea-paint').includes(color))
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
  expect(rowTokens(view.rows.all[0]!)).toContainEqual(['type', '12 '])

  const labels = new LabelSet()
  labels.setLabels([0, 9], [{ text: 'ab' }, { text: 'n: ' }])
  view.showLabels(labels)
  model.edit({ changes: [{ from: 0, to: 0, insert: model.text.create('\n') }] })
  view.flush()
  expect(rows()).toEqual(['', '{ "key": 12 }'])
  expect(boxes('test')).toEqual([[4, 5]])
  const labelled = [...view.content.querySelectorAll<HTMLElement>('[data-label]')]
  expect(labelled.map(({ dataset, textContent }) => [dataset.label, textContent])).toEqual([
    ['ab', '{ '],
    ['n: ', '12 ']
  ])
  view.dispose()
})

it('draws marks again after they changed, in every editor', () => {
  const { model, view } = create('one two')
  const other = new EditorView(document.body, new EditorModel(model.document))
  const marks = new MarkSet()
  const style = markValue(defineMark({ paint: defineColor('error'), place: 'text' }), 0)
  const count = ({ canvas }: EditorView) =>
    [...canvas.querySelectorAll<HTMLElement>('.pegea-box')].filter(box =>
      box.style.getPropertyValue('--pegea-paint').includes('error')
    ).length
  const hide = view.showMarks(marks)
  other.showMarks(marks)
  view.flush()
  other.flush()
  marks.set([0], [3], [style])
  view.flush()
  other.flush()
  expect([count(view), count(other)]).toEqual([1, 1])
  hide()
  marks.set([0, 4], [3, 7], [style, style])
  view.flush()
  other.flush()
  expect([count(view), count(other)]).toEqual([0, 2])
  view.dispose()
  other.dispose()
  expect(marks.listeners).toHaveLength(0)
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
  expect(view.canvas.querySelectorAll('.pegea-outline')).toHaveLength(1)
  view.dispose()
})

it('shows white space, and the guide of the block around the caret', () => {
  const { model, view } = create('{\n  "a": {\n    "b": 1,\n    "c": 2\n  }\n}', {
    whitespace: true
  })
  model.select(singleSelection(20))
  view.flush()
  const boxes = [...view.dom.querySelectorAll<HTMLElement>('.pegea-box')]
  expect(boxes.some(box => box.textContent === '····')).toBe(true)
  const active = boxes.find(box => box.style.cssText.includes('guide-active'))!
  expect(active.style.top).toBe('40px')
  expect(active.style.height).toBe('40px')
  expect(active.style.left).toBe('16px')
})

it.each([true, false])('reads far brackets bit by bit, with colors: %s', async bracketColors => {
  // Equal texts share what is known about them, so each case has its own.
  const row = `  "x": { "y": ${bracketColors} },\n`
  const { model, view } = create(`{\n${row.repeat(200_000)}  "z": 1\n}`, { bracketColors })
  const sticky = new StickyLines(view)
  const shows = (part: string) =>
    [...view.dom.querySelectorAll<HTMLElement>('.pegea-box')].some(box =>
      box.style.cssText.includes(part)
    )
  view.focus()
  model.select(singleSelection(model.text.length - 2))
  view.reveal()
  view.flush()
  // Asking for no more than what is known already shows that nothing went through the whole text.
  expect(model.text.readBrackets(0)).toBe(false)
  expect(shows('guide-active')).toBe(false)
  await vi.waitFor(() => {
    view.flush()
    expect(shows('guide-active')).toBe(true)
  })
  expect(model.text.readBrackets(0)).toBe(true)
  sticky.dispose()
  view.dispose()
})

it('is as high as its text without a gutter', () => {
  const { model, view } = create('a\nb', { gutter: false, mostRows: 3 })
  expect(view.dom.style.height).toBe('40px')
  expect(view.gutterWidth).toBeLessThan(10)
  model.edit({ changes: [{ from: 0, to: 0, insert: model.text.create('\n\n\n') }] })
  view.flush()
  expect(view.dom.style.height).toBe('60px')
})

it('only creates the blocks near the screen', () => {
  const { view, model } = createEditor('x\n'.repeat(2000))
  let rendered = 0
  const blocks = view.addBlocks(
    Array.from({ length: 1000 }, (_, index) => ({
      line: index * 2,
      isAbove: true,
      height: 30,
      render: () => {
        rendered++
        const element = document.createElement('p')
        element.textContent = `Block ${index}`
        return element
      }
    }))
  )
  view.flush()
  const shown = () => [...view.blockLayer.children].map(block => block.textContent)
  expect(shown().length).toBeLessThan(16)
  expect(shown()[0]).toBe('Block 0')
  const { height } = view.layout
  expect(height).toBe(2001 * 20 + 1000 * 30)
  view.scrollToLine(1000)
  view.flush()
  expect(shown()).toContain('Block 500')
  expect(shown()).not.toContain('Block 0')
  expect(rendered).toBeLessThan(30)

  // Blocks move with their lines, and hide with them.
  model.edit({ changes: [{ from: 0, to: 0, insert: model.text.create('new\n') }] })
  expect(blocks[500]!.line).toBe(1001)
  view.fold(1000, 5)
  view.flush()
  expect(shown()).not.toContain('Block 500')
  view.removeBlocks(blocks)
  view.unfoldAll()
  view.flush()
  expect(shown()).toEqual([])
  expect(view.layout.height).toBe(2002 * 20)
})

it('numbers the lines that come back after an undo', () => {
  const { model, view } = create('a\nb\nc')
  const numbers = () => lineNumbers(view)
  for (let round = 0; round < 3; round++) {
    model.edit({ changes: [{ from: 1, to: 3, insert: model.text.create('') }] })
    view.flush()
    expect(numbers()).toEqual(['1', '2'])
    model.undo()
    view.flush()
    expect(numbers()).toEqual(['1', '2', '3'])
  }
  view.dispose()
})

it('takes line numbers along while it scrolls', () => {
  const { view } = create(Array.from({ length: 500 }, () => 'a').join('\n'))
  const texts = () =>
    view.canvas.querySelectorAll('.pegea-line-numbers > :not(.pegea-line-number-active)')
  const checkAll = () => {
    const shown = view.rows.all.map(row => String(row.line + 1))
    expect(lineNumbers(view)).toEqual(shown)
  }
  const scrollTo = (line: number) => {
    view.scrollToLine(line)
    view.flush()
    checkAll()
  }
  scrollTo(100)
  scrollTo(103)
  scrollTo(98)
  view.fold(99, 7)
  view.flush()
  checkAll()
  scrollTo(120)
  scrollTo(97)
  view.setOptions({ lineNumbers: false })
  view.setOptions({ lineNumbers: true })
  scrollTo(400)
  view.model.select(singleSelection(view.model.text.lineStart(401)))
  view.flush()
  expect(texts()).toHaveLength(1)
  // Numbers behind a block whose height is not that of whole rows are a text of their own.
  const render = () => document.createElement('div')
  const blocks = view.addBlocks([
    { line: 402, isAbove: true, height: 2 * view.lineHeight, render },
    { line: 405, isAbove: true, height: 25, render }
  ])
  view.flush()
  expect([...texts()].map(({ textContent }) => textContent!.includes('403\n'))).toContain(true)
  expect(texts()).toHaveLength(2)
  checkAll()
  view.removeBlocks(blocks)
  view.flush()
  expect(texts()).toHaveLength(1)
  checkAll()
  view.dispose()
})

it('is as wide as the longest line again after that became shorter', () => {
  const { view, model } = create(`{\n${'x'.repeat(500)}\n${'y'.repeat(80)}\n}`)
  const canvas = view.content.parentElement!
  const width = () => parseInt(canvas.style.width)
  view.flush()
  const wide = width()
  const replace = (from: number, to: number, insert: string) => {
    model.edit({ changes: [{ from, to, insert: model.text.create(insert) }] })
    view.flush()
  }
  // The line moves along with those above it.
  replace(0, 1, '{\n\n')
  expect(width()).toBe(wide)
  view.dom.scrollLeft = 3000
  view.dom.dispatchEvent(new Event('scroll'))
  replace(3, 503, Array(10).fill('x'.repeat(50)).join('\n'))
  const narrow = width()
  expect(narrow).toBeLessThan(wide / 3)
  expect(view.scrollLeft).toBe(Math.max(0, narrow - view.dom.clientWidth))
  expect(view.dom.scrollLeft).toBe(view.scrollLeft)
  view.dispose()
})

it('only scrolls sideways when the longest line does not fit', () => {
  const size = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1000)
  const overflow = (columns: number, left?: number) => {
    const { view } = create('x'.repeat(columns))
    if (left !== undefined) view.scrollToLine(0, 0, left)
    view.flush()
    const { canvas, charWidth, gutterWidth } = view
    const room = Math.floor((view.width - gutterWidth - 2) / charWidth)
    const extra = () => Math.max(0, (parseInt(canvas.style.width) || 0) - view.width)
    const before = extra()
    size.mockReturnValue(800)
    view.measure()
    view.flush()
    const after = extra()
    size.mockReturnValue(1000)
    view.dispose()
    return { room, before, after, charWidth }
  }
  const { room, charWidth } = overflow(1)
  expect(overflow(room).before).toBe(0)
  // The line, the caret behind it and four columns, but not more.
  expect(overflow(room + 1).before).toBeGreaterThan(0)
  expect(overflow(room + 1).before).toBeLessThanOrEqual(5 * charWidth + 2)
  // Opening a tab at its old place does not remember how wide the window was.
  expect(overflow(40, 0)).toMatchObject({ before: 0, after: 0 })
  size.mockRestore()
})

it('does not resize the canvas with every key at the end of the longest line', () => {
  const { view, model } = create('x'.repeat(300))
  const width = () => parseInt(view.canvas.style.width)
  const type = () => {
    model.edit({ changes: [{ from: 300, to: 300, insert: model.text.create('y') }] })
    view.flush()
    return width()
  }
  view.focus()
  view.flush()
  const exact = width()
  const typing = type()
  expect(typing).toBeGreaterThan(exact)
  expect([type(), type()]).toEqual([typing, typing])
  // The next frame that is not about an edit makes it exact again.
  view.requestRender()
  view.flush()
  expect(width()).toBe(exact + 3 * view.charWidth)
  view.dispose()
})

it('makes no more room for a line with tabs than it takes up', () => {
  const widthOf = (text: string) => {
    const { view } = create(text)
    view.flush()
    const width = view.content.parentElement!.style.width
    view.dispose()
    return width
  }
  const line = '"event": "minecraft:remove_raid_trigger",'.repeat(2)
  expect(widthOf(`\t\t\t${line}`)).toBe(widthOf(' '.repeat(12) + line))
})

const rowOf = (view: EditorView, line: number) =>
  view.domNode(view.model.text.lineStart(line))?.parentElement?.closest('.pegea-row')?.textContent

it('adds rows in batches while it scrolls, and always has those on the screen', () => {
  const { view } = create(Array.from({ length: 2000 }, (_, line) => `line ${line}`).join('\n'))
  let scrolls = 0
  let offset = 0
  view.onRendered(() => (offset = view.scrollTop))
  const observer = new MutationObserver(() => {})
  observer.observe(view.content, { childList: true, subtree: true, attributes: true })
  let changes = 0
  for (const step of [20, 20, 7, 45, -20, -20, -90, 20, 300, -300, 1500, 20, -1500, 20]) {
    for (let index = 0; index < 20; index++) {
      view.dom.scrollTop = Math.max(0, view.dom.scrollTop + step)
      view.dom.dispatchEvent(new Event('scroll'))
      scrolls++
      if (observer.takeRecords().length) changes++
      expect(offset).toBe(view.dom.scrollTop)
      const first = Math.floor(view.scrollTop / 20)
      const last = Math.ceil((view.scrollTop + view.dom.clientHeight) / 20) - 1
      expect(rowOf(view, first)).toBe(`line ${first}`)
      expect(rowOf(view, last)).toBe(`line ${last}`)
    }
  }
  expect(changes).toBeLessThan(scrolls / 2)
  view.dispose()
})

it('keeps the lines on the screen when others change above and below them', () => {
  const { view, model } = create(
    Array.from({ length: 200 }, (_, line) => `line ${line}`).join('\n')
  )
  view.dom.scrollTop = 1000
  view.dom.dispatchEvent(new Event('scroll'))
  view.flush()
  expect(rowOf(view, 50)).toBe('line 50')
  const added = (line: number, insert: string) => {
    const at = model.text.lineStart(line)
    return { from: at, to: at, insert: model.text.create(insert) }
  }
  const start = model.text.lineStart(20)
  const removed = { from: start, to: model.text.lineStart(21), insert: model.text.create('') }
  model.edit({ changes: [added(10, 'a\nb\nc\n'), removed, added(150, 'd\ne\nf\ng\n')] })
  view.flush()
  expect(view.scrollTop).toBe(1040)
  expect(rowOf(view, 52)).toBe('line 50')
  view.dispose()
})

it('reports explicit fold operations without announcing restoration or typing', () => {
  const onFold = vi.fn()
  const { view, model } = create('{\n  1\n}', { onFold })
  view.fold(0, 1)
  expect(onFold).not.toHaveBeenCalled()
  view.toggleFold(0)
  view.toggleFold(0)
  expect(onFold.mock.calls).toEqual([
    [0, false],
    [0, true]
  ])
  model.edit({ changes: [{ from: 0, to: 0, insert: model.text.create(' ') }] })
  expect(onFold).toHaveBeenCalledTimes(2)
  view.dispose()
})

it('only reports that everything is folded if something changed', () => {
  const onFold = vi.fn()
  const { view } = create('{\n  1\n}', { onFold })
  view.unfoldAll()
  expect(onFold).not.toHaveBeenCalled()
  view.foldAll()
  view.foldAll()
  view.unfoldAll()
  view.unfoldAll()
  expect(onFold.mock.calls).toEqual([
    [-1, true],
    [-1, false]
  ])
  view.dispose()
})

it('inserts one indented line per distinct caret line in one undo step', () => {
  const { view, model } = create('{\n  a\n}', { indentUnit: '  ' })
  const selection = {
    ranges: [
      { anchor: 0, head: 0 },
      { anchor: 1, head: 1 },
      { anchor: 4, head: 5 }
    ],
    main: 1
  }
  model.select(selection)
  runCommand(view, editorCommands.insertLineBelow)
  expect(model.text.toString()).toBe('{\n  \n  a\n  \n}')
  expect(model.selection.ranges.map(r => r.head)).toEqual([4, 11])
  model.undo()
  expect(model.selection).toEqual(selection)
  runCommand(view, editorCommands.insertLineAbove)
  expect(model.text.toString()).toBe('\n{\n  \n  a\n}')
  view.setOptions({ readOnly: true })
  expect(runCommand(view, editorCommands.insertLineAbove)).toBe(false)
  view.dispose()
})

it('keeps the last line reachable above a keyboard and clicks below it at EOF', () => {
  const { view, model } = create('line\n'.repeat(100) + 'end', { scrollBeyondLastLine: true })
  view.scrollToLine(100)
  view.flush()
  expect(view.scrollPosition).toEqual({ line: 100, offset: 0 })
  expect(view.positionAt(30, 80)).toBe(model.text.length)
  stubPage(390, 100)
  view.measure()
  view.flush()
  expect(view.scrollPosition.line).toBe(100)
  stubPage()
  view.dispose()
})

it('uses the same capped tab indentation for placement, clicks and vertical motion', () => {
  stubPage(140)
  const { view, model } = create('\t\t' + 'a'.repeat(90), {
    wraps: true,
    tabSize: 4,
    gutter: false
  })
  const row = view.rows.all[1]!
  const indent = Math.floor(view.wrapColumns / 3)
  expect(row.firstColumn).toBe(indent)
  const box = view.boxOf(row.from)!
  expect(view.positionAt(box.left, box.top + 2)).toBe(row.from)
  model.select(singleSelection(row.from + 2))
  moveByRows(view, 1, false)
  expect(mainRange(model.selection).head).toBe(view.rows.all[2]!.from + 2)
  view.dispose()
  stubPage()
})

it('keeps long wrapped lines indexed without splitting surrogate pairs', () => {
  const { view } = create('  ' + '😀'.repeat(10000), { wraps: true })
  for (const row of view.rows.all) {
    expect(row.text).toMatch(/^ *😀*$/u)
    expect(view.segmentOf(0, row.from)).toBe(row.segment)
    if (row.segment) expect(row.firstColumn).toBe(2)
  }
  view.dispose()
})

it('plans only the rows on the screen after a long wrapped line is split', () => {
  const { model, view } = create('word '.repeat(200_000), { wraps: true })
  const middle = model.text.length >> 1
  model.select(singleSelection(middle))
  view.reveal()
  view.flush()
  const placed = vi.spyOn(view, 'segmentStart')
  for (let count = 0; count < 3; count++) {
    placed.mockClear()
    insertNewline(model, view.indentation)
    view.reveal()
    view.flush()
    expect(placed.mock.calls.length).toBeLessThan(1000)
  }
  view.dispose()
})

it('includes whole surrogate pairs where a horizontal window clips a long line', () => {
  const source = ('a' + '😀'.repeat(2048)).repeat(3)
  const { view } = create(source)
  for (const x of [0, 1500, 3000]) {
    view.scrollToLine(0, 0, x * view.charWidth)
    view.flush()
    const content = view.rows.all[0]!.text
    expect(content).not.toMatch(/^[\udc00-\udfff]|[\ud800-\udbff]$/)
  }
  view.dispose()
})

it('detaches an extension once on removal, document switch or disposal', () => {
  const { view } = create('one')
  const cleanup = vi.fn()
  const install = vi.fn(() => cleanup)
  const stop = view.use(install)
  stop()
  stop()
  expect(cleanup).toHaveBeenCalledTimes(1)
  view.use(install)
  const next = modelOf('two')
  view.open(next)
  expect(cleanup).toHaveBeenCalledTimes(2)
  view.use(install)
  view.dispose()
  view.dispose()
  expect(cleanup).toHaveBeenCalledTimes(3)
  expect(() => view.use(install)).toThrow(/disposed/)
  next.dispose()
})

it('uses word parts in both directions and extends a rectangle by keyboard', () => {
  const { model, view } = create('myHTTPServer_2\n12345678901234')
  for (const head of [2, 6, 12, 13, 14]) {
    runCommand(view, editorCommands.wordPartRight)
    expect(mainRange(model.selection).head).toBe(head)
  }
  runCommand(view, editorCommands.selectPartLeft)
  expect(mainRange(model.selection)).toEqual({ anchor: 14, head: 13 })
  runCommand(view, editorCommands.deletePartLeft)
  expect(model.text.toString().startsWith('myHTTPServer_\n')).toBe(true)
  model.undo()
  model.select(singleSelection(2))
  runCommand(view, editorCommands.boxDown)
  runCommand(view, editorCommands.boxRight)
  expect(model.selection.ranges).toEqual([
    { anchor: 2, head: 3 },
    { anchor: 17, head: 18 }
  ])
  view.dispose()
})
it('stops at a nearby word part without reading the whole identifier', () => {
  const { model, view } = create('  oneTwo' + 'a'.repeat(100000) + 'End !')
  const read = vi.spyOn(model.text, 'slice')
  runCommand(view, editorCommands.wordPartRight)
  expect(mainRange(model.selection).head).toBe(5)
  model.select(singleSelection(model.text.length - 2))
  runCommand(view, editorCommands.wordPartLeft)
  expect(mainRange(model.selection).head).toBe(model.text.length - 5)
  expect(read.mock.calls.length).toBeLessThan(20)
  read.mockRestore()
  view.dispose()
  model.dispose()
})
it('sorts a selected block, changes case and joins as document edits', () => {
  const { model, view } = create('z\na\nout')
  model.select(singleSelection(0, 4))
  runCommand(view, editorCommands.sortLines)
  expect(model.text.toString()).toBe('a\nz\nout')
  model.select(singleSelection(0, 1))
  runCommand(view, editorCommands.uppercase)
  model.select(singleSelection(0))
  runCommand(view, editorCommands.joinLines)
  expect(model.text.toString()).toBe('A z\nout')
  model.undo()
  expect(model.text.toString()).toBe('A\nz\nout')
  view.dispose()
})

it('names the textbox for the current document and options', () => {
  const { view } = create('first', { label: 'Script' })
  view.setOptions({ label: 'Source' })
  expect(view.textbox.getAttribute('aria-label')).toBe('Source')
  view.open(modelOf('second'), {})
  expect(view.textbox.getAttribute('aria-label')).toBe('Code editor')
  view.dispose()
})

it('extends a rectangle beyond the rendered prefix across tabs and surrogate pairs', () => {
  const first = 'a'.repeat(3999) + '界\txy'
  const second = 'b'.repeat(3999) + '😀\txy'
  const { model, view } = create(first + '\nshort\n' + second, { wraps: false, tabSize: 4 })
  model.select(singleSelection(first.length - 2))
  runCommand(view, editorCommands.boxDown)
  runCommand(view, editorCommands.boxDown)
  runCommand(view, editorCommands.boxRight)
  const end = model.text.length
  expect(model.selection.ranges).toEqual([
    { anchor: first.length - 2, head: first.length - 1 },
    { anchor: end - 2, head: end - 1 }
  ])
  view.dispose()
})
