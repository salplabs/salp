import { createEffect } from '@solidjs/signals'
import { EditorModel, mainRange, singleSelection, Text } from '@salplabs/pegea'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createDocumentResource } from '../resources/editorResources'
import { readTextDocument, SourceText } from './sourceText'
import { whenSettled } from '~/runtime/settled'
import { trackLifetimes } from '../../../test/lifetimes'

const newLifetime = trackLifetimes()

async function open(source: string, options = {}) {
  const overlays: { source: string; dirty: boolean }[] = []
  const resource = createDocumentResource({
    identity: 'a.json',
    initialSource: source,
    readValue: doc => JSON.parse(doc.text.toString()) as unknown,
    onOverlay: overlay => void overlays.push({ ...overlay, source: overlay.source.toString() }),
    ...options
  })
  await resource.flush()
  const model = new EditorModel(resource.document)
  const type = (at: number, text: string, group: string | symbol = 'type') =>
    model.edit({
      changes: [{ from: at, to: at, insert: model.text.create(text) }],
      selection: singleSelection(at + text.length),
      group
    })
  return { resource, model, overlays, type }
}

afterEach(() => vi.useRealTimers())

describe('editing the text of a document directly', () => {
  it('batches keys without joining a text file, even after the typing pause', async () => {
    vi.useFakeTimers()
    const resource = createDocumentResource({
      identity: 'notes.txt',
      initialSource: 'a\r\n',
      readValue: readTextDocument
    })
    resource.useParsed!(false)
    await resource.flush()
    const model = new EditorModel(resource.document)
    const before = resource.read()
    const join = vi.spyOn(SourceText.prototype, 'toString')
    const whole = vi.spyOn(Text.prototype, 'toString')
    try {
      for (const at of [1, 2]) {
        model.edit({
          changes: [{ from: at, to: at, insert: model.text.create('x') }],
          selection: singleSelection(at + 1),
          group: 'type'
        })
        await whenSettled()
        expect(resource.read()).toBe(before)
        expect(resource.snapshot().revision).toBe(before.revision + at)
        expect(whole.mock.contexts).not.toContain(model.text)
      }
      await vi.advanceTimersByTimeAsync(16)
      expect(resource.read().revision).toBe(before.revision + 2)
      await resource.flushEdits()
      expect(whole.mock.contexts).not.toContain(model.text)
      expect(join).not.toHaveBeenCalled()
      expect(resource.snapshot().source).toBe('axx\r\n')
      expect(join).toHaveBeenCalledOnce()
    } finally {
      whole.mockRestore()
      join.mockRestore()
      resource.dispose()
    }
  })

  it('changes the draft in the same call and publishes it once typing pauses', async () => {
    const { resource, model, overlays, type } = await open('[1]')
    const { revision } = resource.snapshot()
    type(2, '2')
    type(3, '3')
    expect(resource.snapshot()).toMatchObject({
      source: '[123]',
      dirty: true,
      revision: revision + 2,
      parsed: null
    })
    expect(resource.read().parsed).toEqual([1])
    expect(resource.hasUnsavedChanges!()).toBe(true)
    expect(overlays).toEqual([])
    await resource.flushEdits()
    expect(overlays).toEqual([{ source: '[123]', dirty: true }])
    expect(resource.snapshot().parsed).toEqual([123])
    expect(resource.source.value).toBe('[123]')

    expect(model.undo()).toBe(true)
    expect(resource.snapshot()).toMatchObject({ source: '[1]', dirty: false })
    expect(resource.history.canUndo).toBe(false)
    model.redo()
    expect(resource.snapshot()).toMatchObject({ source: '[123]', dirty: true })
    resource.dispose()
  })

  it('shares one undo history with edits from elsewhere', async () => {
    const { resource, model, type } = await open('[1]')
    type(2, '2')
    await resource.commit('[12,5]')
    expect(model.text.toString()).toBe('[12,5]')
    type(5, '6')
    model.undo()
    expect(model.text.toString()).toBe('[12,5]')
    await resource.undo()
    expect(model.text.toString()).toBe('[12]')
    model.undo()
    expect(model.text.toString()).toBe('[1]')
    await resource.redo()
    model.redo()
    await resource.redo()
    expect(resource.snapshot().source).toBe('[12,56]')
    resource.dispose()
  })

  it('refuses a commit that was made for an older text', async () => {
    const { resource, type } = await open('[1]')
    const ready = Promise.withResolvers<string>()
    const commit = resource.edit(() => ready.promise)
    type(2, '2')
    ready.resolve('[9]')
    expect(await commit).toBe(false)
    expect(resource.snapshot().source).toBe('[12]')
    resource.dispose()
  })

  it('refuses edits of a read-only file', async () => {
    const { resource, model, type } = await open('[1]', { readonly: () => true })
    expect(type(2, '2')).toBe(false)
    expect(model.text.toString()).toBe('[1]')
    resource.dispose()
  })

  it('saves with the line ending of the file', async () => {
    let saved = ''
    const { resource, model, type } = await open('[\r\n1\r\n]', {
      save: async () => void (saved = resource.snapshot().source)
    })
    expect(model.text.toString()).toBe('[\n1\n]')
    type(3, '2')
    expect(await resource.save()).toBe(true)
    expect(saved).toBe('[\r\n12\r\n]')
    // Only the line ending differs, which is an edit as well.
    await resource.commit('[\n12\n]')
    expect(resource.snapshot()).toMatchObject({ source: '[\n12\n]', dirty: true })
    await resource.undo()
    expect(resource.snapshot()).toMatchObject({ source: '[\r\n12\r\n]', dirty: false })
    resource.dispose()
  })

  it('keeps text around an edit that has no undo step', async () => {
    const { resource, model, type } = await open('[1]')
    type(2, '2')
    await resource.commit('[ 12 ]', { addHistory: false })
    expect(resource.history.undoSize).toBe(1)
    model.undo()
    expect(model.text.toString()).toBe('[1]')
    model.redo()
    expect(model.text.toString()).toBe('[ 12 ]')
    resource.dispose()
  })

  it('turns a new version on disk into a conflict when someone typed meanwhile', async () => {
    const { resource, type } = await open('[1]')
    const gate = Promise.withResolvers<string>()
    const waiting = resource.edit(() => gate.promise)
    const applied = resource.applyExternal('[7]')
    type(2, '2')
    gate.resolve('[1]')
    expect(await waiting).toBe(false)
    expect(await applied).toBe('conflict')
    expect(resource.snapshot()).toMatchObject({ source: '[12]', externalSourceText: '[7]' })
    resource.dispose()
  })

  it('keeps typing while a reload waits for an undone edit to reach the project', async () => {
    const { resource, model, type } = await open('[1]', {
      onOverlay: vi.fn().mockImplementationOnce(() => type(2, '3'))
    })
    type(2, '2')
    model.undo()
    expect(await resource.applyExternal('[7]')).toBe('conflict')
    expect(resource.snapshot()).toMatchObject({ source: '[13]', externalSourceText: '[7]' })
    expect(model.undo()).toBe(true)
    expect(resource.snapshot().source).toBe('[1]')
    resource.dispose()
  })

  it('keeps the caret between the places that another program changed', async () => {
    const { resource, model, type } = await open('[\n1,\n2,\n3\n]')
    type(3, '0')
    await resource.commit(resource.snapshot().source, { allowInvalid: true })
    resource.markClean()
    // In front of the 2.
    model.select(singleSelection(6))
    expect(await resource.applyExternal('[\n0,\n1,\n2,\n4\n]')).toBe('applied')
    expect(mainRange(model.selection).head).toBe(8)
    expect(model.text.slice(8, 9)).toBe('2')
    expect(resource.snapshot()).toMatchObject({ dirty: false, parsed: [0, 1, 2, 4] })
    // An undo would mix the text of the file with an older one.
    expect(model.undo()).toBe(false)
    expect(resource.history.canUndo).toBe(false)
    resource.dispose()
  })

  it('starts a new undo step after a pause and after moving the caret', async () => {
    vi.spyOn(performance, 'now').mockReturnValue(1000)
    const { resource, model, type } = await open('[1]')
    type(2, '2')
    vi.spyOn(performance, 'now').mockReturnValue(2000)
    type(3, '3')
    model.select(singleSelection(1))
    type(4, '4')
    expect(resource.history.undoSize).toBe(3)
    vi.restoreAllMocks()
    resource.dispose()
  })

  it('takes a gesture as one undo step, however long it is', async () => {
    const { resource, type } = await open('[1]')
    const gesture = Symbol()
    for (let step = 0; step < 3; step++) {
      vi.spyOn(performance, 'now').mockReturnValue(1000 * step)
      type(2, '2', gesture)
    }
    type(2, '3', Symbol())
    expect(resource.history.undoSize).toBe(2)
    vi.restoreAllMocks()
    resource.dispose()
  })

  it('tells menus when undo becomes possible, not about every key', async () => {
    const { resource, model, type } = await open('[1]')
    const lifetime = newLifetime()
    const seen: string[] = []
    lifetime.run(() =>
      createEffect(
        () => `${resource.history.canUndo} ${resource.history.canRedo}`,
        moves => void seen.push(moves)
      )
    )
    await whenSettled()
    for (const at of [2, 3, 4]) {
      type(at, '1')
      await resource.flushEdits()
      await whenSettled()
    }
    expect(seen).toEqual(['false false', 'true false'])
    model.undo()
    await resource.flushEdits()
    await whenSettled()
    expect(seen).toEqual(['false false', 'true false', 'false true'])
    lifetime.dispose()
    resource.dispose()
  })
})
