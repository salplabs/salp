import { fireEvent, render } from '@solidjs/testing-library'
import { createSignal, flush } from 'solid-js'
import { singleSelection, Text } from '@salplabs/pegea'
import { describe, expect, it, vi } from 'vitest'
import { createCodeEditor } from '../../app/workbench/codeEditor/codeEditor'
import type { CodeEditorHost, CodeEditorOptions } from '../../app/workbench/codeEditor/types'
import { viewStateOf } from '../../app/workbench/codeEditor/viewState'
import { useIdeWorkspace } from '../../app/workbench/editor/useIdeWorkspace'
import { createRetainedViewState } from '../../app/workbench/editor/retainedViewState'
import { NativeTextEditor } from './NativeTextEditor'
import type { NativePane } from './nativePane'

function channel() {
  const [pane, setPane] = createSignal<NativePane | null>(null)
  return {
    pane,
    publish: (next: NativePane | null) => {
      setPane(next)
      flush()
    }
  }
}
const module = { createCodeEditor }
const replaceAll = ({ editor }: CodeEditorHost, text: string) =>
  editor!.model.edit({
    changes: [{ from: 0, to: editor!.model.text.length, insert: Text.of(text) }]
  })

describe('Solid text editor lifetime', () => {
  it('owns the view while preserving canonical edits, undo, selection and live settings without remounting', async () => {
    const documents = useIdeWorkspace()
    const tab = documents.open({ path: 'native.txt', content: 'before', preview: false }).tab
    const resource = documents.getResource(tab.path)!
    const state = {}
    const session = {
      viewState: state,
      connectViewState: (read: () => object) => () => void Object.assign(state, read())
    }
    const bridge = channel()
    let readonly = false
    let connectionId = Symbol()
    const connect = vi.fn((_editor: CodeEditorHost) => vi.fn())
    const input = () => ({
      type: 'text' as const,
      key: tab.id,
      connectionId,
      connect,
      options: {
        input: () => ({
          documentKey: tab.id,
          readonly
        }),
        document: () => resource,
        viewState: () => viewStateOf(session)
      }
    })
    const target = document.createElement('div')
    document.body.append(target)
    const view = render(() => (
      <NativeTextEditor pane={bridge.pane()} target={target} load={async () => module} />
    ))
    try {
      bridge.publish(input())
      await vi.waitFor(() => expect(target.querySelector('.salp-code')).toBeTruthy())
      const host = connect.mock.calls[0]![0]
      const editor = host.editor!
      replaceAll(host, 'after')
      editor.model.select(singleSelection(3))
      await host.handle.flush()
      expect(resource.source.value).toBe('after')
      expect(resource.history.canUndo).toBe(true)
      readonly = true
      bridge.publish(input())
      expect(host.editor).toBe(editor)
      expect(editor.view.options.readOnly).toBe(true)
      expect(editor.model.selection.ranges[0]!.head).toBe(3)
      await resource.undo()
      bridge.publish(input())
      expect(editor.model.text.toString()).toBe('before')
      expect(connect).toHaveBeenCalledOnce()
      // HMR can replace a data adapter without changing the canonical tab key.
      connectionId = Symbol()
      bridge.publish(input())
      await vi.waitFor(() => expect(connect).toHaveBeenCalledTimes(2))
      expect(connect.mock.calls[1]![0].editor).not.toBe(editor)
      expect(connect.mock.results[0]!.value).toHaveBeenCalledOnce()
      view.unmount()
      expect(target.querySelector('.salp-code')).toBeNull()
      expect(state).toHaveProperty('textSelection')
      host.handle.undo()
      expect(resource.source.value).toBe('before')
    } finally {
      view.unmount()
      documents.clear()
      target.remove()
    }
  })

  it('mounts a delayed renderer for the tab that is there by then', async () => {
    const bridge = channel()
    const target = document.createElement('div')
    const pending: ((value: typeof module) => void)[] = []
    const load = vi.fn(
      () =>
        new Promise<typeof module>(resolve => {
          pending.push(resolve)
        })
    )
    const view = render(() => <NativeTextEditor pane={bridge.pane()} target={target} load={load} />)
    const stale = vi.fn(() => () => {})
    const current = vi.fn(() => () => {})
    try {
      bridge.publish({
        type: 'text',
        key: 'stale',
        connectionId: Symbol(),
        connect: stale,
        options: { input: () => ({ modelValue: 'stale' }) }
      })
      bridge.publish({
        type: 'text',
        key: 'current',
        connectionId: Symbol(),
        connect: current,
        options: { input: () => ({ modelValue: 'current' }) }
      })
      // The view that is on its way is for whichever document is there by then.
      expect(pending).toHaveLength(1)
      pending[0]!(module)
      await vi.waitFor(() => expect(current).toHaveBeenCalledOnce())
      expect(stale).not.toHaveBeenCalled()
      bridge.publish(null)
      expect(target.querySelector('.salp-code')).toBeNull()
    } finally {
      view.unmount()
    }
  })
  it('leaves its place visible for a studio, also when that one has to load first', async () => {
    const bridge = channel()
    const target = document.createElement('div')
    const view = render(() => (
      <NativeTextEditor pane={bridge.pane()} target={target} load={async () => module} />
    ))
    const connect = vi.fn(() => () => {})
    const text = { type: 'text' as const, key: 'file', connect, options: { input: () => ({}) } }
    const studio = { type: 'feature', connectionId: Symbol() } as unknown as NativePane
    const loading = { type: 'loading' } as unknown as NativePane
    try {
      for (const next of [[studio], [loading, studio]]) {
        connect.mockClear()
        bridge.publish({ ...text, connectionId: Symbol() })
        await vi.waitFor(() => expect(connect).toHaveBeenCalledOnce())
        next.forEach(bridge.publish)
        expect(target.querySelector('.salp-code')).toBeNull()
        expect(target.style.visibility).toBe('')
      }
    } finally {
      view.unmount()
    }
  })

  it('rebinds the view when its outlet changes and clears a retired file failure', async () => {
    const bridge = channel()
    const first = document.createElement('div'),
      second = document.createElement('div')
    const [target, setTarget] = createSignal<HTMLElement>(first)
    const connect = vi.fn(() => () => {})
    let reject = false
    const view = render(() => (
      <NativeTextEditor
        pane={bridge.pane()}
        target={target()}
        load={async () => {
          if (reject) throw new Error('Failed renderer')
          return module
        }}
      />
    ))
    const binding = {
      type: 'text' as const,
      key: 'file',
      connectionId: Symbol(),
      connect,
      options: { input: () => ({ modelValue: 'same document' }) }
    }
    try {
      bridge.publish(binding)
      await vi.waitFor(() => expect(first.querySelector('.salp-code')).toBeTruthy())
      setTarget(second)
      flush()
      await vi.waitFor(() => expect(second.querySelector('.salp-code')).toBeTruthy())
      expect(first.querySelector('.salp-code')).toBeNull()
      expect(connect).toHaveBeenCalledTimes(2)
      reject = true
      bridge.publish(null)
      bridge.publish({ ...binding, key: 'bad-file' })
      await vi.waitFor(() => expect(view.getByText('Failed renderer')).toBeTruthy())
      bridge.publish(null)
      expect(view.queryByText('Failed renderer')).toBeNull()
      expect(second.querySelector('.salp-code')).toBeNull()
    } finally {
      view.unmount()
    }
  })

  it('renders native loading and failure boundaries and retries the same async module read', async () => {
    const bridge = channel(),
      target = document.createElement('div')
    // An editor that is not on the page is not measured, and draws nothing.
    document.body.append(target)
    let resolve!: (value: typeof module) => void
    const load = vi
      .fn()
      .mockRejectedValueOnce(new Error('Renderer offline'))
      .mockImplementation(
        () =>
          new Promise<typeof module>(done => {
            resolve = done
          })
      )
    const connect = vi.fn(() => () => {})
    const view = render(() => <NativeTextEditor pane={bridge.pane()} target={target} load={load} />)
    try {
      expect(load).not.toHaveBeenCalled()
      bridge.publish({
        type: 'text',
        key: 'retry',
        connectionId: Symbol(),
        connect,
        options: { input: () => ({ modelValue: 'retained source' }) }
      })
      expect(view.getByRole('status').textContent).toContain('Loading editor')
      await vi.waitFor(() => expect(view.getByText('Renderer offline')).toBeTruthy())
      expect(connect).not.toHaveBeenCalled()
      fireEvent.click(view.getByRole('button', { name: 'Try again' }))
      flush()
      expect(load).toHaveBeenCalledTimes(2)
      // Solid keeps the existing failure visible until the retry has an answer.
      expect(view.getByText('Renderer offline')).toBeTruthy()
      resolve(module)
      await vi.waitFor(() => expect(connect).toHaveBeenCalledOnce())
      expect(view.queryByText('Renderer offline')).toBeNull()
      // The text is drawn with the next frame.
      await vi.waitFor(() =>
        expect(target.querySelector('.salp-code')?.textContent).toContain('retained source')
      )
    } finally {
      view.unmount()
      target.remove()
    }
  })

  it('builds the view after the next frame, and says nothing, if the module is there', async () => {
    const bridge = channel(),
      target = document.createElement('div')
    const connect = vi.fn(() => () => {})
    const view = render(() => (
      <NativeTextEditor pane={bridge.pane()} target={target} load={() => module} />
    ))
    try {
      bridge.publish({
        type: 'text',
        key: 'loaded',
        connectionId: Symbol(),
        connect,
        options: { input: () => ({ modelValue: 'loaded source' }) }
      })
      expect(view.queryByRole('status')).toBeNull()
      const built = await new Promise<number>(resolve =>
        requestAnimationFrame(() => resolve(connect.mock.calls.length))
      )
      expect(built).toBe(0)
      await vi.waitFor(() => expect(connect).toHaveBeenCalledOnce())
      expect(view.queryByRole('status')).toBeNull()
    } finally {
      view.unmount()
    }
  })

  it('retires an unresolved read with its attachment owner before its module resolves', async () => {
    const bridge = channel(),
      target = document.createElement('div')
    let resolve!: (value: typeof module) => void
    const load = vi.fn(
      () =>
        new Promise<typeof module>(done => {
          resolve = done
        })
    )
    const connect = vi.fn(() => () => {})
    const view = render(() => <NativeTextEditor pane={bridge.pane()} target={target} load={load} />)
    bridge.publish({
      type: 'text',
      key: 'retired',
      connectionId: Symbol(),
      connect,
      options: { input: () => ({ modelValue: 'retired source' }) }
    })
    expect(view.getByRole('status').textContent).toContain('Loading editor')
    view.unmount()
    resolve(module)
    await Promise.resolve()
    flush()
    expect(target.querySelector('.salp-code')).toBeNull()
    expect(connect).not.toHaveBeenCalled()
  })

  it('persists a retiring view through its original document ports before the next attachment mounts', async () => {
    const documents = useIdeWorkspace()
    const first = documents.open({ path: 'first.txt', content: 'first', preview: false }).tab
    const second = documents.open({ path: 'second.txt', content: 'second', preview: false }).tab
    const a = documents.getResource(first.path)!,
      b = documents.getResource(second.path)!
    const target = document.createElement('div'),
      bridge = channel()
    document.body.append(target)
    const hosts: CodeEditorHost[] = []
    const binding = (key: string, resource: typeof a): NativePane => ({
      type: 'text',
      key,
      connectionId: Symbol(),
      connect: host => {
        hosts.push(host)
        return () => {}
      },
      options: {
        input: () => ({ documentKey: key }),
        document: () => resource
      }
    })
    const view = render(() => (
      <NativeTextEditor pane={bridge.pane()} target={target} load={async () => module} />
    ))
    try {
      bridge.publish(binding(first.id, a))
      await vi.waitFor(() => expect(target.querySelector('.salp-code')).toBeTruthy())
      replaceAll(hosts[0]!, 'pending first edit')
      bridge.publish(binding(second.id, b))
      await vi.waitFor(() =>
        expect(target.querySelector('.salp-code')?.textContent).toContain('second')
      )
      await a.flush()
      expect(a.source.value).toBe('pending first edit')
      expect(b.source.value).toBe('second')
      expect(a.history.canUndo).toBe(true)
      expect(b.history.canUndo).toBe(false)
    } finally {
      view.unmount()
      await documents.clear()
      target.remove()
    }
  })

  it('retries a runtime construction failure even when the loader returns the same module identity', async () => {
    const bridge = channel(),
      target = document.createElement('div')
    const create = vi
      .fn()
      .mockImplementationOnce(() => {
        throw new Error('View initialization failed')
      })
      .mockImplementation(createCodeEditor)
    const loaded = { createCodeEditor: create }
    const load = vi.fn(async () => loaded),
      connect = vi.fn(() => () => {})
    const view = render(() => <NativeTextEditor pane={bridge.pane()} target={target} load={load} />)
    try {
      bridge.publish({
        type: 'text',
        key: 'retry-view',
        connectionId: Symbol(),
        connect,
        options: { input: () => ({ modelValue: 'source' }) }
      })
      await vi.waitFor(() => expect(view.getByText('View initialization failed')).toBeTruthy())
      fireEvent.click(view.getByRole('button', { name: 'Try again' }))
      await vi.waitFor(() => expect(connect).toHaveBeenCalledOnce())
      expect(load).toHaveBeenCalledTimes(2)
      expect(create).toHaveBeenCalledTimes(2)
    } finally {
      view.unmount()
    }
  })

  it('loads once while same-attachment options change and mounts the newest answer', async () => {
    const bridge = channel(),
      target = document.createElement('div')
    // An editor that is not on the page is not measured, and draws nothing.
    document.body.append(target)
    let resolve!: (value: typeof module) => void
    const load = vi.fn(
      () =>
        new Promise<typeof module>(done => {
          resolve = done
        })
    )
    const connect = vi.fn(() => () => {}),
      connectionId = Symbol()
    const binding = (modelValue: string): NativePane => ({
      type: 'text',
      key: 'same',
      connectionId,
      connect,
      options: { input: () => ({ modelValue }) }
    })
    const view = render(() => <NativeTextEditor pane={bridge.pane()} target={target} load={load} />)
    try {
      bridge.publish(binding('old options'))
      bridge.publish(binding('new options'))
      expect(load).toHaveBeenCalledOnce()
      resolve(module)
      await vi.waitFor(() => expect(connect).toHaveBeenCalledOnce())
      // The text is drawn with the next frame.
      await vi.waitFor(() =>
        expect(target.querySelector('.salp-code')?.textContent).toContain('new options')
      )
      expect(target.querySelector('.salp-code')?.textContent).not.toContain('old options')
    } finally {
      view.unmount()
      target.remove()
    }
  })

  it('cleans a failed imperative mount and retries it under the same document attachment', async () => {
    const bridge = channel(),
      target = document.createElement('div')
    // An editor that is not on the page is not measured, and draws nothing.
    document.body.append(target)
    let first = true
    const disposed = vi.fn(),
      connect = vi.fn(() => () => {})
    const loaded = {
      createCodeEditor: (options: CodeEditorOptions) => {
        const host = createCodeEditor(options)
        if (!first) return host
        first = false
        vi.spyOn(host, 'mount').mockImplementation(() => {
          throw new Error('Mount failed')
        })
        vi.spyOn(host, 'dispose').mockImplementation(disposed)
        return host
      }
    }
    const view = render(() => (
      <NativeTextEditor pane={bridge.pane()} target={target} load={async () => loaded} />
    ))
    try {
      bridge.publish({
        type: 'text',
        key: 'mount-retry',
        connectionId: Symbol(),
        connect,
        options: { input: () => ({ modelValue: 'unchanged' }) }
      })
      await vi.waitFor(() => expect(view.getByText('Mount failed')).toBeTruthy())
      expect(disposed).toHaveBeenCalledOnce()
      expect(connect).not.toHaveBeenCalled()
      fireEvent.click(view.getByRole('button', { name: 'Try again' }))
      await vi.waitFor(() => expect(connect).toHaveBeenCalledOnce())
      // The text is drawn with the next frame.
      await vi.waitFor(() =>
        expect(target.querySelector('.salp-code')?.textContent).toContain('unchanged')
      )
    } finally {
      view.unmount()
      target.remove()
    }
  })

  it('restores the selection after immediate teardown and remount without settling the graph', () => {
    const retained = createRetainedViewState<Record<string, unknown>>(() => ({}))
    const port = viewStateOf({
      viewState: retained.state,
      snapshotViewState: () => retained.snapshot(),
      connectViewState: read => () =>
        retained.update(draft => {
          Object.assign(draft, read())
        })
    })
    const mount = () => {
      const host = createCodeEditor({
        input: () => ({ modelValue: 'selection persists immediately' }),
        viewState: () => port
      })
      host.mount(document.createElement('div'))
      return host
    }
    const selection = { ranges: [{ anchor: 3, head: 8 }], main: 0 }
    const first = mount()
    first.editor!.model.select(selection)
    first.dispose()
    // Deliberately no await/flush between the commands and the new view.
    const second = mount()
    try {
      expect(second.editor!.model.selection).toEqual(selection)
      expect(retained.snapshot()).toMatchObject({ textScroll: { line: 0, offset: 0, left: 0 } })
    } finally {
      second.dispose()
      retained.dispose()
    }
  })
})
