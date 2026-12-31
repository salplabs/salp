import { FormDocument } from '@salplabs/editor-json-form'
import type { LanguageServerConnection } from '@salplabs/ide-runtime/protocol'
import { EditorDocument, Text } from '@salplabs/pegea/document'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { TransformerFile } from './transformerFile'

const request = vi.hoisted(() => vi.fn())
vi.mock('@salplabs/ide-runtime/browser', async load => ({
  ...(await load<object>()),
  requestJsonTransformers: request
}))

const SOURCE = '/* note */\n{"a":1}'
const connection = {} as LanguageServerConnection

beforeEach(() => {
  vi.useFakeTimers()
  request.mockReset()
  request.mockResolvedValue({ comment: { start: 0, end: 10, statements: [] }, available: [] })
})
afterEach(() => vi.useRealTimers())

async function open() {
  const form = new FormDocument(new EditorDocument(Text.of(SOURCE)), {})
  const file = new TransformerFile(form)
  file.connect(connection, 'file:///bee.json')
  await vi.advanceTimersByTimeAsync(10)
  const insert = async (at: number, text: string) => {
    form.document.edit({ changes: [{ from: at, to: at, insert: Text.of(text) }] })
    await vi.advanceTimersByTimeAsync(500)
  }
  return { form, file, insert }
}

it('reads the comment, and again only when something above the JSON changes', async () => {
  const { file, insert } = await open()
  expect(file.comment).toBe(' note ')
  expect(request).toHaveBeenCalledTimes(1)
  await insert(SOURCE.length - 1, '0')
  expect(request).toHaveBeenCalledTimes(1)
  await insert(3, 'a ')
  expect(request).toHaveBeenCalledTimes(2)
})

it('writes a comment as one step of the history', async () => {
  const { form, file } = await open()
  expect(file.edit({ kind: 'comment', body: ' other ' })).toBe(true)
  expect(form.document.text.toString()).toContain('other')
  expect(form.document.text.toString()).toContain('{"a":1}')
  form.undo()
  expect(form.document.text.toString()).toBe(SOURCE)
})

it('leaves files alone that are read-only', async () => {
  const { form, file } = await open()
  form.isReadonly = true
  expect(file.edit({ kind: 'comment', body: ' other ' })).toBe(false)
  expect(form.document.text.toString()).toBe(SOURCE)
})

it('says what the comment is to whoever watches', async () => {
  const { file, insert } = await open()
  const read = vi.spyOn(file.state, 'value', 'get')
  await insert(3, 'a ')
  expect(file.comment).toContain('a ')
  expect(read).toHaveBeenCalled()
})
