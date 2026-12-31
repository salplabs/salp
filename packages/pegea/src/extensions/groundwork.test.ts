// @vitest-environment jsdom
import { it, expect, vi, beforeAll } from 'vite-plus/test'
import { createEditor, stubPage } from '../testPage'
import { insertText } from '../model/commands'
import { singleSelection } from '../model/selection'
import { suggestions } from './suggestions'
import { peek } from './peek'

beforeAll(() => stubPage())
it('keeps ghost lines out of the model, shortens locally and leaves Tab alone when blocked', async () => {
  vi.useFakeTimers()
  const { view, model } = createEditor('')
  const provide = vi.fn(async () => 'word two\nthree')
  let blocked = false
  const s = suggestions(view, provide, () => blocked)
  try {
    await vi.advanceTimersByTimeAsync(270)
    expect(model.text.length).toBe(0)
    expect(view.layout.blocks.length).toBe(1)
    insertText(model, 'w')
    expect(s.text).toBe('ord two\nthree')
    expect(s.accept(true)).toBe(true)
    expect(model.text.toString()).toBe('word')
    expect(provide).toHaveBeenCalledTimes(1)
    blocked = true
    expect(s.accept()).toBe(false)
    expect(view.keyHandlers.at(-1)!(new KeyboardEvent('keydown', { key: 'Escape' }))).toBe(false)
    blocked = false
    s.accept()
    expect(model.text.toString()).toBe('word two\nthree')
    expect(view.layout.blocks.length).toBe(0)
    expect(s.accept()).toBe(false)
  } finally {
    s.dispose()
    view.dispose()
    model.dispose()
    vi.useRealTimers()
  }
})
it('shares unsaved edits immediately and retains them before releasing the peek', async () => {
  const { view, model } = createEditor('start\nabc\nend')
  model.select(singleSelection(1))
  const events: string[] = []
  const lease = {
    document: model.document,
    release: () => events.push('release'),
    retainUnsaved: () => events.push('keep')
  }
  const p = peek(view, model.text, model.language, 0, 'start\n'.length, 3, async () => lease)
  document.body.append(p.element)
  expect(p.view).toBeUndefined()
  await p.edit()
  insertText(p.view!.model, 'xyz')
  expect(model.text.toString()).toBe('start\nxyzabc\nend')
  expect(model.selection).toEqual(singleSelection(1))
  p.close()
  expect(events).toEqual(['keep', 'release'])
  expect(model.undo()).toBe(true)
  expect(model.text.toString()).toBe('start\nabc\nend')
  const cancelled = peek(view, model.text, model.language, 0, 1, 3, async () => lease)
  const opening = cancelled.edit()
  cancelled.close()
  await opening
  expect(cancelled.view).toBeUndefined()
  expect(events).toEqual(['keep', 'release', 'release'])
  const last = peek(view, model.text, model.language, -1, 20, 20, async () => lease)
  // Its height does not depend on the text, so that another text can take its place.
  expect(last.element.style.height).toBe('12lh')
  document.body.append(last.element)
  await last.edit()
  view.dispose()
  expect(last.view).toBeUndefined()
  expect(last.element.isConnected).toBe(false)
  expect(events).toEqual(['keep', 'release', 'release', 'release'])
  model.dispose()
})

it('edits a document that is shorter than what the preview showed', async () => {
  const { view } = createEditor('outer')
  const { model } = createEditor('ab')
  const lease = { document: model.document, release: vi.fn(), retainUnsaved: vi.fn() }
  const old = model.text.create('one\ntwo\nthree\nfour')
  const preview = peek(view, old, model.language, 1, 3, 3, async () => lease)
  document.body.append(preview.element)
  await preview.edit()
  insertText(preview.view!.model, 'c')
  expect(model.text.toString()).toBe('abc')
  preview.close()
  view.dispose()
})

it('starts at its target, and scrolls to the side only for one that is far to the right', async () => {
  const { view, model } = createEditor(`start\n${'x'.repeat(200)}`)
  const lease = { document: model.document, release: vi.fn(), retainUnsaved: vi.fn() }
  const line = model.text.lineStart(1)
  for (const [column, scrolled] of [
    [20, 0],
    [150, 150 * view.charWidth - view.width / 3]
  ] as const) {
    const preview = peek(view, model.text, model.language, 0, line + column, 2, async () => lease)
    document.body.append(preview.element)
    await preview.edit()
    expect(preview.view!.model.selection).toEqual(singleSelection(line + column))
    expect(preview.view!.scrollLeft).toBeCloseTo(scrolled)
    preview.close()
  }
  view.dispose()
  model.dispose()
})

it('keeps the most recently requested preview when document loads finish out of order', async () => {
  const { view, model } = createEditor('shared')
  const lease = { document: model.document, release: vi.fn(), retainUnsaved: vi.fn() }
  let finish!: (value: typeof lease) => void
  const slow = new Promise<typeof lease>(resolve => {
    finish = resolve
  })
  const first = peek(view, model.text, model.language, 0, 0, 1, () => slow)
  const second = peek(view, model.text, model.language, 0, 0, 1, async () => lease)
  document.body.append(first.element, second.element)
  try {
    const opening = first.edit()
    await second.edit()
    const editor = second.view
    expect(editor).toBeDefined()
    finish(lease)
    await opening
    expect(second.view).toBe(editor)
    expect(first.view).toBeUndefined()
    expect(lease.release).toHaveBeenCalledTimes(1)
  } finally {
    first.close()
    second.close()
    view.dispose()
    model.dispose()
  }
})

it('scrolls the whole multiline suggestion with its row on touch screens', async () => {
  stubPage(400, 200, true)
  vi.useFakeTimers()
  const { view, model } = createEditor(('word '.repeat(24) + '\n').repeat(100))
  const s = suggestions(
    view,
    async () => 'first\nsecond\nthird',
    () => false
  )
  try {
    view.focus()
    await vi.advanceTimersByTimeAsync(300)
    view.flush()
    expect(view.layout.topOf(1)).toBe(3 * view.lineHeight)
    for (const [left, top] of [
      [112, 7],
      [0, 1000],
      [32, 0]
    ] as const) {
      view.dom.scrollLeft = left
      view.dom.scrollTop = top
      view.dom.dispatchEvent(new Event('scroll'))
      view.flush()
      const block = view.blockLayer.querySelector<HTMLElement>('.salp-code-block')
      if (top === 1000) expect(block).toBeNull()
      else {
        expect(block?.style.left).toBe('0px')
        expect(block?.style.top).toBe(view.lineHeight + 'px')
        expect(view.content.querySelector('[data-label]')?.getAttribute('data-label')).toBe('first')
      }
    }
  } finally {
    s.dispose()
    view.dispose()
    model.dispose()
    vi.useRealTimers()
    stubPage()
  }
})
