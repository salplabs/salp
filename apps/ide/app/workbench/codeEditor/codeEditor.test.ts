// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { closeEditors, connectProject, openEditor, uriOf } from '../../../test/codeEditor'
import { setKeybindOverride } from '~/shell/actions/keybinds'
import { resetPreference, updatePreference } from '~/settings/idePreferences'
import { useIdeWorkspace } from '~/workbench/editor/useIdeWorkspace'
import { createDocumentResource } from '~/workbench/resources/documentResource'
import { EditorResourceRegistry } from '~/workbench/resources/editorResourceStore'
import { commitDocumentTransaction } from '~/workbench/resources/resourceCollection'
import { textureCardMarkdown, texturePreview, textureReferenceAt } from './texturePreview'

const drawWithGpu = vi.hoisted(() => vi.fn())
vi.mock('@salplabs/pegea/gpu', () => ({ connectGpu: vi.fn(), drawWithGpu }))

afterEach(() => {
  closeEditors()
  vi.restoreAllMocks()
  drawWithGpu.mockReset()
})

function openFile(path: string, content: string) {
  const documents = useIdeWorkspace()
  documents.open({ path, content, preview: false })
  return documents.getResource(path)!
}

describe('a text without a file', () => {
  it('reports what the user types, and takes in new text without reporting it', () => {
    const onModelValue = vi.fn()
    const { insert, update, text, press } = openEditor({ modelValue: 'a\r\nb' }, { onModelValue })
    expect(text()).toBe('a\nb')
    insert(3, 'c')
    expect(onModelValue.mock.calls).toEqual([['a\nbc']])
    update({ modelValue: 'a\nbcd' })
    expect(text()).toBe('a\nbcd')
    expect(onModelValue).toHaveBeenCalledOnce()
    press('z', { ctrlKey: true })
    expect(text()).toBe('a\nbd')
  })

  it('starts over with another key, and keeps the editor otherwise', () => {
    const shown = openEditor({ modelValue: 'one', documentKey: 'one' })
    const { editor } = shown
    shown.update({ fontSize: 20 })
    expect(shown.editor).toBe(editor)
    shown.update({ modelValue: 'two', documentKey: 'two' })
    expect(shown.editor).not.toBe(editor)
    expect(shown.text()).toBe('two')
  })

  it('shows every document in the same view, and tells the last one nothing more', () => {
    const shown = openEditor({ modelValue: 'one', documentKey: 'one' })
    const { editor, host, parent } = shown
    const lastHandle = host.handle
    host.close()
    shown.update({ modelValue: 'two', documentKey: 'two' })
    host.mount(parent)
    expect(shown.editor.view).toBe(editor.view)
    expect(parent.querySelectorAll('.pegea')).toHaveLength(1)
    lastHandle.selectAll()
    expect(shown.selection()).toEqual([0])
    host.handle.selectAll()
    expect(shown.selection()).toEqual([[0, 3]])
  })

  it('tells why it could not open instead of failing', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const { host, update } = openEditor({
      modelValue: 'text',
      documentKey: 'broken',
      features: [
        () => {
          throw new Error('Broken feature')
        }
      ]
    })
    expect(host.getSnapshot().error).toBe('Broken feature')
    update({ features: [], documentKey: 'fixed' })
    expect(host.getSnapshot().error).toBeNull()
    expect(host.editor).not.toBeNull()
  })
})

describe('a file in several editors', () => {
  it('undoes the edits of all in one order, and leaves the caret of the others alone', () => {
    const resource = openFile('shared.txt', 'text')
    const options = { document: () => resource }
    const first = openEditor({}, options)
    const second = openEditor({}, options)
    first.select(1)
    second.select(4)
    first.insert(0, 'A')
    expect(second.text()).toBe('Atext')
    expect(second.selection()).toEqual([5])
    second.insert(5, 'B')
    first.press('z', { ctrlKey: true })
    expect(second.text()).toBe('Atext')
    second.press('z', { ctrlKey: true })
    expect(first.text()).toBe('text')
    expect(resource.source.value).toBe('text')
  })

  it('goes on after one of them closes', async () => {
    const resource = openFile('surviving.txt', 'text')
    const first = openEditor({}, { document: () => resource })
    const second = openEditor({}, { document: () => resource })
    first.host.dispose()
    second.insert(0, 'a ')
    await resource.flush()
    expect(resource.source.value).toBe('a text')
  })

  it('selects every range again that an edit started from', () => {
    const resource = openFile('ranges.txt', 'a a a')
    const { press, editor, selection, text } = openEditor({}, { document: () => resource })
    editor.model.select({
      ranges: [
        { anchor: 0, head: 1 },
        { anchor: 2, head: 3 }
      ],
      main: 1
    })
    press('Backspace')
    expect(text()).toBe('  a')
    press('z', { ctrlKey: true })
    expect(selection()).toEqual([
      [0, 1],
      [2, 3]
    ])
  })
})

