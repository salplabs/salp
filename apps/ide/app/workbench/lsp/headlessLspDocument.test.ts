import { EditorDocument } from '@salpland/code-editor/document'
import { afterEach, expect, it } from 'vitest'
import { closeEditors, connectProject, uriOf } from '../../../test/codeEditor'
import { syncHeadlessLspDocument } from './headlessLspDocument'

afterEach(closeEditors)

const uri = uriOf('a.json')

it('uses the document of an open file', async () => {
  const { client, documents, server } = await connectProject()
  const document = new EditorDocument('{}')
  documents.set('a.json', document)
  const first = syncHeadlessLspDocument(null, client, uri, 'a.json', 'something older')
  expect(first).toMatchObject({ isShared: true, document })
  expect(syncHeadlessLspDocument(first, client, uri, 'a.json', 'something older')).toBe(first)
  expect(document.text.toString()).toBe('{}')
  expect(server.texts.get(uri)).toBe('{}')
})

it('keeps a text of its own up to date, and sends only what changed', async () => {
  const { client, server } = await connectProject()
  const first = syncHeadlessLspDocument(null, client, uri, 'a.json', '{\r\n"a": 1\r\n}')
  expect(server.texts.get(uri)).toBe('{\n"a": 1\n}')
  const sent = server.sent.length
  expect(syncHeadlessLspDocument(first, client, uri, 'a.json', '{\r\n"a": 1\r\n}')).toBe(first)
  expect(server.sent).toHaveLength(sent)
  expect(syncHeadlessLspDocument(first, client, uri, 'a.json', '{\r\n"a": 2\r\n}')).toBe(first)
  expect(server.last('textDocument/didChange').contentChanges).toMatchObject([{ text: '2' }])
  expect(server.texts.get(uri)).toBe('{\n"a": 2\n}')
})

it('lets go of the text when it belongs elsewhere', async () => {
  const { client, documents, server } = await connectProject()
  const own = syncHeadlessLspDocument(null, client, uri, 'a.json', '{}')
  documents.set('a.json', new EditorDocument('[]'))
  const shared = syncHeadlessLspDocument(own, client, uri, 'a.json', '{}')
  expect(shared?.isShared).toBe(true)
  expect(server.texts.get(uri)).toBe('[]')
  const other = syncHeadlessLspDocument(shared, client, uriOf('b.json'), 'b.json', '1')
  expect(server.last('textDocument/didClose').textDocument.uri).toBe(uri)
  expect(syncHeadlessLspDocument(other, null, uri, 'a.json', '')).toBeNull()
  expect(server.last('textDocument/didClose').textDocument.uri).toBe(uriOf('b.json'))
})
