// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import type * as lsp from 'vscode-languageserver-protocol'
import { closeEditors, connectProject, openEditor, uriOf } from '../../../test/codeEditor'
import { EditorDocument } from '@salpland/pegea'
import { retainReadonlyResourcePath } from '../resources/resourceAccess'
import { fileParts } from './languageCommands'

const speak = vi.hoisted(() => vi.fn())
vi.mock('@salpland/ui', async original => ({
  ...(await original<typeof import('@salpland/ui')>()),
  announce: speak
}))
afterEach(closeEditors)

const range = (line: number, from: number, to: number): lsp.Range => ({
  start: { line, character: from },
  end: { line, character: to }
})
const settle = () => new Promise(resolve => setTimeout(resolve))

async function openCode(
  capabilities: lsp.ServerCapabilities,
  text: string,
  files: Record<string, string> = {}
) {
  const connected = await connectProject(capabilities, files)
  const { client, server, documents } = connected
  const shown = openEditor({
    modelValue: text,
    filePath: 'main.json',
    lspUri: uriOf('main.json'),
    lspClient: client
  })
  documents.set('main.json', shown.editor.document)
  const dialog = () => shown.panels?.dialog ?? null
  return {
    ...connected,
    ...shown,
    shown,
    commands: shown.editor.commands,
    dialog,
    messages: () => shown.panels?.messages.map(({ message }) => message) ?? [],
    answer: async (method: string, result: unknown) => {
      server.answer(method, result)
      await settle()
    },
    submit: async (value: string | null) => {
      shown.editor.panels.closeDialog(value)
      await settle()
    }
  }
}

describe('renaming', () => {
  const RENAME = { renameProvider: { prepareProvider: true } }
  const edit = (name: string) => ({
    changes: { [uriOf('main.json')]: [{ range: range(0, 1, 4), newText: name }] }
  })

  it('asks for the name of the symbol and applies the answer', async () => {
    const { shown, commands, dialog, answer, submit, server } = await openCode(RENAME, '"cow"')
    shown.select(2)
    void commands.rename()
    await answer('textDocument/prepareRename', { range: range(0, 1, 4), placeholder: 'cow' })
    expect(dialog()).toMatchObject({ kind: 'prompt', anchor: 1, field: { value: 'cow' } })
    await submit('pig')
    expect(server.last('textDocument/rename')).toMatchObject({
      newName: 'pig',
      position: { line: 0, character: 2 }
    })
    await answer('textDocument/rename', edit('pig'))
    expect(shown.text()).toBe('"pig"')
  })

  it('follows the symbol when text in front of it changes while the user types the name', async () => {
    const { shown, commands, answer, submit, server } = await openCode(RENAME, '"cow"')
    shown.select(2)
    void commands.rename()
    await answer('textDocument/prepareRename', { range: range(0, 1, 4), placeholder: 'cow' })
    shown.insert(0, '  ')
    await submit('pig')
    await answer('textDocument/prepareRename', { range: range(0, 3, 6), placeholder: 'cow' })
    expect(server.last('textDocument/rename').position).toEqual({ line: 0, character: 4 })
  })

  it('stops when the symbol is no longer the same', async () => {
    const { shown, commands, answer, submit, messages, server } = await openCode(RENAME, '"cow"')
    shown.select(2)
    void commands.rename()
    await answer('textDocument/prepareRename', { range: range(0, 1, 4), placeholder: 'cow' })
    shown.insert(2, 'x')
    await submit('pig')
    expect(messages()).toEqual(['The symbol changed. Start the rename again.'])
    expect(server.methods()).not.toContain('textDocument/rename')
  })

  it('lets the user confirm an edit of several files', async () => {
    const { shown, commands, answer, submit, dialog } = await openCode(RENAME, '"cow"', {
      'other.json': 'cow'
    })
    shown.select(2)
    void commands.rename()
    await answer('textDocument/prepareRename', { range: range(0, 1, 4), placeholder: 'cow' })
    await submit('pig')
    const { changes } = edit('pig')
    await answer('textDocument/rename', {
      changes: { ...changes, [uriOf('other.json')]: [{ range: range(0, 0, 3), newText: 'pig' }] }
    })
    expect(dialog()).toMatchObject({ title: 'Apply rename', description: 'Update 2 files' })
    await submit(null)
    expect(shown.text()).toBe('"cow"')
  })

  it('says when nothing can be renamed', async () => {
    const { commands, answer, messages } = await openCode(RENAME, '{}')
    void commands.rename()
    await answer('textDocument/prepareRename', null)
    expect(messages()).toEqual(['Rename is not available here'])
  })
})