describe('the place of the user', () => {
  it('waits for a file that is still loading', async () => {
    let load = (_: string) => {}
    const resource = createDocumentResource({
      identity: 'late.txt',
      initialRead: () => new Promise<string>(resolve => (load = resolve))
    })
    const kept = { textSelection: { ranges: [{ anchor: 2, head: 4 }], main: 0 } }
    let read = () => ({})
    const viewState = () => ({
      saved: () => kept,
      connect: (reader: () => object) => {
        read = reader
        return () => {}
      }
    })
    const shown = openEditor({}, { document: () => resource, viewState })
    expect(shown.selection()).toEqual([0])
    // Closing it now must not forget the place.
    expect(read()).toBe(kept)
    load('loaded')
    await resource.flush()
    shown.host.update()
    expect(shown.text()).toBe('loaded')
    expect(shown.selection()).toEqual([[2, 4]])
    closeEditors()
    resource.dispose()
  })

  it('follows an undo that had to wait for another file, but only where the user works', async () => {
    const store = new EditorResourceRegistry()
    const create = (path: string, initialSource: string) =>
      store.acquire(`document:text:${path}`, () =>
        createDocumentResource({
          identity: path,
          file: { path },
          initialSource
        })
      ).resource
    const [a, b] = [create('a', 'one two'), create('b', 'x')]
    await Promise.all([a.flush(), b.flush()])
    const active = openEditor({}, { document: () => a })
    const other = openEditor({}, { document: () => a })
    active.editor.view.content.focus()
    await commitDocumentTransaction(
      [
        { resource: a, source: 'one 2' },
        { resource: b, source: 'y' }
      ],
      store.transactions.create()
    )
    active.select(0)
    other.select(0)
    expect(await a.undo()).toBe(true)
    active.host.update()
    other.host.update()
    expect([a.source.value, b.source.value]).toEqual(['one two', 'x'])
    expect(active.selection()).not.toEqual([0])
    expect(other.selection()).toEqual([0])
    // The place of an undo is shown once.
    active.select(1)
    active.host.update()
    expect(active.selection()).toEqual([1])
    closeEditors()
    store.clear()
  })

  it('comes back when a tab opens again, unless the text became too short', () => {
    const resource = openFile('place.txt', 'line\n'.repeat(200))
    let saved = {}
    const viewState = () => ({
      saved: () => saved,
      connect: (read: () => object) => () => void (saved = read())
    })
    const first = openEditor({}, { document: () => resource, viewState })
    first.select(12)
    first.editor.view.scrollToLine(50, 3)
    first.host.dispose()

    const second = openEditor({}, { document: () => resource, viewState })
    expect(second.selection()).toEqual([12])
    expect(second.editor.view.scrollPosition).toEqual({ line: 50, offset: 3 })
    second.host.dispose()

    const other = openFile('short.txt', 'line')
    expect(openEditor({}, { document: () => other, viewState }).selection()).toEqual([0])
  })

  it('is reported once per frame, counted from one', () => {
    const onCursor = vi.fn()
    const { select, editor } = openEditor({ modelValue: 'ab\ncd' }, { onCursor })
    editor.view.flush()
    onCursor.mockClear()
    select(1)
    select(4)
    editor.view.flush()
    editor.view.flush()
    expect(onCursor.mock.calls).toEqual([[{ line: 2, column: 2 }]])
  })

  it('goes to a line and column within the text', () => {
    const { host, selection, editor } = openEditor({ modelValue: 'ab\ncd' })
    host.handle.revealPosition(2, 2)
    expect(selection()).toEqual([4])
    host.handle.revealPosition(90, 90)
    expect(selection()).toEqual([5])
    // Whoever opened the file decides about the focus.
    expect(editor.view.hasFocus).toBe(false)
    host.handle.focusEditor()
    expect(editor.view.hasFocus).toBe(true)
  })
})

