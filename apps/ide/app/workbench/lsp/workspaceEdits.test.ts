import { EditorDocument, Text } from '@salplabs/pegea/document'
import { afterEach, describe, expect, it } from 'vitest'
import type * as lsp from 'vscode-languageserver-protocol'
import { closeEditors, connectProject, uriOf } from '../../../test/codeEditor'
import { summaryOf, textHash } from './workspaceEdits'

afterEach(closeEditors)

const replace = (from: number, to: number, newText: string, line = 0): lsp.TextEdit => ({
  range: { start: { line, character: from }, end: { line, character: to } },
  newText
})
const inFile = (
  path: string,
  edits: lsp.TextEdit[],
  version: number | null = null
): lsp.TextDocumentEdit => ({ textDocument: { uri: uriOf(path), version }, edits })

async function openProject(open: Record<string, string>, closed: Record<string, string> = {}) {
  const connected = await connectProject({}, closed)
  const { client, documents } = connected
  for (const [path, text] of Object.entries(open)) {
    const document = new EditorDocument(text)
    documents.set(path, document)
    client.hold(uriOf(path), 'json', document)
  }
  return {
    ...connected,
    apply: (edit: lsp.WorkspaceEdit, texts = client.edits.texts()) =>
      client.edits.apply(edit, texts),
    textOf: (path: string) => documents.get(path)?.text.toString()
  }
}