describe('definitions and references', () => {
  const preview = () => document.querySelector<HTMLElement>('[data-peek]')
  const openTab = () => document.querySelector<HTMLButtonElement>('section button')!.click()

  it('peeks at a same-file definition on F12 without moving the caret and restores focus on Escape', async () => {
    const { shown, answer, project } = await openCode({ definitionProvider: true }, 'a\nbcd')
    expect(shown.press('F12')).toBe(true)
    await answer('textDocument/definition', { uri: uriOf('main.json'), range: range(1, 1, 2) })
    await vi.waitFor(() => expect(preview()).toBeTruthy())
    expect(document.activeElement).toBe(preview()!.querySelector('textarea'))
    expect(shown.selection()).toEqual([0])
    expect(preview()!.parentElement!.textContent).toContain('main.json:2:2')
    preview()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    expect(preview()).toBeNull()
    expect(shown.editor.view.layout.blocks).toHaveLength(0)
    expect(shown.editor.view.hasFocus).toBe(true)
    expect(project.openLocation).not.toHaveBeenCalled()
  })

  it('shares unsaved text, edits and undo with the target and opens its updated position explicitly', async () => {
    const { commands, answer, project, documents } = await openCode(
      { definitionProvider: true },
      'abc'
    )
    const doc = new EditorDocument('unsaved\nabc')
    documents.set('b.json', doc)
    const result = commands.goToDefinition()
    await answer('textDocument/definition', { uri: uriOf('b.json'), range: range(1, 1, 2) })
    await result
    await vi.waitFor(() => expect(preview()!.textContent).toContain('unsaved'))
    expect(project.loadFile).not.toHaveBeenCalled()
    preview()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))
    await settle()
    const field = preview()!.querySelector('textarea')!
    field.dispatchEvent(
      new InputEvent('beforeinput', {
        inputType: 'insertText',
        data: 'X',
        bubbles: true,
        cancelable: true
      })
    )
    expect(doc.text.toString()).toBe('unsaved\nXabc')
    field.dispatchEvent(
      new InputEvent('beforeinput', { inputType: 'historyUndo', bubbles: true, cancelable: true })
    )
    expect(doc.text.toString()).toBe('unsaved\nabc')
    field.dispatchEvent(
      new InputEvent('beforeinput', { inputType: 'historyRedo', bubbles: true, cancelable: true })
    )
    expect(project.openLocation).not.toHaveBeenCalled()
    openTab()
    expect(project.openLocation).toHaveBeenCalledWith('b.json', { line: 1, character: 2 }, true)
    expect(preview()).toBeNull()
  })

  it('does not edit a stale preview after the target changes in another tab', async () => {
    const { commands, answer, documents, messages } = await openCode(
      { definitionProvider: true },
      'abc'
    )
    const doc = new EditorDocument('target')
    documents.set('b.json', doc)
    const result = commands.goToDefinition()
    await answer('textDocument/definition', { uri: uriOf('b.json'), range: range(0, 0, 1) })
    await result
    doc.edit({ changes: [{ from: 0, to: 0, insert: doc.text.create('new line\n') }] })
    preview()!.click()
    await settle()
    expect(preview()).toBeNull()
    expect(messages()).toContain('The file changed. Find the definition again.')
    expect(doc.text.toString()).toBe('new line\ntarget')
  })

  it('checks a closed target again before using the preview as an editable document', async () => {
    const { commands, answer, client, files, messages } = await openCode(
      { definitionProvider: true },
      'abc',
      { 'b.json': 'before' }
    )
    const acquire = vi.fn(() => null)
    client.project.acquirePeek = acquire
    const result = commands.goToDefinition()
    await answer('textDocument/definition', { uri: uriOf('b.json'), range: range(0, 0, 1) })
    await result
    files['b.json'] = 'updated on disk'
    preview()!.click()
    await settle()
    expect(acquire).not.toHaveBeenCalled()
    expect(preview()).toBeNull()
    expect(messages()).toContain('The file changed. Find the definition again.')
  })

  it('releases a pending preview without opening the target after Escape', async () => {
    const { commands, answer, client, project } = await openCode(
      { definitionProvider: true },
      'abc',
      { 'b.json': 'target' }
    )
    const acquire = vi.fn(() => null)
    client.project.acquirePeek = acquire
    const result = commands.goToDefinition()
    await answer('textDocument/definition', { uri: uriOf('b.json'), range: range(0, 0, 1) })
    await result
    const read = Promise.withResolvers<{ path: string; content: string }>()
    project.loadFile.mockReturnValueOnce(read.promise)
    preview()!.click()
    preview()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    read.resolve({ path: 'b.json', content: 'target' })
    await settle()
    expect(preview()).toBeNull()
    expect(acquire).not.toHaveBeenCalled()
  })

  it('ignores a changed source, cancellation and replies after detach', async () => {
    const { commands, answer, shown, messages } = await openCode(
      { definitionProvider: true },
      'abc'
    )
    const target = { uri: uriOf('main.json'), range: range(0, 0, 1) }
    void commands.goToDefinition()
    shown.insert(0, 'x')
    await answer('textDocument/definition', target)
    expect(preview()).toBeNull()
    void commands.goToDefinition()
    shown.press('Escape')
    await answer('textDocument/definition', target)
    expect(preview()).toBeNull()
    void commands.goToDefinition()
    shown.update({ lspClient: undefined })
    await answer('textDocument/definition', target)
    expect(preview()).toBeNull()
    expect(messages()).toEqual([])
  })

  it('discards a slow file load after another request and closes a superseded chooser', async () => {
    const { commands, answer, project, dialog } = await openCode(
      { definitionProvider: true },
      'abc'
    )
    const here = { uri: uriOf('main.json'), range: range(0, 0, 1) }
    const away = { uri: uriOf('slow.json'), range: range(0, 0, 1) }
    const slow = Promise.withResolvers<{ path: string; content: string }>()
    project.loadFile.mockReturnValueOnce(slow.promise)
    const loading = commands.goToDefinition()
    await answer('textDocument/definition', away)
    await vi.waitFor(() => expect(project.loadFile).toHaveBeenCalled())
    void commands.goToDefinition()
    await answer('textDocument/definition', [here, away])
    expect(dialog()?.kind).toBe('list')
    const latest = commands.goToDefinition()
    expect(dialog()).toBeNull()
    await answer('textDocument/definition', here)
    await latest
    slow.resolve({ path: 'slow.json', content: 'old' })
    await loading
    await vi.waitFor(() => expect(preview()?.textContent).toBe('abc'))
    expect(document.querySelectorAll('[data-peek]')).toHaveLength(1)
  })

  it('peeks on modifier click and never edits read-only definitions', async () => {
    const { answer, shown, project } = await openCode({ definitionProvider: true }, 'abc', {
      'b.json': 'readonly'
    })
    const release = retainReadonlyResourcePath('b.json')
    try {
      shown.editor.view.canvas.dispatchEvent(
        new MouseEvent('mousedown', { ctrlKey: true, metaKey: true, clientX: 150, bubbles: true })
      )
      await settle()
      await answer('textDocument/definition', { uri: uriOf('b.json'), range: range(0, 0, 1) })
      await vi.waitFor(() => expect(preview()?.textContent).toContain('readonly'))
      preview()!.click()
      await settle()
      expect(preview()!.querySelector('textarea')!.readOnly).toBe(true)
      expect(project.openDocument).not.toHaveBeenCalled()
    } finally {
      release()
    }
  })

  it('lets the user choose among several', async () => {
    const { commands, answer, dialog, project, shown } = await openCode(
      { definitionProvider: true },
      'a',
      { 'b.json': 'a\nb\n   xyz' }
    )
    const result = commands.goToDefinition()
    await answer('textDocument/definition', [
      { uri: uriOf('dir/a.json'), range: range(0, 0, 1) },
      { uri: uriOf('b.json'), range: range(2, 3, 4) }
    ])
    const list = dialog()
    if (list?.kind !== 'list') throw new Error('Expected a list')
    expect(list.items).toMatchObject([
      { title: 'a.json', detail: 'dir', location: '1:1' },
      { title: 'b.json', location: '3:4' }
    ])
    await shown.editor.panels.runItem(list.items[1]!)
    await result
    expect(project.openLocation).not.toHaveBeenCalled()
    await vi.waitFor(() => expect(preview()!.textContent).toContain('xyz'))
    openTab()
    expect(project.openLocation).toHaveBeenCalledWith('b.json', { line: 2, character: 3 }, true)
  })

  it('lists references with their lines, and follows them through edits', async () => {
    const { commands, answer, dialog, shown } = await openCode(
      { referencesProvider: true },
      'cow',
      {
        'closed.json': 'first\r\nthe cow'
      }
    )
    void commands.findReferences()
    await answer('textDocument/references', [
      { uri: uriOf('main.json'), range: range(0, 0, 3) },
      { uri: uriOf('closed.json'), range: range(1, 4, 7) }
    ])
    const list = dialog()
    if (list?.kind !== 'list') throw new Error('Expected a list')
    expect(list.items.map(({ description }) => description)).toEqual(['cow', 'the cow'])
    shown.insert(0, 'a\n')
    await shown.editor.panels.runItem(list.items[0]!)
    expect(shown.selection()).toEqual([2])
  })
})

