// @vitest-environment jsdom
import { EditorView } from '@codemirror/view'
import { LSPPlugin, type LSPClient } from '@salpland/codemirror-lsp'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createDocumentResource } from '../../resources/editorResources'
import { createIdeLspClient } from '../../lsp/ideLspWorkspace'
import { createCodeMirrorDocumentPort, createCodeMirrorViewStatePort } from '../resourcePorts'
import { createCodeMirrorRuntime } from './codeMirrorRuntime'

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

type SavedView = { textSelection: unknown }

async function pair(client?: LSPClient) {
  const resource = createDocumentResource({
    identity: 'shared-resource',
    initialSource: 'one',
    parse: async source => source
  })
  cleanups.push(() => resource.dispose())
  await resource.flush()
  const port = createCodeMirrorDocumentPort(resource)
  const sessions = [0, 1].map(() => {
    const viewState = {}
    return {
      viewState,
      connectViewState: (read: () => object) => () => void Object.assign(viewState, read())
    }
  })
  const views = sessions.map((session, index) => {
    const root = document.createElement('div')
    document.body.append(root)
    const runtime = createCodeMirrorRuntime({
      input: () => ({
        modelValue: resource.source.value,
        documentKey: `view:${index}`,
        colorMode: 'light',
        ...(client
          ? {
              lspClient: client,
              lspUri: 'file:///pack/BP/shared.json',
              filePath: 'BP/shared.json',
              lspFeatureMode: 'base' as const
            }
          : {})
      }),
      document: () => port,
      viewState: () => createCodeMirrorViewStatePort(session)
    })
    cleanups.push(() => runtime.dispose())
    runtime.mount(root)
    expect(runtime.getSnapshot().error).toBeNull()
    const view = EditorView.findFromDOM(root.querySelector('.cm-editor') as HTMLElement)!
    return { runtime, view, root }
  })
  const update = () => {
    for (const view of views) view.runtime.update()
  }
  const flush = async () => {
    for (const view of views) view.runtime.handle.persistTransientState()
    await resource.flush()
    update()
  }
  return { resource, port, sessions, first: views[0]!, second: views[1]!, update, flush }
}
function type(runtime: { view: EditorView }, text: string, from = runtime.view.state.doc.length) {
  runtime.view.dispatch({
    changes: { from, insert: text },
    selection: { anchor: from + text.length },
    userEvent: 'input.type'
  })
}
function text(view: { view: EditorView }) {
  return view.view.state.doc.toString()
}

