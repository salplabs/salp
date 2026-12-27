// @vitest-environment jsdom

import { EditorState } from '@codemirror/state'
import { diagnosticCount, forEachDiagnostic } from '@codemirror/lint'
import { EditorView } from '@codemirror/view'
import {
  LSPClient,
  LSPPlugin,
  Workspace,
  serverDiagnostics,
  serverDiagnosticsAt,
  type WorkspaceFile
} from '@salpland/codemirror-lsp'
import type { Diagnostic, PublishDiagnosticsParams } from 'vscode-languageserver-protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'

const uri = 'file:///project/test.json'
const diagnostic: Diagnostic = {
  range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } },
  severity: 2,
  source: 'salp',
  code: 'invalid-value',
  message: 'Invalid value',
  data: { fix: 'replace-value' }
}

// Retain headless documents and allow a second view, as the IDE does when
// switching tabs and editor modes. Keep the fixture independent of the UI.
class RetainedWorkspace extends Workspace {
  files: (WorkspaceFile & { views: EditorView[] })[] = []
  openFile(uri: string, languageId: string, view: EditorView) {
    let file = this.getFile(uri) as (WorkspaceFile & { views: EditorView[] }) | null
    if (!file) {
      file = {
        uri,
        languageId,
        version: 0,
        doc: view.state.doc,
        views: [],
        getView() {
          return this.views[0] ?? null
        },
        getViews() {
          return this.views
        }
      }
      this.trackFile(file)
      this.client.didOpen(file)
    }
    file.views.push(view)
  }

  closeFile(uri: string, view: EditorView) {
    const file = this.getFile(uri) as (WorkspaceFile & { views: EditorView[] }) | null
    if (file) file.views = file.views.filter(other => other !== view)
  }

  syncFiles() {
    return this.files.flatMap(file => {
      const view = file.getView()
      const plugin = view && LSPPlugin.get(view)
      if (!plugin || plugin.unsyncedChanges.empty) return []
      const update = { file, changes: plugin.unsyncedChanges, prevDoc: file.doc }
      file.doc = plugin.view.state.doc
      file.version++
      plugin.clear()
      return [update]
    })
  }
}

const views = new Set<EditorView>()
const clients = new Set<LSPClient>()
afterEach(() => {
  for (const view of views) view.destroy()
  for (const client of clients) client.disconnect()
  views.clear()
  clients.clear()
  vi.useRealTimers()
})

async function setup(options: Parameters<typeof serverDiagnostics>[0] = {}) {
  const client = new LSPClient({
    workspace: client => new RetainedWorkspace(client),
    extensions: [serverDiagnostics(options)]
  })
  clients.add(client)
  const subscribers = new Set<(value: string) => void>()
  const receive = (message: unknown) => {
    for (const handler of subscribers) handler(JSON.stringify(message))
  }
  const transport = {
    subscribe(handler: (value: string) => void) {
      subscribers.add(handler)
    },
    unsubscribe(handler: (value: string) => void) {
      subscribers.delete(handler)
    },
    send(message: string) {
      const payload = JSON.parse(message)
      if (payload.method === 'initialize') {
        queueMicrotask(() =>
          receive({
            jsonrpc: '2.0',
            id: payload.id,
            result: { capabilities: { textDocumentSync: 2 } }
          })
        )
      }
    }
  }
  client.connect(transport)
  await client.initializing
  return {
    client,
    transport,
    view(doc = 'bad', fileUri = uri) {
      const view = new EditorView({
        state: EditorState.create({
          doc,
          extensions: client.plugin(fileUri, 'json')
        })
      })
      views.add(view)
      return view
    },
    publish(params: Partial<PublishDiagnosticsParams> = {}) {
      receive({
        jsonrpc: '2.0',
        method: 'textDocument/publishDiagnostics',
        params: { uri, version: 0, diagnostics: [diagnostic], ...params }
      })
    }
  }
}

function ranges(view: EditorView) {
  const found: { from: number; to: number; message: string }[] = []
  forEachDiagnostic(view.state, (item, from, to) => found.push({ from, to, message: item.message }))
  return found
}