describe('code actions', () => {
  it('puts the preferred one first, resolves it, and applies its edit', async () => {
    const { commands, answer, dialog, shown, server } = await openCode(
      { codeActionProvider: { resolveProvider: true } },
      'abc'
    )
    void commands.showActions()
    await answer('textDocument/codeAction', [
      { title: 'Other', kind: 'refactor' },
      { title: 'Format', kind: 'source.format' },
      { title: 'Fix', kind: 'quickfix', isPreferred: true, data: 1 }
    ])
    const menu = dialog()
    if (menu?.kind !== 'actions') throw new Error('Expected actions')
    expect(menu.actions.map(({ title }) => title)).toEqual(['Fix', 'Other'])
    menu.actions[0]!.run()
    await settle()
    expect(server.last('codeAction/resolve')).toMatchObject({ data: 1 })
    await answer('codeAction/resolve', {
      title: 'Fix',
      edit: { changes: { [uriOf('main.json')]: [{ range: range(0, 0, 1), newText: 'x' }] } }
    })
    expect(shown.text()).toBe('xbc')
  })

  it('stays quiet without any, unless the user asked for fixes', async () => {
    const { commands, answer, dialog } = await openCode({ codeActionProvider: true }, 'abc')
    void commands.showActions()
    await answer('textDocument/codeAction', [])
    expect(dialog()).toBeNull()
    void commands.showActions(true)
    await answer('textDocument/codeAction', null)
    expect(dialog()).toMatchObject({ kind: 'actions', actions: [] })
  })
})