describe('text', () => {
  it('changes open files, and opens closed ones to change them', async () => {
    const { apply, textOf, project } = await openProject({ a: 'one' }, { b: 'x\r\ntwo' })
    const changes = { [uriOf('a')]: [replace(0, 3, '1')], [uriOf('b')]: [replace(0, 3, '2', 1)] }
    expect(await apply({ changes })).toBe(true)
    expect([textOf('a'), textOf('b')]).toEqual(['1', 'x\n2'])
    expect(project.openDocument).toHaveBeenCalledWith('b', 'x\ntwo')
  })

  it.each<[string, lsp.TextDocumentEdit]>([
    ['is missing', inFile('missing', [replace(0, 0, 'x')])],
    ['has another version', inFile('b', [replace(0, 0, 'x')], 99)],
    ['would change twice at one place', inFile('b', [replace(0, 2, 'x'), replace(1, 3, 'y')])],
    [
      'is outside',
      { ...inFile('b', [replace(0, 0, 'x')]), textDocument: { uri: 'file:///x', version: null } }
    ]
  ])('changes nothing if one file %s', async (_, bad) => {
    const { apply, textOf, project } = await openProject({ a: 'one', b: 'two' }, { c: 'three' })
    const documentChanges = [
      inFile('a', [replace(0, 1, 'x')]),
      inFile('c', [replace(0, 1, 'x')]),
      bad
    ]
    expect(await apply({ documentChanges })).toBe(false)
    expect([textOf('a'), textOf('b')]).toEqual(['one', 'two'])
    expect(project.openDocument).not.toHaveBeenCalled()
  })

  it('knows closed files by the same number as the server', () => {
    expect(textHash('')).toBe(0x811c9dc5)
    for (const lineEnd of ['\n', '\r\n', '\r'])
      expect(textHash(`a${lineEnd}é🙂`), JSON.stringify(lineEnd)).toBe(0xeffde8a2)
    // It moves what comes after it.
    expect(textHash('\ufeffa')).not.toBe(textHash('a'))
  })

  it.each([
    ['the server answers', 'tile.keep.name=Demo', 'tile.keep.name=Demo'],
    ['the user confirms', 'tile.demo.name=Demo', 'tile.keep.name=Demo']
  ])('refuses the whole rename if a closed target changes before %s', async (_, then, now) => {
    const key = 'tile.demo.name'
    const { client, server, files, textOf, project } = await openProject({ a: key }, { b: then })
    const pending = client.edits.request('textDocument/rename', {
      textDocument: { uri: uriOf('a') },
      position: { line: 0, character: 2 },
      newName: 'tile.new.name'
    })
    const edits = [replace(0, key.length, 'tile.new.name')]
    server.answer('textDocument/rename', {
      changes: { [uriOf('a')]: edits, [uriOf('b')]: edits },
      sources: { [uriOf('b')]: textHash(key + '=Demo') }
    })
    const { result, texts } = await pending
    files.b = now
    expect(await client.edits.apply(result!, texts)).toBe(false)
    expect(textOf('a')).toBe(key)
    expect(project.openDocument).not.toHaveBeenCalled()
  })

  it('refuses the whole rename if one of the names changed while confirming', async () => {
    const key = 'tile.demo.name'
    const { apply, client, documents, textOf } = await openProject({ a: key, b: key })
    const texts = client.edits.texts()
    documents.get('b')!.edit({ changes: [{ from: 6, to: 6, insert: Text.of('X') }] })
    const edits = [replace(0, key.length, 'tile.new.name')]
    expect(await apply({ changes: { [uriOf('a')]: edits, [uriOf('b')]: edits } }, texts)).toBe(
      false
    )
    expect([textOf('a'), textOf('b')]).toEqual([key, 'tile.dXemo.name'])
  })

  it.each([true, false])(
    'keeps new typing in a file opened after the request (held: %s)',
    async held => {
      const key = 'tile.demo.name'
      const { apply, client, documents, textOf } = await openProject({ a: key }, { b: key })
      const texts = client.edits.texts()
      const opened = new EditorDocument(key)
      documents.set('b', opened)
      if (held) client.hold(uriOf('b'), 'lang', opened)
      opened.edit({ changes: [{ from: 6, to: 6, insert: Text.of('X') }] })
      const edits = [replace(0, key.length, 'tile.new.name')]
      expect(await apply({ changes: { [uriOf('a')]: edits, [uriOf('b')]: edits } }, texts)).toBe(
        false
      )
      expect([textOf('a'), textOf('b')]).toEqual([key, 'tile.dXemo.name'])
    }
  )

  it.each(['edited', 'replaced'])('refuses a retained document that was %s', async change => {
    const { client, documents, apply, textOf } = await openProject({ a: 'one', b: 'two' })
    client.dropFile(uriOf('b'))
    const texts = client.edits.texts()
    if (change === 'edited')
      documents.get('b')!.edit({ changes: [{ from: 3, to: 3, insert: Text.of('!') }] })
    else documents.set('b', new EditorDocument('two'))
    const changes = { [uriOf('a')]: [replace(0, 3, '1')], [uriOf('b')]: [replace(0, 3, '2')] }
    expect(await apply({ changes }, texts)).toBe(false)
    expect(textOf('a')).toBe('one')
  })

  it.each([
    ['the same text', 'two', true],
    ['other lines', 'x\rtwo', false]
  ])('edits a retained document if the server read %s', async (_, read, fits) => {
    const { client, server, textOf } = await openProject({ a: 'one', b: 'two' })
    client.dropFile(uriOf('b'))
    const pending = client.edits.request('textDocument/rename', {
      textDocument: { uri: uriOf('a') },
      position: { line: 0, character: 0 },
      newName: '2'
    })
    server.answer('textDocument/rename', {
      changes: { [uriOf('b')]: [replace(0, 3, '2')] },
      sources: { [uriOf('b')]: textHash(read) }
    })
    const { result, texts } = await pending
    expect(await client.edits.apply(result!, texts)).toBe(fits)
    expect(textOf('b')).toBe(fits ? '2' : 'two')
  })

  it('refuses a different document returned while opening a closed file', async () => {
    const { apply, documents, project, textOf } = await openProject({ a: 'one' }, { b: 'two' })
    project.openDocument.mockImplementationOnce(async path => {
      const current = new EditorDocument('tXwo')
      documents.set(path, current)
      return current
    })
    expect(
      await apply({
        changes: { [uriOf('a')]: [replace(0, 3, '1')], [uriOf('b')]: [replace(0, 3, '2')] }
      })
    ).toBe(false)
    expect([textOf('a'), textOf('b')]).toEqual(['one', 'tXwo'])
  })

  it('moves an edit along with what the user typed since the question', async () => {
    const { apply, textOf, client, documents } = await openProject({ a: 'one two' })
    const texts = client.edits.texts()
    documents.get('a')!.edit({ changes: [{ from: 0, to: 0, insert: Text.of('zero ') }] })
    expect(await apply({ changes: { [uriOf('a')]: [replace(4, 7, '2')] } }, texts)).toBe(true)
    expect(textOf('a')).toBe('zero one 2')
  })

  it('takes the parts for one file as one edit of the same text', async () => {
    const { apply, textOf, documents } = await openProject({ a: 'one two' })
    const documentChanges = [
      inFile('a', [replace(4, 7, '2')]),
      inFile('a', [replace(0, 3, 'first')])
    ]
    const { version } = documents.get('a')!
    expect(await apply({ documentChanges })).toBe(true)
    expect(textOf('a')).toBe('first 2')
    expect(documents.get('a')!.version).toBe(version + 1)
  })
})