it('cannot be edited while it is read-only', () => {
  const { press, text, update, host } = openEditor({ modelValue: 'text', readonly: true })
  press('Backspace')
  press('k', { ctrlKey: true, shiftKey: true })
  expect(text()).toBe('text')
  expect(host.handle.canPasteClipboard()).toBe(false)
  expect(host.handle.canUndo()).toBe(false)
  update({ readonly: false })
  press('k', { ctrlKey: true, shiftKey: true })
  expect(text()).toBe('')
})

it('follows the preferences of the user while it is open', () => {
  const { editor } = openEditor({ modelValue: 'a' })
  const numbers = () => {
    editor.view.flush()
    return editor.view.dom.querySelectorAll('.pegea-line-numbers').length
  }
  expect(numbers()).toBe(1)
  updatePreference('editorLineNumbers', false)
  expect(numbers()).toBe(0)
  resetPreference('editorLineNumbers')
  expect(numbers()).toBe(1)
})

describe('keys', () => {
  it('comments lines in the way of the language, also with the key of other layouts', () => {
    const code = openEditor({ modelValue: 'say hi', language: 'mcfunction' })
    expect(code.press('/', { ctrlKey: true })).toBe(true)
    expect(code.text()).toBe('# say hi')
    code.press('#', { ctrlKey: true })
    expect(code.text()).toBe('say hi')
  })

  it('uses what the user recorded in place of the defaults, in open editors as well', () => {
    const { press, text } = openEditor({ modelValue: 'say', language: 'mcfunction' })
    setKeybindOverride('editor.toggleComment', [{ key: 'y', primary: true }])
    try {
      press('/', { ctrlKey: true })
      expect(text()).toBe('say')
      press('y', { ctrlKey: true })
      expect(text()).toBe('# say')
    } finally {
      setKeybindOverride('editor.toggleComment', null)
    }
    press('/', { ctrlKey: true })
    expect(text()).toBe('say')
  })

  it('leaves the keys of Go Back and Go Forward to the application', () => {
    const { press, select, selection } = openEditor({ modelValue: 'oneTwo three' })
    select(3)
    expect(press('ArrowLeft', { ctrlKey: true, altKey: true })).toBe(false)
    expect(press('ArrowRight', { ctrlKey: true, altKey: true })).toBe(false)
    expect(selection()).toEqual([3])
  })

  it('formats with a key that would type a character otherwise', () => {
    const { press, editor } = openEditor({ modelValue: 'a' })
    const format = vi.spyOn(editor, 'format').mockResolvedValue(true)
    expect(press('F', { altKey: true, shiftKey: true })).toBe(true)
    expect(format).toHaveBeenCalledOnce()
  })

  it('searches, goes on without the panel, and closes it before anything else', () => {
    const shown = openEditor({ modelValue: 'ab ab ab' })
    shown.select(0, 2)
    shown.press('f', { ctrlKey: true })
    expect(shown.panels?.search).toMatchObject({ query: { text: 'ab' }, status: '1 of 3' })
    shown.press('Escape')
    expect(shown.panels?.search).toBeNull()
    shown.press('F3')
    expect(shown.selection()).toEqual([[3, 5]])
    shown.press('F3', { shiftKey: true })
    shown.press('F3', { shiftKey: true })
    expect(shown.selection()).toEqual([[6, 8]])
  })
})

