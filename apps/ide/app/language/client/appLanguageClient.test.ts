import { EditorDocument, Text } from '@salplabs/pegea/document'
import { afterEach, describe, expect, it } from 'vitest'
import { closeEditors, connectProject, uriOf } from '../../../test/codeEditor'
import { serverLanguageOf } from './appLanguageClient'
import { SCRATCH_DOCUMENT } from './scratchDocuments'

afterEach(closeEditors)

const uri = uriOf('a.json')
const place = { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }
const PROBLEM = { range: place, message: 'Wrong' }
const CUSTOM = { id: 'quest', extensions: ['.quest'], completionTriggers: ['$'] }

describe('files that stay open', () => {
  it('opens a file once and closes it with its last tab', async () => {
    const { client, server } = await connectProject()
    const document = new EditorDocument('{}')
    client.hold(uri, 'json', document)
    client.hold(uri, 'json', document)
    expect(server.methods().filter(method => method === 'textDocument/didOpen')).toHaveLength(1)
    client.dropFile(uri)
    client.dropFile(uri)
    expect(server.methods().filter(method => method === 'textDocument/didClose')).toHaveLength(1)
  })

  it('sends edits right away, and stores the text only when the file closes', async () => {
    const { client, server, project } = await connectProject()
    const document = new EditorDocument('{}')
    expect(client.follows(uri)).toBe(false)
    client.hold(uri, 'json', document)
    document.edit({ changes: [{ from: 1, to: 1, insert: Text.of('\n') }] })
    expect(client.follows(uri)).toBe(true)
    expect(server.texts.get(uri)).toBe('{\n}')
    expect(project.storeText).not.toHaveBeenCalled()
    client.dropFile(uri)
    expect(project.storeText.mock.calls).toEqual([['a.json', '{\n}']])
  })

  it('does not store a text that the server already got', async () => {
    const { client, project } = await connectProject()
    client.hold(uri, 'json', new EditorDocument('{}'))
    client.follows(uri)
    client.stored(uri)
    client.dropFile(uri)
    expect(project.storeText).not.toHaveBeenCalled()
  })

  it.each([false, true])(
    'keeps deleted files out of the index on close (full scan: %s)',
    async everything => {
      const { client, project } = await connectProject()
      const other = uriOf('b.json')
      for (const file of [uri, other]) {
        client.hold(file, 'json', new EditorDocument('{}'))
        client.follows(file)
      }
      client.storedOutside({ paths: everything ? [] : ['a.json'], everything })
      client.dropFile(uri)
      expect(project.storeText).not.toHaveBeenCalled()
      client.dropFile(other)
      expect(project.storeText).toHaveBeenCalledTimes(everything ? 0 : 1)
    }
  )
})

describe('problems', () => {
  it('reports those of every file, and keeps none of files that are not open', async () => {
    const { client, server, project } = await connectProject()
    const publish = (diagnostics: unknown[]) =>
      server.notify('textDocument/publishDiagnostics', { uri, diagnostics })
    publish([PROBLEM])
    expect(client.problemsOf(uri)).toEqual([])
    expect(project.onDiagnostics).toHaveBeenLastCalledWith(uri, [PROBLEM])
    client.hold(uri, 'json', new EditorDocument('{}'))
    publish([PROBLEM])
    expect(client.problemsOf(uri)).toEqual([PROBLEM])
    expect(project.onDiagnostics).toHaveBeenCalledTimes(2)
    client.dropFile(uri)
    expect(client.problemsOf(uri)).toEqual([])
    publish([])
    expect(project.onDiagnostics).toHaveBeenLastCalledWith(uri, [])
  })

  it('has what the project knew until the server has examined the open file', async () => {
    const { client, server, project } = await connectProject()
    project.knownProblems.mockReturnValue([PROBLEM])
    client.hold(uri, 'json', new EditorDocument('{}'))
    expect(client.problemsOf(uri)).toEqual([PROBLEM])
    // No problems is an answer too.
    server.notify('textDocument/publishDiagnostics', { uri, diagnostics: [] })
    expect(client.problemsOf(uri)).toEqual([])
    client.dropFile(uri)
    client.hold(uri, 'json', new EditorDocument('{}'))
    expect(client.problemsOf(uri)).toEqual([PROBLEM])
  })

  it('leaves out those of scratch texts', async () => {
    const { client, server, project } = await connectProject()
    const scratch = `${uriOf(SCRATCH_DOCUMENT)}/1.json`
    server.notify('textDocument/publishDiagnostics', { uri: scratch, diagnostics: [PROBLEM] })
    expect(client.problemsOf(scratch)).toEqual([])
    expect(project.onDiagnostics).not.toHaveBeenCalled()
  })
})

