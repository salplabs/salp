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
  const p = peek(view, model.text, model.language, 0, 1, 3, async () => lease)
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
  document.body.append(last.element)
  await last.edit()
  view.dispose()
  expect(last.view).toBeUndefined()
  expect(last.element.isConnected).toBe(false)
  expect(events).toEqual(['keep', 'release', 'release', 'release'])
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
