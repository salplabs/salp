import { FormDocument, type TransformerEdit } from '@salplabs/editor-json-form'
import type { LanguageServerConnection } from '@salplabs/ide-runtime/protocol'
import { EditorDocument, Text } from '@salplabs/pegea/document'
import { flush } from '@solidjs/signals'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { readComment } from '../../../test/transformerComment'
import { changeCombined } from './buildSettings'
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
  file.connect({ connection, uri: 'file:///bee.json' })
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

/** A file that extends a.json, and a server that answers when a test says so. */
async function openCombined() {
  const text = (name: string) => `/* @extend(./${name}.json) */\n{"a":1}`
  const answer = (name: string) => ({ comment: readComment(text(name)), catalog: [] })
  request.mockResolvedValueOnce(answer('a'))
  const form = new FormDocument(new EditorDocument(Text.of(text('a'))), {})
  const file = new TransformerFile(form)
  file.connect({ connection, uri: 'file:///bee.json' })
  await vi.advanceTimersByTimeAsync(10)
  const from = text('a').indexOf('a.json')
  const rename = (name: string) =>
    form.document.edit({ changes: [{ from, to: from + 1, insert: Text.of(name) }] })
  const read = () => form.document.text.toString()
  return { form, file, text, answer, rename, read }
}

it('refuses an edit of statements that somebody has changed since, and asks again', async () => {
  const { file, text, answer, rename, read } = await openCombined()
  const { statements } = file.state.now!.comment!
  const swap = changeCombined(statements, 0, { winner: 'other' })
  rename('b')
  request.mockResolvedValueOnce(answer('b'))
  expect(file.edit(swap)).toBe(false)
  expect(read()).toBe(text('b'))
  await vi.advanceTimersByTimeAsync(0)
  expect(request).toHaveBeenCalledTimes(2)
  expect(file.state.now!.comment!.statements[0]!.arguments).toEqual(['./b.json'])
})

it('cannot track a replacement opened before the form shows the new file', async () => {
  const { file, answer, rename } = await openCombined()
  flush()
  request.mockResolvedValueOnce(answer('b'))
  rename('b')
  const find = file.track(0)
  await vi.advanceTimersByTimeAsync(500)
  flush()
  expect(file.statements[0]!.arguments).toEqual(['./b.json'])
  expect(find()).toBe(-1)
  expect(file.track(0)()).toBe(0)
})

it('ignores a late answer about a text that was taken back', async () => {
  const { form, file, text, answer, rename, read } = await openCombined()
  let respond!: (value: object) => void
  request.mockReturnValueOnce(new Promise(resolve => (respond = resolve)))
  rename('b')
  await vi.advanceTimersByTimeAsync(500)
  expect(request).toHaveBeenCalledTimes(2)
  form.undo()
  expect(read()).toBe(text('a'))
  respond(answer('b'))
  await vi.advanceTimersByTimeAsync(500)
  expect(file.state.now!.comment!.statements[0]!.arguments).toEqual(['./a.json'])
})