describe('languages of extensions', () => {
  it('opens a held file again when its language changes', async () => {
    const { client, server } = await connectProject()
    let calls = 0
    client.subscribeLanguages(() => calls++)
    const base = client.contributedLanguages
    const languages = [...base, CUSTOM]
    server.notify('salp/languages', { languages })
    expect(serverLanguageOf(client, 'a.quest')).toBe('quest')
    const quest = uriOf('a.quest')
    client.hold(quest, 'quest', new EditorDocument('go'))
    server.notify('salp/languages', { languages: structuredClone(languages) })
    expect(calls).toBe(1)
    server.notify('salp/languages', { languages: [...base, { ...CUSTOM, id: 'story' }] })
    expect(server.last('textDocument/didOpen').textDocument).toMatchObject({ languageId: 'story' })
    server.notify('salp/languages', { languages: base })
    expect(calls).toBe(3)
    expect(client.documents.get(quest)).toBeUndefined()
    expect(serverLanguageOf(client, 'a.quest')).toBeNull()
  })
})

describe('definitions', () => {
  const layered = { path: 'vanilla.json', range: place }
  it('asks the layers below only if the server knows nothing', async () => {
    const { client, server, project } = await connectProject({ definitionProvider: true })
    client.hold(uri, 'json', new EditorDocument('{\n"a"}'))
    const file = client.documents.get(uri)!
    project.layeredDefinitions.mockResolvedValue([layered])
    let found = client.findDefinition(file, 3)
    server.answer('textDocument/definition', [{ uri, range: place }])
    expect(await found).toEqual([{ uri, range: place }])
    expect(project.layeredDefinitions).not.toHaveBeenCalled()
    found = client.findDefinition(file, 3)
    server.answer('textDocument/definition', null)
    expect(await found).toEqual([{ uri: uriOf('vanilla.json'), range: place }])
    expect(project.layeredDefinitions).toHaveBeenCalledWith('a.json', { line: 1, character: 1 })
  })

  it('drops an answer about a text that changed', async () => {
    const { client, server, project } = await connectProject()
    const document = new EditorDocument('{}')
    client.hold(uri, 'json', document)
    project.layeredDefinitions.mockImplementation(async () => {
      document.edit({ changes: [{ from: 0, to: 0, insert: Text.of(' ') }] })
      return [layered]
    })
    const found = client.findDefinition(client.documents.get(uri)!, 0)
    server.answer('textDocument/definition', null)
    expect(await found).toEqual([])
  })
})

it('passes on what the server logs', async () => {
  const { server, project } = await connectProject()
  server.notify('window/logMessage', { type: 1, message: 'Broken' })
  server.notify('window/logMessage', { type: 4, message: 'Chatter' })
  server.notify('salp/languages', { errors: ['invalid m.json: Bad'] })
  expect(project.onServerLog.mock.calls).toEqual([
    ['error', 'Broken'],
    ['error', 'invalid m.json: Bad']
  ])
})

it('retains the unsaved text when a held document changes languages with another user', async () => {
  const { client, server, project } = await connectProject()
  const document = new EditorDocument('{}')
  client.hold(uri, 'json', document)
  const close = client.open(uri, 'json', document)
  document.edit({ changes: [{ from: 1, to: 1, insert: Text.of('42') }] })
  expect(client.follows(uri)).toBe(true)
  client.hold(uri, 'jsonc', document)
  close()
  expect(client.documents.get(uri)?.document).toBe(document)
  expect(server.texts.get(uri)).toBe('{42}')
  client.dropFile(uri)
  expect(project.storeText.mock.calls).toEqual([['a.json', '{42}']])
  expect(client.documents.get(uri)).toBeUndefined()
})