describe('the menu', () => {
  const actionsOf = (shown: ReturnType<typeof openEditor>) =>
    new Map(shown.host.contextMenuActions().flatMap(({ actions }) => actions.map(a => [a.id, a])))

  it('offers only what is possible', async () => {
    const shown = openEditor({ modelValue: 'text' })
    expect(actionsOf(shown).get('editor.copy')?.disabled).toBe(true)
    expect(actionsOf(shown).get('editor.renameSymbol')?.disabled).toBe(true)
    shown.select(0, 4)
    expect(actionsOf(shown).get('editor.copy')?.disabled).toBe(false)
    expect(actionsOf(shown).get('editor.cut')?.disabled).toBe(false)

    const { client } = await connectProject({ renameProvider: true })
    shown.update({ lspClient: client, lspUri: uriOf('a.json'), filePath: 'a.json' })
    expect(actionsOf(shown).get('editor.renameSymbol')?.disabled).toBe(false)
    shown.update({ readonly: true })
    expect(actionsOf(shown).get('editor.renameSymbol')?.disabled).toBe(true)
    expect(actionsOf(shown).get('editor.cut')?.disabled).toBe(true)
  })

  it('has the actions of features, as long as they run', () => {
    const run = vi.fn()
    const shown = openEditor({
      features: [
        ({ menus }) => {
          const menu = () => ({ id: 'own', actions: [{ id: 'own.run', title: '', icon: '', run }] })
          menus.add(menu)
          return () => menus.delete(menu)
        }
      ]
    })
    actionsOf(shown).get('own.run')!.run()
    expect(run).toHaveBeenCalledOnce()
    shown.update({ features: [] })
    expect(actionsOf(shown).has('own.run')).toBe(false)
  })
})

describe('texture previews', () => {
  it('finds paths of textures inside of strings only', () => {
    const line = '  "texture": "textures/blocks/stone",'
    const from = line.indexOf('textures/')
    expect(textureReferenceAt(line, from + 3)).toEqual({
      value: 'textures/blocks/stone',
      from,
      to: from + 21
    })
    expect(textureReferenceAt(line, 5)).toBeNull()
    expect(textureReferenceAt(line, line.length)).toBeNull()
    expect(textureReferenceAt('textures/blocks/stone', 3)).toBeNull()
  })

  it('explains one with its image, name and size', async () => {
    const resolve = vi.fn(async (path: string) => (path.endsWith('stone') ? 'blob:stone' : null))
    const { editor } = openEditor({
      modelValue: '{"a": "textures/stone", "b": "textures/none"}',
      features: [texturePreview(resolve)]
    })
    const [explain] = editor.hovers
    const found = await explain!(10)
    expect(found).toMatchObject({ from: 7, to: 21 })
    expect(found!.media!.querySelector('img')!.src).toBe('blob:stone')
    expect(await explain!(34)).toBeNull()
    expect(textureCardMarkdown('textures/stone', '16 × 16 px')).toContain('**`stone`**')
  })
})

describe('the GPU', () => {
  afterEach(() => resetPreference('editorGpuRendering'))

  it('draws files, but not fields, for as long as the user wants', () => {
    const stop = vi.fn()
    drawWithGpu.mockReturnValue(stop)
    openEditor({ isField: true })
    expect(drawWithGpu).not.toHaveBeenCalled()
    const { editor, host } = openEditor()
    expect(drawWithGpu.mock.calls).toEqual([[editor.view]])
    updatePreference('editorGpuRendering', false)
    expect(stop).toHaveBeenCalledOnce()
    openEditor()
    expect(drawWithGpu).toHaveBeenCalledOnce()
    host.dispose()
    updatePreference('editorGpuRendering', true)
    // Only the editor that is still open.
    expect(drawWithGpu).toHaveBeenCalledTimes(2)
  })
})

it('wraps fields whatever the preference for files is', () => {
  expect(openEditor({ isField: true }).editor.view.options.wraps).toBe(true)
  expect(openEditor().editor.view.options.wraps).toBe(false)
})

it('enables reading before focus and keeps the GPU preference for later', () => {
  const stop = vi.fn()
  drawWithGpu.mockReturnValue(stop)
  try {
    updatePreference('editorScreenReader', true)
    openEditor()
    openEditor()
    expect(drawWithGpu).not.toHaveBeenCalled()
    updatePreference('editorScreenReader', false)
    expect(drawWithGpu).toHaveBeenCalledTimes(2)
    updatePreference('editorScreenReader', true)
    expect(stop).toHaveBeenCalledTimes(2)
  } finally {
    resetPreference('editorScreenReader')
  }
})

it('runs the insert-line shortcuts with no asynchronous load', () => {
  const shown = openEditor({ modelValue: 'one' })
  shown.press('Enter', { ctrlKey: true })
  expect(shown.text()).toBe('one\n')
  shown.select(0)
  shown.press('Enter', { ctrlKey: true, shiftKey: true })
  expect(shown.text()).toBe('\none\n')
})

