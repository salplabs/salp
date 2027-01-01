// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { closeEditors, connectProject, openEditor, uriOf } from '../../../test/codeEditor'
import { updatePreference, resetPreference } from '~/settings/idePreferences'

afterEach(() => {
  closeEditors()
  resetPreference('editorCodeLens')
  vi.unstubAllGlobals()
})

it('lists only connected files, without reading their content or reserving space at zero', async () => {
  const { client, server, project } = await connectProject({ codeLensProvider: {} })
  const path = 'BP/entities/cat.json'
  const uri = uriOf(path)
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      observe() {}
      disconnect() {}
    }
  )
  updatePreference('editorCodeLens', true)
  const { editor, host, select } = openEditor({
    filePath: path,
    lspUri: uri,
    lspClient: client,
    modelValue: '{\n  "identifier": "demo:cat"\n}'
  })
  const action = () =>
    host
      .contextMenuActions()
      .flatMap(g => g.actions)
      .find(a => a.id === 'editor.showCodeLens')
  await vi.waitFor(() => expect(server.last('textDocument/codeLens')).toBeTruthy())
  const start = { line: 1, character: 17 }
  server.answer('textDocument/codeLens', [{ range: { start, end: start }, data: 7 }])
  await vi.waitFor(() => expect(server.last('salp/codeLensCounts')).toEqual({ uri, rows: [7] }))
  const { layout, lineHeight } = editor.view
  const bare = editor.model.text.lines * lineHeight
  expect(layout.height).toBe(bare)
  server.answer('salp/codeLensCounts', [2])
  await vi.waitFor(() => expect(editor.view.blockLayer.textContent).toBe('2 connected files'))
  expect(action()).toBeUndefined()
  select(3)
  expect(action()?.title).toBe('2 connected files')
  action()?.run()
  expect(server.last('salp/lensReferences')).toEqual({ uri, rows: [7] })
  const paths = ['BP/spawn_rules/cat.json', 'RP/entity/cat.json']
  server.answer(
    'salp/lensReferences',
    paths.map(path => ({ uri: uriOf(path), range: { start, end: start } }))
  )
  await vi.waitFor(() =>
    expect(host.getSnapshot().panels?.dialog).toMatchObject({
      title: 'Connected files',
      items: [
        { title: 'cat.json', detail: 'BP/spawn_rules' },
        { title: 'cat.json', detail: 'RP/entity' }
      ]
    })
  )
  expect(project.loadFile).not.toHaveBeenCalled()
  const dialog = host.getSnapshot().panels!.dialog!
  if (dialog.kind !== 'list') throw new Error('Expected file list')
  await editor.panels.runItem(dialog.items[1]!)
  expect(project.openLocation).toHaveBeenCalledWith(paths[1], start)
  client.diagnostics.receive({ uri: uriOf('RP/entity/cat.json'), diagnostics: [] })
  await vi.waitFor(() =>
    expect(server.methods().filter(m => m === 'salp/codeLensCounts')).toHaveLength(2)
  )
  server.answer('salp/codeLensCounts', [0])
  await vi.waitFor(() => expect(action()).toBeUndefined())
  expect(editor.view.blockLayer.textContent).toBe('')
  expect(layout.height).toBe(bare)
})