describe('problems', () => {
  it('goes around through them, and lists them as they change', async () => {
    const { commands, dialog, shown, server } = await openCode({}, 'one two')
    const publish = (...items: [number, number, string][]) =>
      server.notify('textDocument/publishDiagnostics', {
        uri: uriOf('main.json'),
        diagnostics: items.map(([from, to, message]) => ({ range: range(0, from, to), message }))
      })
    expect(commands.goToProblem(1)).toBe(false)
    speak.mockClear()
    publish([0, 3, 'First'], [4, 7, 'Second'])
    shown.select(1)
    expect(speak).not.toHaveBeenCalled()
    commands.goToProblem(1)
    expect(speak).toHaveBeenCalledWith('Line 1, column 5, error. Second')
    expect(shown.selection()).toEqual([[4, 7]])
    commands.goToProblem(1)
    expect(shown.selection()).toEqual([[0, 3]])
    commands.showProblems()
    const titles = () => {
      const list = dialog()
      return list?.kind === 'list' ? list.items.map(({ title }) => title) : null
    }
    expect(titles()).toEqual(['First', 'Second'])
    publish([4, 7, 'Second'])
    await vi.waitFor(() => expect(titles()).toEqual(['Second']))
  })
})

it('formats only files that the server can format', async () => {
  const { commands, shown, answer } = await openCode({ documentFormattingProvider: true }, '{ }')
  expect(commands.canFormat).toBe(true)
  const done = commands.format()
  await answer('textDocument/formatting', [{ range: range(0, 1, 2), newText: '' }])
  expect(await done).toBe(true)
  expect(shown.text()).toBe('{}')
  shown.update({ readonly: true })
  expect(commands.canFormat).toBe(false)
})

it('names files like Quick Open does', () => {
  const root = 'file:///project/'
  expect(fileParts('file:///project/a/b/c%20d.json', root)).toEqual({
    name: 'c d.json',
    directory: 'a/b',
    path: 'a/b/c d.json'
  })
  expect(fileParts('file:///one/two/three/four.json', root)).toMatchObject({
    name: 'four.json',
    directory: '…/two/three'
  })
})
