// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { closeEditors, connectProject, openEditor, uriOf } from '../../../test/codeEditor'
import { editorMenuSections } from './editorMenuSections'

afterEach(closeEditors)

it('keeps quick actions, hides unavailable commands and runs edits from submenus', async () => {
  const shown = openEditor({ modelValue: 'word' })
  const menu = () =>
    editorMenuSections(shown.host.contextMenuActions(), {
      hasProject: true,
      dirtyCount: 0,
      editorFocused: true
    }).flat()
  const item = (id: string) => menu().find(a => a.actionId === id)
  expect(item('editor.copy')).toMatchObject({ quick: true, disabled: true })
  expect(item('editor.goToDefinition')).toBeUndefined()
  expect(item('editor.renameSymbol')).toBeUndefined()
  expect(item('editor.uppercase')).toBeUndefined()
  expect(menu().filter(a => !a.quick).length).toBeLessThanOrEqual(5)
  const select = item('editor-selection')
    ?.children?.flat()
    .find(a => a.actionId === 'editor.selectAll')
  await select?.onSelect?.()
  expect(shown.selection()).toEqual([[0, 4]])
  const upper = item('editor-lines')
    ?.children?.flat()
    .find(a => a.actionId === 'editor.uppercase')
  await upper?.onSelect?.()
  expect(shown.text()).toBe('WORD')
  expect(item('editor.toggleFold')).toBeUndefined()
  const { client, server, project } = await connectProject({ definitionProvider: true })
  shown.update({ readonly: true, lspClient: client, lspUri: uriOf('a.json'), filePath: 'a.json' })
  expect(item('editor-lines')).toBeUndefined()
  const peek = item('editor.goToDefinition')
  expect(peek?.label).toBe('Peek Definition')
  await peek?.onSelect?.()
  const start = { line: 0, character: 0 }
  server.answer('textDocument/definition', { uri: uriOf('a.json'), range: { start, end: start } })
  await vi.waitFor(() => expect(shown.parent.querySelector('[data-peek]')).toBeTruthy())
  expect(project.openLocation).not.toHaveBeenCalled()
})