describe('LSP diagnostics lifecycle', () => {
  it('keeps code-action ranges aligned with markers before and after synchronization', async () => {
    const session = await setup()
    const view = session.view('ok\nbad')
    const original = {
      ...diagnostic,
      range: { start: { line: 1, character: 0 }, end: { line: 1, character: 3 } }
    }
    session.publish({ diagnostics: [original] })
    view.dispatch({ changes: { from: 0, insert: 'line\n' } })

    for (let synced = 0; synced < 2; synced++) {
      expect(ranges(view)).toEqual([{ from: 8, to: 11, message: 'Invalid value' }])
      expect(serverDiagnosticsAt(view, 8, 11)).toEqual([
        {
          ...original,
          range: { start: { line: 2, character: 0 }, end: { line: 2, character: 3 } }
        }
      ])
      expect(serverDiagnosticsAt(view, 0, 3)).toEqual([])
      session.client.sync()
    }
    expect(original.range.start.line).toBe(1)
  })

  it('preserves newline diagnostic spans when lint renders a point widget', async () => {
    const session = await setup()
    const view = session.view('ok\n\nbad')
    session.publish({
      diagnostics: [
        {
          ...diagnostic,
          range: { start: { line: 1, character: 0 }, end: { line: 2, character: 0 } }
        }
      ]
    })
    view.dispatch({ changes: { from: 0, insert: 'prefix\n' } })
    session.client.sync()

    expect(ranges(view)[0]).toMatchObject({ from: 10, to: 10 })
    expect(serverDiagnosticsAt(view, 10, 11)[0]?.range).toEqual({
      start: { line: 2, character: 0 },
      end: { line: 3, character: 0 }
    })
  })

  it('does not offer actions for deleted diagnostic text', async () => {
    const session = await setup()
    const view = session.view('bad value')
    session.publish()
    view.dispatch({ changes: { from: 0, to: 3 } })
    expect(serverDiagnosticsAt(view, 0, 0)).toEqual([])
  })

  it('ignores out-of-order results before caching or replaying to another view', async () => {
    const session = await setup()
    const first = session.view()
    first.dispatch({ changes: { from: 3, insert: '!' } })
    session.client.sync()
    session.publish({ version: 1, diagnostics: [{ ...diagnostic, message: 'Current' }] })
    session.publish({ version: 0, diagnostics: [{ ...diagnostic, message: 'Obsolete' }] })
    const second = session.view('bad!')
    await Promise.resolve()

    expect(ranges(first)[0]?.message).toBe('Current')
    expect(ranges(second)[0]?.message).toBe('Current')
    session.publish({ version: 0, diagnostics: [] })
    expect(diagnosticCount(first.state)).toBe(1)
    session.publish({ version: 1, diagnostics: [] })
    expect(diagnosticCount(first.state)).toBe(0)
    expect(serverDiagnosticsAt(second, 0, 3)).toEqual([])
  })

  it.each([0, undefined])(
    'does not replay receipt-version %s diagnostics after a newer sync',
    async version => {
      const session = await setup()
      const first = session.view()
      session.publish({ version })
      first.dispatch({ changes: { from: 3, insert: '!' } })
      session.client.sync()
      const second = session.view('bad!')
      await Promise.resolve()

      expect(diagnosticCount(second.state)).toBe(0)
    }
  )

  it('does not replay across a closed file identity or a reconnected server', async () => {
    const session = await setup()
    const first = session.view()
    session.publish()
    first.destroy()
    views.delete(first)
    session.client.workspace.files = []
    const reopened = session.view()
    await Promise.resolve()
    expect(diagnosticCount(reopened.state)).toBe(0)

    session.publish()
    session.client.connect(session.transport)
    await session.client.initializing
    expect(serverDiagnosticsAt(reopened, 0, 3)).toEqual([])
    const afterReconnect = session.view()
    await Promise.resolve()
    expect(diagnosticCount(afterReconnect.state)).toBe(0)
  })

  it('ignores notifications for documents that are not open', async () => {
    const session = await setup()
    session.publish()
    const view = session.view()
    await Promise.resolve()
    expect(diagnosticCount(view.state)).toBe(0)
  })

  it('clips long character offsets and skips invalid ranges without losing valid diagnostics', async () => {
    const session = await setup()
    const view = session.view()
    session.publish({
      diagnostics: [
        {
          ...diagnostic,
          range: { start: { line: 5, character: 0 }, end: { line: 5, character: 2 } }
        },
        {
          ...diagnostic,
          range: { start: { line: 0, character: 2 }, end: { line: 0, character: 1 } }
        },
        {
          ...diagnostic,
          range: { start: { line: -1, character: 0 }, end: { line: 0, character: 1 } }
        },
        {
          ...diagnostic,
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 999 } }
        }
      ]
    })
    expect(ranges(view)).toEqual([{ from: 0, to: 3, message: 'Invalid value' }])
    expect(serverDiagnosticsAt(view, 0, 3)).toHaveLength(1)
  })

  it('does not include an adjacent nonempty diagnostic in a selection', async () => {
    const session = await setup()
    const view = session.view('bad value')
    session.publish()
    expect(serverDiagnosticsAt(view, 3, 9)).toEqual([])
    expect(serverDiagnosticsAt(view, 3, 3)).toHaveLength(1)
  })
})