describe('files', () => {
  it('creates, fills, moves and deletes in the order of the edit', async () => {
    const { apply, project, files, textOf, client } = await openProject({ old: 'text' })
    const order: string[] = []
    project.createFile.mockImplementation((async (path: string) => {
      order.push(`create ${path}`)
      files[path] = ''
      return true
    }) as never)
    project.renameFile.mockImplementation((async (from: string, to: string, text: string) => {
      order.push(`rename ${from} ${to} ${text}`)
      return true
    }) as never)
    project.deleteFile.mockImplementation((async (path: string) => {
      order.push(`delete ${path} ${textOf('new')}`)
      return true
    }) as never)
    const documentChanges: lsp.WorkspaceEdit['documentChanges'] = [
      { kind: 'create', uri: uriOf('new') },
      inFile('new', [replace(0, 0, 'hello')]),
      { kind: 'rename', oldUri: uriOf('old'), newUri: uriOf('moved') },
      { kind: 'delete', uri: uriOf('gone') }
    ]
    expect(summaryOf({ documentChanges })).toEqual({ files: 1, operations: 3 })
    expect(await apply({ documentChanges })).toBe(true)
    expect(order).toEqual(['create new', 'rename old moved text', 'delete gone hello'])
    expect(client.follows(uriOf('old'))).toBe(false)
  })

  it.each([true, false])('edits the same file after a rename step (same owner: %s)', async same => {
    const { apply, client, documents, project, textOf } = await openProject({ old: 'one' })
    project.renameFile.mockImplementation(async () => {
      const moved = same ? documents.get('old')! : new EditorDocument('two')
      documents.delete('old')
      documents.set('new', moved)
      client.hold(uriOf('new'), 'json', moved)
      return true
    })
    const documentChanges: lsp.WorkspaceEdit['documentChanges'] = [
      { kind: 'rename', oldUri: uriOf('old'), newUri: uriOf('new') },
      inFile('new', [replace(0, 3, '1')])
    ]
    expect(await apply({ documentChanges })).toBe(same)
    expect(textOf('new')).toBe(same ? '1' : 'two')
  })

  it('puts text where it belongs if the user types while a file moves', async () => {
    const { apply, project, textOf, documents } = await openProject({ a: 'one two' })
    project.renameFile.mockImplementation((async () => {
      documents.get('a')!.edit({ changes: [{ from: 0, to: 0, insert: Text.of('zero ') }] })
      return true
    }) as never)
    const documentChanges: lsp.WorkspaceEdit['documentChanges'] = [
      { kind: 'rename', oldUri: uriOf('old'), newUri: uriOf('new') },
      inFile('a', [replace(4, 7, '2')])
    ]
    expect(await apply({ documentChanges })).toBe(true)
    expect(textOf('a')).toBe('zero one 2')
  })

  it('stops at the first step that fails', async () => {
    const { apply, project } = await openProject({})
    project.deleteFile.mockResolvedValue(false)
    const documentChanges: lsp.WorkspaceEdit['documentChanges'] = [
      { kind: 'delete', uri: uriOf('a') },
      { kind: 'create', uri: uriOf('b') }
    ]
    expect(await apply({ documentChanges })).toBe(false)
    expect(project.createFile).not.toHaveBeenCalled()
  })
})

it('finds what names a file before it moves, and changes that after', async () => {
  const { client, server, textOf, documents } = await openProject({ a: '"old"' })
  const update = client.edits.updateFileReferences(uriOf('old'), uriOf('new'))
  expect(server.last('workspace/willRenameFiles')).toEqual({
    files: [{ oldUri: uriOf('old'), newUri: uriOf('new') }]
  })
  server.answer('workspace/willRenameFiles', { changes: { [uriOf('a')]: [replace(1, 4, 'new')] } })
  const apply = await update
  expect(textOf('a')).toBe('"old"')
  documents.get('a')!.edit({ changes: [{ from: 0, to: 0, insert: Text.of(' ') }] })
  expect(await apply()).toBe(true)
  expect(textOf('a')).toBe(' "new"')
  const failing = client.edits.updateFileReferences(uriOf('old'), uriOf('new'))
  server.answer('workspace/willRenameFiles', { changes: { [uriOf('x')]: [replace(0, 0, 'n')] } })
  await expect(failing).rejects.toThrow('could not be edited')
})