// Each view borrows the same resource/history; only selection and scroll belong to a view.
describe('CodeMirror runtimes sharing a canonical document', () => {
  it('admits successive canonical revisions that return to old text before an inbound frame settles', async () => {
    const f = await pair()
    const commit = vi.spyOn(f.resource, 'commitSource')
    type(f.second, '!')
    f.second.runtime.handle.persistTransientState()
    await f.resource.flush()
    f.update()
    expect(text(f.first)).toBe('one!')
    expect(text(f.second)).toBe('one!')
    // The inbound update must be observable before another revision arrives.
    await f.resource.undo()
    f.update()
    expect(f.resource.source.value).toBe('one')
    expect(text(f.first)).toBe('one')
    expect(text(f.second)).toBe('one')
    await f.resource.redo()
    f.update()
    expect(text(f.first)).toBe('one!')
    expect(text(f.second)).toBe('one!')
    await f.flush()
    expect(commit).toHaveBeenCalledOnce()
  })

  it('keeps a new user edit made immediately after an inbound sibling edit', async () => {
    const f = await pair()
    type(f.first, 'A')
    f.first.runtime.handle.persistTransientState()
    await f.resource.flush()
    f.update()
    expect(text(f.second)).toBe('oneA')
    type(f.second, 'B')
    f.second.runtime.handle.persistTransientState()
    await f.resource.flush()
    f.update()
    expect(f.resource.source.value).toBe('oneAB')
    expect(text(f.first)).toBe('oneAB')
    expect(text(f.second)).toBe('oneAB')
  })

  it('keeps separate view typing groups in the single shared undo/redo history', async () => {
    const f = await pair()
    const undo = vi.spyOn(f.resource, 'undo')
    const redo = vi.spyOn(f.resource, 'redo')
    type(f.first, 'A')
    await f.flush()
    // Finish the inbound frame before the next local edit to isolate group identity.
    await f.flush()
    type(f.second, 'B')
    await f.flush()
    await f.flush()
    expect(f.resource.source.value).toBe('oneAB')
    f.second.runtime.handle.undo()
    expect(undo).toHaveBeenCalledOnce()
    expect(await undo.mock.results.at(-1)!.value).toBe(true)
    f.update()
    expect(f.resource.source.value).toBe('oneA')
    await f.flush()
    f.first.runtime.handle.undo()
    expect(undo).toHaveBeenCalledTimes(2)
    expect(await undo.mock.results.at(-1)!.value).toBe(true)
    f.update()
    expect(f.resource.source.value).toBe('one')
    f.first.runtime.handle.redo()
    expect(redo).toHaveBeenCalledOnce()
    expect(await redo.mock.results.at(-1)!.value).toBe(true)
    f.update()
    expect(f.resource.source.value).toBe('oneA')
  })

  it('flushes and disposes one view without closing the shared resource or the surviving view', async () => {
    const f = await pair()
    const dispose = vi.spyOn(f.resource, 'dispose')
    f.first.view.dispatch({ selection: { anchor: 1 } })
    f.second.view.dispatch({ selection: { anchor: 3 } })
    type(f.first, '!')
    f.first.runtime.dispose()
    await f.resource.flush()
    f.second.runtime.update()
    expect(f.first.root.querySelector('.cm-editor')).toBeNull()
    expect(f.second.root.querySelector('.cm-editor')).toBeTruthy()
    expect(text(f.second)).toBe('one!')
    expect(dispose).not.toHaveBeenCalled()
    f.second.runtime.handle.persistTransientState()
    type(f.second, '?')
    f.second.runtime.handle.persistTransientState()
    await f.resource.flush()
    f.second.runtime.update()
    expect(f.resource.source.value).toBe('one!?')
    f.first.runtime.handle.undo()
    expect(f.resource.source.value).toBe('one!?')
    f.second.runtime.handle.undo()
    await f.resource.flush()
    f.second.runtime.update()
    expect(f.resource.source.value).toBe('one!')
    f.second.view.dispatch({ selection: { anchor: 1 } })
    f.second.runtime.dispose()
    const anchors = f.sessions.map(({ viewState }) => (viewState as SavedView).textSelection)
    expect(anchors[0]).not.toEqual(anchors[1])
  })

  it('shares one raw LSP client/URI and lets the canonical owner close it after all views detach', async () => {
    const messages: { method?: string; id?: number }[] = []
    let receive: ((value: string) => void) | undefined
    const transport = {
      subscribe(handler: (value: string) => void) {
        receive = handler
      },
      unsubscribe() {
        receive = undefined
      },
      send(raw: string) {
        const message = JSON.parse(raw) as { method?: string; id?: number }
        messages.push(message)
        if (message.method === 'initialize')
          queueMicrotask(() =>
            receive?.(
              JSON.stringify({
                jsonrpc: '2.0',
                id: message.id,
                result: { capabilities: { textDocumentSync: 2 } }
              })
            )
          )
      }
    }
    const { client, workspace } = createIdeLspClient({
      rootUri: 'file:///pack',
      transport,
      toProjectPath: uri => uri,
      toFileUri: path => path
    })
    cleanups.push(() => client.disconnect())
    await client.initializing
    const errors = vi.spyOn(console, 'error')
    const f = await pair(client)
    await Promise.resolve()
    expect(LSPPlugin.get(f.first.view)?.client).toBe(client)
    expect(LSPPlugin.get(f.second.view)?.client).toBe(client)
    expect(workspace.files).toHaveLength(1)
    expect(workspace.files[0]!.getViews()).toHaveLength(2)
    expect(messages.filter(message => message.method === 'textDocument/didOpen')).toHaveLength(1)
    type(f.first, 'A')
    expect(text(f.second)).toBe('oneA')
    type(f.second, 'B')
    expect(text(f.first)).toBe('oneAB')
    await f.flush()
    await f.flush()
    f.first.runtime.dispose()
    expect(workspace.files[0]!.getViews()).toEqual([f.second.view])
    expect(messages.filter(message => message.method === 'textDocument/didClose')).toHaveLength(0)
    type(f.second, 'C')
    await f.flush()
    expect(f.resource.source.value).toBe('oneABC')
    expect(errors).not.toHaveBeenCalled()
    f.second.runtime.dispose()
    expect(workspace.files[0]!.getViews()).toHaveLength(0)
    expect(messages.filter(message => message.method === 'textDocument/didClose')).toHaveLength(0)
    workspace.dropFile('file:///pack/BP/shared.json')
    await Promise.resolve()
    expect(messages.filter(message => message.method === 'textDocument/didClose')).toHaveLength(1)
  })
})
