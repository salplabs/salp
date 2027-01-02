// @vitest-environment jsdom
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi
} from 'vite-plus/test'
import { mainRange, singleSelection, type Selection } from '../model/selection'
import { createEditor, lineNumbers, stubPage } from '../testPage'
import { EditorDocument } from '../model/document'
import { EditorModel } from '../model/editorModel'
import { json } from '../language/json'
import { EditorView } from './editorView'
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
    createPainter: dom => new SurfacePainter(dom),
    createBoxes: () => new BoxList(),
    configure: vi.fn(),
    resize: vi.fn(),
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

it('takes over from the DOM and gives back, without losing the place', () => {
  const { view, model, rows } = createEditor(TEXT)
  model.select(singleSelection(3))
  view.focus()
  view.flush()
  const { surface, drawn } = createSurface()
  view.setSurface(surface)
  expect(drawn).toEqual(['{', '  "a": 1', '}'])
  // Only the field with the keyboard is in the DOM.
  expect(view.content.children).toHaveLength(1)
  expect(document.activeElement).toBe(view.textbox)
  expect(view.content.isContentEditable).toBeFalsy()
  expect(view.dom.querySelector('.pegea-line-numbers > *')).toBeNull()

  view.setSurface()
  expect(document.activeElement).toBe(view.textbox)
  expect(surface.dispose).toHaveBeenCalledOnce()
  expect(rows()).toEqual(['{', '  "a": 1', '}'])
  expect(lineNumbers(view)).toEqual(['1', '2', '3'])
  model.edit({ changes: [{ from: 0, to: 1, insert: model.text.create('[') }] })
  view.flush()
  expect(rows()[0]).toBe('[')
  view.dispose()
})

it('sets a surface up once the view is on the page, where it has a font', () => {
  const parent = document.createElement('div')
  const view = new EditorView(parent, new EditorModel(new EditorDocument(TEXT, json)))
  const { surface } = createSurface()
  view.setSurface(surface)
  expect(surface.configure).not.toHaveBeenCalled()
  document.body.append(parent)
  view.measure()
  expect(surface.configure).toHaveBeenCalledOnce()
  view.dispose()
})