describe('LSP background synchronization', () => {
  it('debounces a burst once per client, including edits in multiple views', async () => {
    vi.useFakeTimers()
    const session = await setup()
    const first = session.view()
    const second = session.view('bad', 'file:///project/other.json')
    const sync = vi.spyOn(session.client, 'sync')
    first.dispatch({ changes: { from: 3, insert: 'a' } })
    await vi.advanceTimersByTimeAsync(20)
    second.dispatch({ changes: { from: 3, insert: 'b' } })
    await vi.advanceTimersByTimeAsync(29)
    expect(sync).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(sync).toHaveBeenCalledOnce()
  })

  it('synchronizes continuous typing within 100ms instead of indefinitely postponing diagnostics', async () => {
    vi.useFakeTimers()
    const session = await setup()
    const view = session.view()
    const sync = vi.spyOn(session.client, 'sync')
    for (let i = 0; i < 5; i++) {
      view.dispatch({ changes: { from: 0, insert: 'a' } })
      await vi.advanceTimersByTimeAsync(20)
    }
    expect(sync).toHaveBeenCalledOnce()
    expect(session.client.workspace.getFile(uri)?.doc.toString()).toBe('aaaaabad')
  })

  it('cancels an abandoned timer when its last participating view is destroyed', async () => {
    vi.useFakeTimers()
    const session = await setup()
    const view = session.view()
    const sync = vi.spyOn(session.client, 'sync')
    view.dispatch({ changes: { from: 0, insert: 'a' } })
    view.destroy()
    views.delete(view)
    await vi.advanceTimersByTimeAsync(1000)
    expect(sync).not.toHaveBeenCalled()
  })
})

describe('LSP diagnostic details', () => {
  function rendered(view: EditorView) {
    let node: Node | null = null
    forEachDiagnostic(view.state, item => {
      node ??= item.renderMessage?.(view) ?? null
    })
    return node as HTMLElement | null
  }

  it('keeps plain diagnostics as plain messages', async () => {
    const session = await setup()
    const view = session.view()
    session.publish()
    expect(rendered(view)).toBeNull()
    expect(ranges(view)[0]?.message).toBe('Invalid value')
  })

  it('renders help, documentation links and clickable related locations', async () => {
    const session = await setup()
    const view = session.view('first\nsecond')
    const display = vi.spyOn(session.client.workspace, 'displayFile')
    session.publish({
      diagnostics: [
        {
          ...diagnostic,
          code: 'std/schema/invalid-value',
          codeDescription: { href: 'https://example.com/errors#entity' },
          data: { help: 'Use a namespaced identifier.' },
          relatedInformation: [
            {
              message: 'Declared here',
              location: {
                uri,
                range: { start: { line: 1, character: 1 }, end: { line: 1, character: 4 } }
              }
            },
            {
              message: 'Also used',
              location: {
                uri: 'file:///project/other.json',
                range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }
              }
            }
          ]
        }
      ]
    })
    expect(ranges(view)[0]?.message).toBe('Invalid value')
    const node = rendered(view)!
    expect(node.querySelector('.cm-lsp-diagnostic-message')?.textContent).toBe('Invalid value')
    expect(node.querySelector('.cm-lsp-diagnostic-help')?.textContent).toBe(
      'Use a namespaced identifier.'
    )
    const docs = node.querySelector<HTMLAnchorElement>('.cm-lsp-diagnostic-docs')!
    expect(docs.href).toBe('https://example.com/errors#entity')
    expect(docs.rel).toContain('noopener')
    const locations = [...node.querySelectorAll<HTMLButtonElement>('.cm-lsp-diagnostic-location')]
    expect(locations.map(button => button.textContent)).toEqual(['test.json:2:2', 'other.json:1:1'])
    expect(node.textContent).toContain('Declared here')

    locations[0]!.click()
    await vi.waitFor(() => expect(view.state.selection.main).toMatchObject({ from: 7, to: 10 }))
    expect(display).not.toHaveBeenCalled()
    locations[1]!.click()
    await vi.waitFor(() =>
      expect(display).toHaveBeenCalledWith('file:///project/other.json', { line: 0, character: 0 })
    )
  })

  it('ignores documentation links that are not http(s)', async () => {
    const session = await setup()
    const view = session.view()
    session.publish({
      diagnostics: [
        {
          ...diagnostic,
          codeDescription: { href: 'javascript:alert(1)' },
          data: { help: 'Help' }
        }
      ]
    })
    expect(rendered(view)!.querySelector('.cm-lsp-diagnostic-docs')).toBeNull()
  })
})

describe('LSP diagnostic quick fixes', () => {
  it('offers a quick fix action that receives the current diagnostic range', async () => {
    const quickFix = vi.fn()
    const session = await setup({ quickFix })
    const view = session.view('ok\nbad')
    session.publish({
      diagnostics: [
        {
          ...diagnostic,
          range: { start: { line: 1, character: 0 }, end: { line: 1, character: 3 } }
        }
      ]
    })
    view.dispatch({ changes: { from: 0, insert: '//' } })
    let actions: readonly {
      name: string
      apply: (view: EditorView, from: number, to: number) => void
    }[] = []
    let range = { from: -1, to: -1 }
    forEachDiagnostic(view.state, (item, from, to) => {
      actions = item.actions ?? []
      range = { from, to }
    })
    expect(actions.map(action => action.name)).toEqual(['Quick fix'])
    actions[0]!.apply(view, range.from, range.to)
    expect(quickFix).toHaveBeenCalledWith(view, 5, 8)
  })

  it('adds no actions without a quick fix handler', async () => {
    const session = await setup()
    const view = session.view()
    session.publish()
    forEachDiagnostic(view.state, item => expect(item.actions).toBeUndefined())
  })
})
