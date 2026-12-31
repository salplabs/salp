import { FormDocument, type TransformerEdit } from '@salplabs/editor-json-form'
import type { LanguageServerConnection } from '@salplabs/ide-runtime/protocol'
import { EditorDocument, Text } from '@salplabs/pegea/document'
import { flush } from '@solidjs/signals'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { TransformerFile } from './transformerFile'

const request = vi.hoisted(() => vi.fn())
vi.mock('@salplabs/ide-runtime/browser', async load => ({
  ...(await load<object>()),
  requestJsonTransformers: request
}))

const SOURCE = '/* note */\n{"a":1}'
const OMIT: TransformerEdit = {
  kind: 'add',
  statement: { name: 'omit', arguments: [], options: {} }
}
const connection = {} as LanguageServerConnection

beforeEach(() => {
  vi.useFakeTimers()
  request.mockReset()
  request.mockResolvedValue({ comment: { start: 0, end: 10, statements: [] }, catalog: [] })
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
  const { insert } = await open()
  expect(request).toHaveBeenCalledTimes(1)
  await insert(SOURCE.length - 1, '0')
  expect(request).toHaveBeenCalledTimes(1)
  await insert(3, 'a ')
  expect(request).toHaveBeenCalledTimes(2)
})

it('writes a comment as one step of the history', async () => {
  const { form, file } = await open()
  expect(file.edit(OMIT)).toBe(true)
  expect(form.document.text.toString()).toContain('/* note @omit */')
  expect(form.document.text.toString()).toContain('{"a":1}')
  form.undo()
  expect(form.document.text.toString()).toBe(SOURCE)
})

it('leaves files alone that are read-only', async () => {
  const { form, file } = await open()
  form.isReadonly = true
  expect(file.edit(OMIT)).toBe(false)
  expect(form.document.text.toString()).toBe(SOURCE)
})

it('knows what an edit wrote before the server reads it again', async () => {
  const { form, file } = await open()
  const files = { name: 'extend', arguments: ['./a.json', './b.json'], options: {} }
  file.edit({ kind: 'add', statement: files })
  file.edit(OMIT)
  flush()
  expect(form.document.text.toString()).toContain('/* note @extend(./a.json, ./b.json) @omit */')
  expect(file.statements.map(statement => file.textOf(statement))).toEqual([
    '@extend(./a.json, ./b.json)',
    '@omit'
  ])
  expect(file.count).toBe(3)
})
