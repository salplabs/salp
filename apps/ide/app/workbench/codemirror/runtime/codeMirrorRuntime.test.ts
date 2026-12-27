// @vitest-environment jsdom
import { LSPPlugin } from '@salpland/codemirror-lsp'
import { EditorSelection } from '@codemirror/state'
import { indentUnit } from '@codemirror/language'
import { EditorView } from '@codemirror/view'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { preferenceSnapshot, updatePreference } from '../../../utils/idePreferences'
import { createDocumentResource } from '../../resources/editorResources'
import { createIdeLspClient } from '../../lsp/ideLspWorkspace'
import { createCodeMirrorDocumentPort } from '../resourcePorts'
import { createCodeMirrorRuntime } from './codeMirrorRuntime'
import type { CodeMirrorRuntimeInput } from './types'

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
  vi.restoreAllMocks()
  document.body.replaceChildren()
})

function mount(options: Parameters<typeof createCodeMirrorRuntime>[0]) {
  const root = document.createElement('div')
  document.body.append(root)
  const runtime = createCodeMirrorRuntime(options)
  cleanups.push(() => runtime.dispose())
  runtime.mount(root)
  return { runtime, root, view: EditorView.findFromDOM(root.querySelector('.cm-editor')!)! }
}

describe('framework-neutral CodeMirror runtime', () => {
  it('updates an open editor when its own connection adds or removes a language', async () => {
    async function connect(rootUri: string) {
      let receive: ((message: string) => void) | undefined
      const { client } = createIdeLspClient({
        rootUri,
        transport: {
          subscribe(handler) {
            receive = handler
          },
          unsubscribe() {
            receive = undefined
          },
          send(message) {
            const request = JSON.parse(message)
            if (request.method === 'initialize') {
              queueMicrotask(() =>
                receive?.(
                  JSON.stringify({
                    jsonrpc: '2.0',
                    id: request.id,
                    result: { capabilities: { textDocumentSync: 2 } }
                  })
                )
              )
            }
          }
        },
        toProjectPath: uri => uri.slice(rootUri.length + 1),
        toFileUri: path => `${rootUri}/${path}`
      })
      cleanups.push(() => client.disconnect())
      await client.initializing
      return {
        client,
        notify(languages: unknown[]) {
          receive?.(
            JSON.stringify({ jsonrpc: '2.0', method: 'salp/languages', params: { languages } })
          )
        }
      }
    }

    const first = await connect('file:///first')
    const second = await connect('file:///second')
    const filePath = 'BP/example.notes'
    const editor = mount({
      input: () => ({
        filePath,
        modelValue: 'hello',
        lspClient: first.client,
        lspUri: `file:///first/${filePath}`
      })
    })
    const definition = { id: 'notes', extensions: ['.notes'], lineComment: '#' }
    second.notify([definition])
    expect(LSPPlugin.get(editor.view)).toBeNull()

    first.notify([definition])
    expect(LSPPlugin.get(editor.view)?.client).toBe(first.client)
    expect(editor.view.state.languageDataAt('commentTokens', 0)).toContainEqual({ line: '#' })

    first.notify([{ ...definition, lineComment: '//' }])
    expect(editor.view.state.languageDataAt('commentTokens', 0)).toContainEqual({ line: '//' })
    first.notify([])
    expect(LSPPlugin.get(editor.view)).toBeNull()
    expect(editor.view.state.languageDataAt('commentTokens', 0)).toEqual([])
    editor.view.dispatch({ changes: { from: 5, insert: '!' } })
    first.notify([definition])
    await Promise.resolve()
    expect(LSPPlugin.get(editor.view)?.client).toBe(first.client)
    expect(editor.view.state.doc.toString()).toBe('hello!')
  })

  const open = (identity: string, initialSource: string) => {
    const resource = createDocumentResource({
      identity,
      initialSource,
      parse: async source => source
    })
    cleanups.push(() => resource.dispose())
    return resource
  }

  it('admits immediate semantic undo before a projection frame without losing the return to the original canonical text', async () => {
    const resource = open('undo', 'one')
    await resource.flush()
    const { runtime, view } = mount({
      input: () => ({ modelValue: 'one' }),
      document: () => createCodeMirrorDocumentPort(resource)
    })
    view.dispatch({ changes: { from: 3, insert: '!' }, userEvent: 'input.type' })
    const undo = runtime
      .contextMenuActions()
      .flatMap(group => group.actions)
      .find(action => action.id === 'editor.undo')!
    expect(undo.disabled).toBe(false)
    undo.run()
    await resource.flush()
    runtime.update()
    expect(resource.source.value).toBe('one')
    expect(view.state.doc.toString()).toBe('one')
    expect(runtime.handle.canRedo()).toBe(true)
  })

  async function mountShared(source: string, identity = 'cursor') {
    const resource = open(identity, source)
    await resource.flush()
    const { runtime, view } = mount({
      input: () => ({ modelValue: source }),
      document: () => createCodeMirrorDocumentPort(resource)
    })
    view.focus()
    const move = async (direction: 'undo' | 'redo') => {
      const revision = resource.snapshot().revision
      runtime.handle[direction]()
      // The history move runs in the transaction queue, after this turn.
      await vi.waitFor(() => expect(resource.snapshot().revision).toBeGreaterThan(revision))
      await resource.flush()
      runtime.update()
    }
    const ranges = () => view.state.selection.ranges.map(range => [range.anchor, range.head])
    return { resource, runtime, view, move, ranges }
  }

  it('restores the selection saved before an edit on undo and after it on redo', async () => {
    const { runtime, view, move, ranges } = await mountShared('alpha beta gamma')
    // Select "beta" and type over it, then move away.
    view.dispatch({ selection: { anchor: 6, head: 10 } })
    view.dispatch({
      changes: { from: 6, to: 10, insert: 'X' },
      selection: { anchor: 7 },
      userEvent: 'input.type'
    })
    await runtime.handle.flush()
    view.dispatch({ selection: { anchor: 0 } })

    await move('undo')
    expect(view.state.doc.toString()).toBe('alpha beta gamma')
    expect(ranges()).toEqual([[6, 10]])
    view.dispatch({ selection: { anchor: 0 } })
    await move('redo')
    expect(view.state.doc.toString()).toBe('alpha X gamma')
    expect(ranges()).toEqual([[7, 7]])
  })

  it('restores every cursor of a multi-cursor edit', async () => {
    const { runtime, view, move, ranges } = await mountShared('one two')
    view.dispatch({
      selection: EditorSelection.create([EditorSelection.cursor(0), EditorSelection.cursor(4)])
    })
    view.dispatch(view.state.replaceSelection('-'), { userEvent: 'input.type' })
    await runtime.handle.flush()
    expect(view.state.doc.toString()).toBe('-one -two')
    view.dispatch({ selection: { anchor: 2 } })

    await move('undo')
    expect(view.state.doc.toString()).toBe('one two')
    expect(ranges()).toEqual([
      [0, 0],
      [4, 4]
    ])
    await move('redo')
    expect(ranges()).toEqual([
      [1, 1],
      [6, 6]
    ])
  })

  it('restores the selection from before the first keystroke of a merged typing group', async () => {
    const { runtime, view, move, ranges } = await mountShared('ab')
    view.dispatch({ selection: { anchor: 1 } })
    for (const [index, char] of ['x', 'y', 'z'].entries()) {
      view.dispatch({
        changes: { from: 1 + index, insert: char },
        selection: { anchor: 2 + index },
        userEvent: 'input.type'
      })
      await runtime.handle.flush()
    }
    expect(view.state.doc.toString()).toBe('axyzb')
    view.dispatch({ selection: { anchor: 0 } })

    await move('undo')
    expect(view.state.doc.toString()).toBe('ab')
    expect(ranges()).toEqual([[1, 1]])
    await move('redo')
    expect(ranges()).toEqual([[4, 4]])
  })

  it('places the cursor after the change when the history entry has no saved selection', async () => {
    const { resource, runtime, view, move, ranges } = await mountShared('alpha beta')
    // Edits from form editors and transforms carry no editor selection.
    await resource.commitSource('alpha gamma beta')
    runtime.update()
    view.dispatch({ selection: { anchor: 0 } })

    await move('undo')
    expect(view.state.doc.toString()).toBe('alpha beta')
    expect(ranges()).toEqual([[6, 6]])
    await move('redo')
    expect(ranges()).toEqual([[12, 12]])
  })

  it('restores the selection only in the active view of a shared document on undo', async () => {
    const { resource, runtime, view, move, ranges } = await mountShared('alpha beta')
    const other = mount({
      input: () => ({ modelValue: 'alpha beta' }),
      document: () => createCodeMirrorDocumentPort(resource)
    })
    view.focus()
    view.dispatch({ selection: { anchor: 6, head: 10 } })
    view.dispatch({
      changes: { from: 6, to: 10, insert: 'X' },
      selection: { anchor: 7 },
      userEvent: 'input.type'
    })
    await runtime.handle.flush()
    other.runtime.update()
    expect(other.view.state.doc.toString()).toBe('alpha X')
    other.view.dispatch({ selection: { anchor: 1 } })

    await move('undo')
    other.runtime.update()
    expect(ranges()).toEqual([[6, 10]])
    expect(other.view.state.doc.toString()).toBe('alpha beta')
    expect(other.view.state.selection.main.head).toBe(1)
  })

  it('maps but does not move the cursor of another view on an external change', async () => {
    const { resource, runtime, view } = await mountShared('alpha beta', 'external')
    view.dispatch({ selection: { anchor: 0 } })
    await resource.commitSource('alpha beta!')
    runtime.update()
    expect(view.state.doc.toString()).toBe('alpha beta!')
    expect(view.state.selection.main.head).toBe(0)
  })

  it('keeps standalone typing and its undo stack through configuration updates without a component or framework watcher', () => {
    let input: CodeMirrorRuntimeInput = {
      modelValue: 'hello',
      documentKey: 'one',
      boundToDocumentResource: false,
      colorMode: 'light'
    }
    const { runtime, root, view } = mount({ input: () => input })
    const element = root.querySelector('.cm-editor')
    view.dispatch({ changes: { from: 5, insert: '!' }, userEvent: 'input.type' })
    input = { ...input, readonly: true, colorMode: 'dark', tabSize: 8 }
    runtime.update()
    expect(view.state.doc.toString()).toBe('hello!')
    expect(view.state.readOnly).toBe(true)
    expect(view.state.facet(EditorView.darkTheme)).toBe(true)
    expect(root.querySelector('.cm-editor')).toBe(element)
    expect(view.state.facet(indentUnit)).toBe('\t')
    input = { ...input, readonly: false, indentSpaces: 2 }
    runtime.update()
    expect(view.state.facet(indentUnit)).toBe('  ')
    runtime.handle.undo()
    expect(view.state.doc.toString()).toBe('hello')
  })

  it('flushes pending typing to the original canonical resource before rebinding, then admits external updates and shared undo', async () => {
    const first = open('first', 'one')
    const second = open('second', 'two')
    let resource = first
    let input: CodeMirrorRuntimeInput = { modelValue: 'fallback', documentKey: 'first' }
    const { runtime, view } = mount({
      input: () => input,
      document: () => createCodeMirrorDocumentPort(resource)
    })
    view.dispatch({ changes: { from: 3, insert: '!' }, userEvent: 'input.type' })
    expect(first.source.value).toBe('one')
    resource = second
    input = { ...input, documentKey: 'second' }
    runtime.update()
    await first.flush()
    expect(first.source.value).toBe('one!')
    expect(second.source.value).toBe('two')
    expect(view.state.doc.toString()).toBe('two')
    await second.commitSource('external')
    runtime.update()
    expect(view.state.doc.toString()).toBe('external')
    runtime.handle.undo()
    await second.flush()
    runtime.update()
    expect(view.state.doc.toString()).toBe('two')
  })

  it('restores a document that stayed open, but not the state of one closed and reopened', () => {
    const first = open('first', 'one')
    const second = open('second', 'two')
    let resource = first
    const { runtime, view } = mount({
      input: () => ({ modelValue: '', documentKey: resource.identity }),
      document: () => createCodeMirrorDocumentPort(resource)
    })
    const show = (next: typeof first) => {
      resource = next
      runtime.update()
      return [view.state.doc.toString(), view.state.selection.main.head]
    }
    view.dispatch({ selection: { anchor: 2 } })
    expect(show(second)).toEqual(['two', 0])
    expect(show(first)).toEqual(['one', 2])
    show(second)
    expect(show(open('first', 'one'))).toEqual(['one', 0])
  })

  it('keeps the shown state when its document attaches late or is replaced', () => {
    let resource: ReturnType<typeof open> | undefined
    let documentKey = 'first'
    const { runtime, view } = mount({
      input: () => ({ modelValue: 'one', documentKey, boundToDocumentResource: true }),
      document: () => createCodeMirrorDocumentPort(resource)
    })
    const show = (next: ReturnType<typeof open>) => {
      resource = next
      documentKey = next.identity
      runtime.update()
      return [view.state.doc.toString(), view.state.selection.main.head]
    }
    view.dispatch({ selection: { anchor: 2 } })
    expect(show(open('first', 'one'))).toEqual(['one', 2])

    const replacement = open('first', 'one')
    expect(show(replacement)).toEqual(['one', 2])
    expect(show(open('second', 'two'))).toEqual(['two', 0])
    expect(show(replacement)).toEqual(['one', 2])
  })

  it('drops file chrome when a file editor becomes standalone', () => {
    const resource = open('file', '{ "a": 1 }')
    let input: CodeMirrorRuntimeInput = {
      modelValue: '{ "a": 1 }',
      documentKey: 'file',
      filePath: 'BP/entities/a.json',
      boundToDocumentResource: true
    }
    const { runtime, root } = mount({
      input: () => input,
      document: () => createCodeMirrorDocumentPort(resource)
    })
    expect(root.querySelector('.cm-salp-sticky')).not.toBeNull()
    input = { ...input, boundToDocumentResource: false }
    runtime.update()
    expect(root.querySelector('.cm-salp-sticky')).toBeNull()
  })

  it.each([0, 3])('places the cursor after CRLF clipboard text pasted at %s', async anchor => {
    const { runtime, view } = mount({
      input: () => ({ modelValue: 'end', boundToDocumentResource: false })
    })
    view.dispatch({ selection: { anchor } })
    vi.stubGlobal('navigator', { clipboard: { readText: async () => 'a\r\nb' } })
    try {
      expect(await runtime.handle.pasteClipboard()).toBe(true)
      expect(view.state.doc.toString()).toBe(anchor ? 'enda\nb' : 'a\nbend')
      expect(view.state.selection.main.head).toBe(anchor + 3)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('flushes once on disposal and leaves all retained capabilities inert', async () => {
    const resource = open('owned', 'one')
    const commit = vi.spyOn(resource, 'commitSource')
    const { runtime, view, root } = mount({
      input: () => ({ modelValue: 'one' }),
      document: () => createCodeMirrorDocumentPort(resource)
    })
    const publish = vi.fn()
    runtime.subscribe(publish)
    view.dispatch({ changes: { from: 3, insert: '!' }, userEvent: 'input.type' })
    runtime.dispose()
    await resource.flush()
    expect(resource.source.value).toBe('one!')
    expect(root.querySelector('.cm-editor')).toBeNull()
    const notifications = publish.mock.calls.length
    runtime.dispose()
    runtime.update()
    runtime.handle.undo()
    runtime.handle.redo()
    runtime.handle.markClean()
    runtime.handle.focusEditor()
    runtime.handle.revealPosition()
    await runtime.handle.flush()
    expect(await runtime.handle.pasteClipboard()).toBe(false)
    expect(runtime.handle.canUndo()).toBe(false)
    expect(runtime.handle.isDirty()).toBe(false)
    expect(resource.dirty.value).toBe(true)
    expect(commit).toHaveBeenCalledOnce()
    expect(publish).toHaveBeenCalledTimes(notifications)
  })
})

it('applies current display preferences when restoring a cached document', () => {
  const previous = preferenceSnapshot().editorWordWrap
  cleanups.push(() => updatePreference('editorWordWrap', previous))
  updatePreference('editorWordWrap', true)
  let input: CodeMirrorRuntimeInput = {
    modelValue: 'one',
    documentKey: 'one',
    boundToDocumentResource: false
  }
  const { runtime, view } = mount({ input: () => input })
  expect(view.contentDOM.classList.contains('cm-lineWrapping')).toBe(true)
  view.dispatch({ selection: { anchor: 1, head: 2 } })
  input = { ...input, modelValue: 'two', documentKey: 'two' }
  runtime.update()
  updatePreference('editorWordWrap', false)
  expect(view.contentDOM.classList.contains('cm-lineWrapping')).toBe(false)
  input = { ...input, modelValue: 'one', documentKey: 'one' }
  runtime.update()
  expect(view.state.doc.toString()).toBe('one')
  expect(view.state.selection.main.from).toBe(1)
  expect(view.state.selection.main.to).toBe(2)
  expect(view.contentDOM.classList.contains('cm-lineWrapping')).toBe(false)
})

it('updates word wrapping when an input switches between single and multiple lines', () => {
  const previous = preferenceSnapshot().editorWordWrap
  cleanups.push(() => updatePreference('editorWordWrap', previous))
  updatePreference('editorWordWrap', true)
  let input: CodeMirrorRuntimeInput = {
    modelValue: 'one',
    boundToDocumentResource: false,
    singleLine: true
  }
  const { runtime, view } = mount({ input: () => input })
  expect(view.contentDOM.classList.contains('cm-lineWrapping')).toBe(false)
  input = { ...input, singleLine: false }
  runtime.update()
  expect(view.contentDOM.classList.contains('cm-lineWrapping')).toBe(true)
  input = { ...input, singleLine: true }
  runtime.update()
  expect(view.contentDOM.classList.contains('cm-lineWrapping')).toBe(false)
})