it('leaves lines with joined letters to the DOM', () => {
  const { view, model, rows } = createEditor('{\n  "a": "مرحبا"\n}')
  const { surface, drawn } = createSurface()
  view.setSurface(surface)
  expect(drawn).toEqual(['{', '}'])
  const shown = () => view.dom.querySelector('.pegea-row')?.textContent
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

it('edits the rows of touch devices, where WebKit may drop the one that an IME writes to', () => {
  stubPage(400, 200, true)
  onTestFinished(() => stubPage())
  const { view, model } = createEditor('abc')
  view.focus()
  model.select(singleSelection(0, 3))
  view.flush()
  const send = (type: string, data = '') =>
    view.content.dispatchEvent(new CompositionEvent(type, { data, bubbles: true }))
  send('compositionstart')
  view.content.textContent = '日本'
  getSelection()!.setPosition(view.content.firstChild, 2)
  view.content.dispatchEvent(new InputEvent('input', { bubbles: true }))
  send('compositionend', '日本')
  expect(model.text.toString()).toBe('日本')
  expect(mainRange(model.selection).head).toBe(2)
  expect([...view.content.children].map(row => row.textContent)).toEqual(['日本'])
  view.dispose()
})

it('ends composition in a row when another editor replaces its text', () => {
  stubPage(400, 200, true)
  onTestFinished(() => stubPage())
  const { view, model } = createEditor('{"a":""}')
  view.focus()
  model.select(singleSelection(6))
  view.flush()
  const compose = (type: string, data = '') =>
    view.content.dispatchEvent(new CompositionEvent(type, { data, bubbles: true }))
  const write = (data: string) => {
    compose('compositionupdate', data)
    const row = view.content.firstElementChild!
    row.textContent = `{"a":"${data}"}`
    getSelection()!.setPosition(row.firstChild, 6 + data.length)
    view.content.dispatchEvent(new InputEvent('input', { isComposing: true, bubbles: true }))
  }
  compose('compositionstart')
  write('k')
  expect(model.text.toString()).toBe('{"a":"k"}')
  model.document.edit({ changes: [{ from: 6, to: 7, insert: model.text.create('b') }] })
  expect(view.input.composed).toBeUndefined()
  write('か')
  compose('compositionend', 'か')
  expect(model.text.toString()).toBe('{"a":"b"}')
  expect(view.content.firstElementChild!.textContent).toBe('{"a":"b"}')
  compose('compositionstart')
  write('い')
  model.document.edit({ changes: [{ from: 0, to: 0, insert: model.text.create('\n ') }] })
  expect(view.input.composed).toEqual({ from: 8, to: 9 })
  write('う')
  compose('compositionend', 'う')
  expect(model.text.toString()).toBe('\n {"a":"う"}')
  expect(mainRange(model.selection).head).toBe(9)
  view.dispose()
})

it.each([
  ['behind several tokens', '{ "a": 1 }', '{ "a": 1 }مرحبا'],
  ['in an empty row', '', 'مرحبا'],
  ['while it gets shorter', '"مرحبا": 1', '"م": 1']
])('draws joined letters that an IME writes %s', (_, before, after) => {
  stubPage(400, 200, true)
  onTestFinished(() => stubPage())
  const { view, model } = createEditor(before)
  view.focus()
  model.select(singleSelection(before.length))
  view.flush()
  const row = view.content.querySelector('.pegea-row')!
  view.content.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
  // Like a browser, which only changes the text next to the caret.
  const texts = document.createTreeWalker(row, NodeFilter.SHOW_TEXT)
  let text = texts.nextNode()
  while (text && !text.nodeValue!.includes('مرحبا') && texts.nextNode()) text = texts.currentNode
  if (!before) row.replaceChildren((text = document.createTextNode(after)))
  else if (after.length > before.length) text!.nodeValue += after.slice(before.length)
  else text!.nodeValue = text!.nodeValue!.replace('مرحبا', 'م')
  expect(row.textContent).toBe(after)
  const last = document.createTreeWalker(row, NodeFilter.SHOW_TEXT)
  while (last.nextNode()) text = last.currentNode
  getSelection()!.setPosition(text, text!.nodeValue!.length)
  view.content.dispatchEvent(new InputEvent('input', { bubbles: true }))
  expect(() => view.flush()).not.toThrow()
  for (let at = 0; at <= after.length; at++) {
    const end = document.createRange()
    end.setStart(row, 0)
    end.setEnd(view.domNode(at)!, view.domOffset)
    expect(end.toString()).toBe(after.slice(0, at))
  }
  expect(model.text.toString()).toBe(after)
  view.dispose()
})

it('keeps the rows in order for screen readers', () => {
  const lines = Array.from({ length: 99 }, (_, line) => `line ${line}`)
  const { view } = createEditor(lines.join('\n'))
  for (const top of [300, 340, 900, 840, 0]) {
    view.dom.scrollTop = top
    view.dom.dispatchEvent(new Event('scroll'))
    view.flush()
    const rows = [...view.content.querySelectorAll('.pegea-row')]
    const shown = rows.map(row => row.textContent!)
    expect(shown).toEqual(lines.filter(line => shown.includes(line)))
    expect(shown).toContain(`line ${top / 20}`)
  }
  expect(view.content.closest('[aria-hidden]')).toBeNull()
  expect(view.content.querySelector('[aria-hidden]')).toBeNull()
  view.dispose()
})

describe.each(['WebGPU', 'DOM'])('the field that has the keyboard with %s', renderer => {
  const PAUSE = 60
  beforeEach(() => void vi.useFakeTimers())
  afterEach(() => void vi.useRealTimers())

  /** An editor whose field has what is around the selection. */
  function open(text: string, selection: Selection = singleSelection(0), options = {}) {
    const editor = createEditor(text, options)
    if (renderer === 'WebGPU') editor.view.setSurface(createSurface().surface)
    editor.model.select(selection)
    editor.view.focus()
    editor.view.flush()
    vi.advanceTimersByTime(PAUSE)
    const field = editor.view.textbox as HTMLTextAreaElement
    const send = (event: Event) => void field.dispatchEvent(event)
    const type = (data: string, inputType = 'insertText') =>
      send(new InputEvent('beforeinput', { data, inputType, bubbles: true, cancelable: true }))
    /** Does what a browser does for an IME or an accent. */
    const change = (from: number, to: number, data: string, inputType = 'insertText') => {
      field.setRangeText(data, from, to, 'end')
      send(new InputEvent('input', { data, inputType, bubbles: true }))
    }
    const compose = (type: string, data = '') =>
      send(new CompositionEvent(type, { data, bubbles: true }))
    return { ...editor, field, type, change, compose, text: () => editor.model.text.toString() }
  }
  const selected = ({ value, selectionStart, selectionEnd }: HTMLTextAreaElement) =>
    value.slice(selectionStart, selectionEnd)

  it('replaces all of a selection that is larger than the field', () => {
    const large = `${'line of text\n'.repeat(1000)}end`
    const all = singleSelection(0, large.length)
    const typed = open(large, all)
    expect(typed.field.value.length).toBeLessThan(2000)
    expect(selected(typed.field)).toBe(typed.field.value)
    typed.type('x')
    expect(typed.text()).toBe('x')
    typed.model.undo()
    expect(typed.text()).toBe(large)
    typed.view.dispose()

    // An IME does the same without asking.
    for (const data of ['か', 'l', 'd']) {
      const composed = open(large, singleSelection(large.length, 0))
      composed.compose('compositionstart')
      composed.compose('compositionupdate', data)
      composed.change(0, composed.field.value.length, data, 'insertCompositionText')
      composed.compose('compositionend', data)
      expect(composed.text()).toBe(data)
      composed.model.undo()
      expect(composed.text()).toBe(large)
      composed.view.dispose()
    }
  })

  it('types at all carets, and follows a single key at once and a burst after it', () => {
    const { view, model, field, type, text } = open('ab\nab', {
      ranges: [
        { anchor: 1, head: 1 },
        { anchor: 4, head: 4 }
      ],
      main: 1
    })
    expect([field.value, field.selectionStart]).toEqual(['ab', 1])
    vi.advanceTimersByTime(PAUSE)
    type('x')
    view.flush()
    expect([field.value, field.selectionStart]).toEqual(['axb', 2])
    vi.advanceTimersByTime(20)
    type('y')
    view.flush()
    expect(text()).toBe('axyb\naxyb')
    vi.advanceTimersByTime(40)
    expect(field.value).toBe('axb')
    vi.advanceTimersByTime(40)
    expect([field.value, field.selectionStart]).toEqual(['axyb', 3])
    model.select(singleSelection(6, 0))
    view.flush()
    vi.advanceTimersByTime(PAUSE)
    expect([selected(field), field.selectionDirection]).toEqual(['axyb\na', 'backward'])
    view.dispose()
  })

  it('lets an IME change its text until it is done', () => {
    const { view, field, change, compose, model, text } = open('"": 1', singleSelection(1))
    let shown = { from: 0, to: 0 }
    view.onRendered(() => (shown = { ...view.input.composed! }))
    compose('compositionstart')
    let length = 0
    for (const data of ['k', 'か', 'かn', 'かん', '漢']) {
      compose('compositionupdate', data)
      change(1, 1 + length, data, 'insertCompositionText')
      length = data.length
      view.flush()
      vi.advanceTimersByTime(PAUSE)
      expect(text()).toBe(`"${data}": 1`)
      expect(field.value).toBe(`"${data}": 1`)
      expect(shown).toEqual({ from: 1, to: 1 + length })
    }
    compose('compositionend', '漢')
    expect(view.input.composed).toBeUndefined()
    expect(mainRange(model.selection).head).toBe(2)
    model.undo()
    expect(text()).toBe('"": 1')
    view.dispose()
  })

  it('composes between mixed runs next to an emoji', () => {
    const { view, change, compose, model, text } = open('aאב😀z', singleSelection(3))
    compose('compositionstart')
    compose('compositionupdate', 'か')
    change(3, 3, 'か', 'insertCompositionText')
    compose('compositionend', 'か')
    expect(text()).toBe('aאבか😀z')
    expect(mainRange(model.selection).head).toBe(4)
    view.dispose()
  })

  it('ends composition when another editor replaces its text', () => {
    const { view, field, model, change, compose, text } = open('{"a":""}', singleSelection(6))
    compose('compositionstart')
    compose('compositionupdate', 'k')
    change(6, 6, 'k', 'insertCompositionText')
    model.document.edit({ changes: [{ from: 6, to: 7, insert: model.text.create('b') }] })
    expect.soft(view.input.composed).toBeUndefined()
    expect.soft(field.value).toBe('{"a":"b"}')
    compose('compositionupdate', 'か')
    change(6, 7, 'か', 'insertCompositionText')
    compose('compositionend', 'か')
    expect(text()).toBe('{"a":"b"}')
    expect(field.value).toBe(text())
    compose('compositionstart')
    compose('compositionupdate', 'い')
    change(7, 7, 'い', 'insertCompositionText')
    compose('compositionend', 'い')
    expect(text()).toBe('{"a":"bい"}')
    view.dispose()
  })

  it.each(['separate', 'batched'])('tracks composition across %s edits around it', mode => {
    const { view, change, compose, model, text } = open('"": 1', singleSelection(1))
    compose('compositionstart')
    compose('compositionupdate', 'k')
    change(1, 1, 'k', 'insertCompositionText')
    const end = text().length
    const changes = [
      { from: 0, to: 0, insert: model.text.create('xyz') },
      { from: end, to: end, insert: model.text.create('2') }
    ]
    if (mode === 'batched') model.document.edit({ changes })
    else for (const change of changes.reverse()) model.document.edit({ changes: [change] })
    compose('compositionupdate', 'か')
    change(1, 2, 'か', 'insertCompositionText')
    expect(view.input.composed).toEqual({ from: 4, to: 5 })
    compose('compositionend', 'か')
    expect(text()).toBe('xyz"か": 12')
    expect(mainRange(model.selection).head).toBe(5)
    view.dispose()
  })

  it('takes over what else the browser changes or selects', () => {
    const { view, model, field, type, change, text } = open('one cafe two', singleSelection(8))
    // Holding a key down selects its letter before the accent replaces it.
    field.setSelectionRange(7, 8)
    type('é')
    document.dispatchEvent(new Event('selectionchange'))
    expect(text()).toBe('one café two')
    expect(mainRange(model.selection)).toEqual({ anchor: 8, head: 8 })
    view.flush()
    vi.advanceTimersByTime(PAUSE)
    // Dictation and corrections do not ask first.
    change(4, 8, 'tea')
    expect(text()).toBe('one tea two')
    expect(mainRange(model.selection).head).toBe(7)
    view.flush()
    vi.advanceTimersByTime(PAUSE)
    // Deleting a word is up to the browser, which sees it in the field.
    type('', 'deleteWordBackward')
    expect(text()).toBe('one tea two')
    change(4, 7, '', 'deleteWordBackward')
    expect(text()).toBe('one  two')
    view.flush()
    vi.advanceTimersByTime(PAUSE)
    field.setSelectionRange(0, 3)
    document.dispatchEvent(new Event('selectionchange'))
    expect(mainRange(model.selection)).toEqual({ anchor: 0, head: 3 })
    field.select()
    document.dispatchEvent(new Event('selectionchange'))
    expect(mainRange(model.selection)).toEqual({ anchor: 0, head: 8 })
    view.dispose()
  })

  it('tells what it is, and cannot be changed in a read-only editor', () => {
    const { view, field } = open('a', singleSelection(0), { label: 'Script', readOnly: true })
    expect(field.readOnly).toBe(true)
    expect(field.getAttribute('aria-label')).toBe('Script')
    expect(view.content.getAttribute('role')).toBeNull()
    view.setOptions({ readOnly: false })
    expect(field.readOnly).toBe(false)
    // What gives the focus to the text means the field.
    field.blur()
    expect(view.hasFocus).toBe(false)
    view.content.focus()
    expect(document.activeElement).toBe(field)
    expect(view.hasFocus).toBe(true)
    view.dispose()
  })
})

it('does not keep a surface that comes too late', () => {
  const { view } = createEditor(TEXT)
  const { surface } = createSurface()
  view.dispose()
  view.setSurface(surface)
  expect(surface.dispose).toHaveBeenCalledOnce()
})

it('continues blinking when the renderer changes with the editor focused', () => {
  vi.useFakeTimers()
  const { view } = createEditor(TEXT)
  try {
    view.focus()
    view.model.select(singleSelection(1))
    view.flush()
    view.setSurface(createSurface().surface)
    expect(view.showsCaret).toBe(true)
    vi.advanceTimersByTime(600)
    expect(view.showsCaret).toBe(false)
  } finally {
    view.dispose()
    vi.useRealTimers()
  }
})

it('protects a multiline selection from touch input in a read-only editor', () => {
  stubPage(400, 200, true)
  onTestFinished(() => stubPage())
  const { view, model } = createEditor('abc\ndef', { readOnly: true })
  model.select(singleSelection(1, 5))
  view.focus()
  view.flush()
  view.content.dispatchEvent(new CompositionEvent('compositionstart'))
  expect(model.text.toString()).toBe('abc\ndef')
  expect(view.input.composed).toBeUndefined()
  const row = view.content.firstElementChild!
  row.textContent = 'aか'
  getSelection()!.setPosition(row.firstChild, 2)
  view.content.dispatchEvent(new InputEvent('input', { bubbles: true }))
  view.content.dispatchEvent(new CompositionEvent('compositionend', { data: 'か' }))
  expect(model.text.toString()).toBe('abc\ndef')
  expect(view.content.firstElementChild!.textContent).toBe('abc')
  view.setOptions({ readOnly: false })
  view.content.dispatchEvent(new CompositionEvent('compositionstart'))
  expect(view.input.composed).toBeDefined()
  view.dispose()
})