it('restores nested folds only for the same live tab and text', () => {
  const resource = openFile('fold.json', '{\n[\n1\n]\n}')
  const tab = { saved: () => ({}), connect: () => () => {} }
  const options = { document: () => resource, viewState: () => tab }
  const first = openEditor({}, options)
  first.editor.view.fold(1, 1)
  first.editor.view.fold(0, 3)
  first.host.dispose()
  const second = openEditor({}, options)
  expect(second.editor.view.layout.hiddenBelow(0)).toBe(3)
  second.editor.view.toggleFold(0)
  expect(second.editor.view.layout.hiddenBelow(1)).toBe(1)
  second.host.dispose()
  const other = openEditor({}, { document: () => resource })
  other.insert(0, ' ')
  expect(openEditor({}, options).editor.view.layout.isFolded).toBe(false)
})

it('colors an already open file on local discovery and keeps its edits without a server', async () => {
  const { setEditorLanguages } = await import('~/extensions/languages')
  const { editor, insert, text, press } = openEditor({
    filePath: 'sky.glsl',
    modelValue: 'uniform vec3 sky;'
  })
  insert(0, ' ')
  try {
    setEditorLanguages([
      {
        id: 'shader',
        extensions: ['.glsl'],
        lexer: { keywords: 'uniform', types: 'vec3', brackets: '{}' }
      }
    ])
    editor.view.flush()
    expect(editor.document.language.name).toBe('shader')
    expect(editor.view.rows.all[0]?.element.outerHTML).toContain('keyword')
    press('z', { ctrlKey: true })
    expect(text()).toBe('uniform vec3 sky;')
  } finally {
    setEditorLanguages([])
  }
  expect(editor.document.language.name).toBe('Plain text')
})

it('reserves software keyboard space only for files on touch screens', () => {
  const input = { modelValue: 'text\n'.repeat(100) }
  const { view } = openEditor(input).editor
  view.flush()
  expect(view.vertical.elementSize).toBe(view.layout.height)
  const media = window.matchMedia
  vi.spyOn(window, 'matchMedia').mockImplementation(query => ({
    ...media(query),
    matches: query === '(pointer: coarse)'
  }))
  const touch = openEditor(input).editor.view
  touch.flush()
  expect(touch.vertical.elementSize).toBe(touch.layout.height + touch.height - touch.lineHeight)
  expect(openEditor({ isField: true }).editor.view.options.scrollBeyondLastLine).toBe(false)
})

it('keeps unsaved text, history and selection when the host reuses its view', () => {
  const first = openFile('first.txt', 'abc')
  const second = openFile('second.txt', 'other')
  let resource = first
  const states = new Map<string, object>()
  const shown = openEditor(
    {},
    {
      document: () => resource,
      viewState: () => {
        const { path } = resource
        return {
          saved: () => states.get(path) ?? {},
          connect: read => () => void states.set(path, read())
        }
      }
    }
  )
  const { view } = shown.editor
  shown.insert(3, '!')
  shown.select(2)
  shown.host.close()
  resource = second
  shown.host.mount(shown.parent)
  expect(shown.editor.view).toBe(view)
  expect(shown.text()).toBe('other')
  resource = first
  shown.host.update()
  expect(shown.text()).toBe('abc!')
  expect(shown.selection()).toEqual([2])
  shown.editor.undo()
  expect(shown.text()).toBe('abc')
})

it('keeps the language document open across changes of feature mode', async () => {
  const { client, server } = await connectProject()
  const shown = openEditor({
    modelValue: '{}',
    filePath: 'a.json',
    lspClient: client,
    lspUri: uriOf('a.json')
  })
  const file = shown.editor.file
  expect(file).toBeTruthy()
  shown.update({ lspFeatureMode: 'base' })
  expect(shown.editor.features).toBeNull()
  expect(client.documents.get(uriOf('a.json'))).toBe(file)
  shown.update({ lspFeatureMode: 'interactive' })
  expect(shown.editor.file).toBe(file)
  expect(server.methods().filter(method => method === 'textDocument/didOpen')).toHaveLength(1)
  expect(server.methods()).not.toContain('textDocument/didClose')
  shown.host.close()
  expect(client.documents.get(uriOf('a.json'))).toBeUndefined()
})
