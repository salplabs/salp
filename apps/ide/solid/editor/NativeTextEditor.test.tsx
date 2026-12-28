import { fireEvent, render } from '@solidjs/testing-library'
import { createSignal, flush } from 'solid-js'
import { EditorView } from '@codemirror/view'
import { describe, expect, it, vi } from 'vitest'
import type { CodeMirrorRuntime } from '../../app/workbench/codemirror/runtime/types'
import { createCodeMirrorRuntime } from '../../app/workbench/codemirror/runtime/codeMirrorRuntime'
import {
  createCodeMirrorDocumentPort,
  createCodeMirrorViewStatePort
} from '../../app/workbench/codemirror/resourcePorts'
import { useIdeWorkspace } from '../../app/workbench/editor/useIdeWorkspace'
import { createRetainedViewState } from '../../app/workbench/editor/retainedViewState'
import { NativeTextEditor } from './NativeTextEditor'
import type { NativePane, NativePaneServices } from './nativePane'

function channel() {
  let value: NativePane | null = null
  const listeners = new Set<() => void>()
  const services: NativePaneServices = {
    getNativePane: () => value,
    subscribeNativePane: listener => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    }
  }
  return {
    services,
    publish: (next: NativePane | null) => {
      value = next
      for (const listener of listeners) listener()
      flush()
    },
    listeners
  }
}
const module = { createCodeMirrorRuntime }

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
    const connect = vi.fn((_runtime: CodeMirrorRuntime) => vi.fn())
    const input = () => ({
      type: 'text' as const,
      key: tab.id,
      connectionId,
      connect,
      options: {
        input: () => ({
          modelValue: resource.source.value,
          documentKey: tab.id,
          readonly,
          colorMode: 'light' as const
        }),
        document: () => createCodeMirrorDocumentPort(resource),
        viewState: () => createCodeMirrorViewStatePort(session)
      }
    })
    const target = document.createElement('div')
    document.body.append(target)
    const view = render(() => (
      <NativeTextEditor services={bridge.services} target={target} load={async () => module} />
    ))
    try {
      bridge.publish(input())
      await vi.waitFor(() => expect(target.querySelector('.cm-editor')).toBeTruthy())
      const editor = EditorView.findFromDOM(target.querySelector('.cm-editor') as HTMLElement)!
      editor.dispatch({ changes: { from: 0, to: 6, insert: 'after' }, selection: { anchor: 3 } })
      const runtime = connect.mock.calls[0]![0]
      expect(runtime.handle.hasPendingEdits()).toBe(true)
      runtime.handle.persistTransientState()
      expect(runtime.handle.hasPendingEdits()).toBe(false)
      await runtime.handle.flush()
      expect(resource.source.value).toBe('after')
      expect(resource.history.canUndo).toBe(true)
      readonly = true
      bridge.publish(input())
      expect(EditorView.findFromDOM(target.querySelector('.cm-editor') as HTMLElement)).toBe(editor)
      expect(editor.state.readOnly).toBe(true)
      expect(editor.state.selection.main.head).toBe(3)
      await resource.undo()
      bridge.publish(input())
      expect(editor.state.doc.toString()).toBe('before')
      expect(connect).toHaveBeenCalledOnce()
      // HMR can replace a data adapter without changing the canonical tab key.
      connectionId = Symbol()
      bridge.publish(input())
      await vi.waitFor(() => expect(connect).toHaveBeenCalledTimes(2))
      expect(EditorView.findFromDOM(target.querySelector('.cm-editor') as HTMLElement)).not.toBe(
        editor
      )
      expect(connect.mock.results[0]!.value).toHaveBeenCalledOnce()
      view.unmount()
      expect(target.querySelector('.cm-editor')).toBeNull()
      expect(bridge.listeners.size).toBe(0)
      expect(state).toHaveProperty('textSelection')
      runtime.handle.undo()
      expect(resource.source.value).toBe('before')
    } finally {
      view.unmount()
      documents.clear()
      target.remove()
    }
  })

  it('cancels a delayed renderer after tab replacement and teardown', async () => {
    const bridge = channel()
    const target = document.createElement('div')
    const pending: ((value: typeof module) => void)[] = []
    const load = vi.fn(
      () =>
        new Promise<typeof module>(resolve => {
          pending.push(resolve)
        })
    )
    const [service, setService] = createSignal<NativePaneServices | undefined>(bridge.services)
    const view = render(() => <NativeTextEditor services={service()} target={target} load={load} />)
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
      pending[0]!(module)
      await Promise.resolve()
      expect(target.querySelector('.cm-editor')).toBeNull()
      pending[1]!(module)
      await vi.waitFor(() => expect(current).toHaveBeenCalledOnce())
      expect(stale).not.toHaveBeenCalled()
      setService(undefined)
      flush()
      expect(target.querySelector('.cm-editor')).toBeNull()
      expect(bridge.listeners.size).toBe(0)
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
        services={bridge.services}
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
      await vi.waitFor(() => expect(first.querySelector('.cm-editor')).toBeTruthy())
      setTarget(second)
      flush()
      await vi.waitFor(() => expect(second.querySelector('.cm-editor')).toBeTruthy())
      expect(first.querySelector('.cm-editor')).toBeNull()
      expect(connect).toHaveBeenCalledTimes(2)
      reject = true
      bridge.publish({ ...binding, key: 'bad-file' })
      await vi.waitFor(() => expect(view.getByText('Failed renderer')).toBeTruthy())
      bridge.publish(null)
      expect(view.queryByText('Failed renderer')).toBeNull()
      expect(second.querySelector('.cm-editor')).toBeNull()
    } finally {
      view.unmount()
    }
  })

  it('renders native loading and failure boundaries and retries the same async module read', async () => {
    const bridge = channel(),
      target = document.createElement('div')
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
    const view = render(() => (
      <NativeTextEditor services={bridge.services} target={target} load={load} />
    ))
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
      expect(target.querySelector('.cm-editor')?.textContent).toContain('retained source')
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
    const view = render(() => (
      <NativeTextEditor services={bridge.services} target={target} load={load} />
    ))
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
    expect(target.querySelector('.cm-editor')).toBeNull()
    expect(connect).not.toHaveBeenCalled()
    expect(bridge.listeners.size).toBe(0)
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
    const binding = (key: string, resource: typeof a): NativePane => ({
      type: 'text',
      key,
      connectionId: Symbol(),
      connect: () => () => {},
      options: {
        input: () => ({ modelValue: resource.source.value, documentKey: key }),
        document: () => createCodeMirrorDocumentPort(resource)
      }
    })
    const view = render(() => (
      <NativeTextEditor services={bridge.services} target={target} load={async () => module} />
    ))
    try {
      bridge.publish(binding(first.id, a))
      await vi.waitFor(() => expect(target.querySelector('.cm-editor')).toBeTruthy())
      const editor = EditorView.findFromDOM(target.querySelector('.cm-editor') as HTMLElement)!
      editor.dispatch({ changes: { from: 0, to: 5, insert: 'pending first edit' } })
      bridge.publish(binding(second.id, b))
      await vi.waitFor(() =>
        expect(target.querySelector('.cm-editor')?.textContent).toContain('second')
      )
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
      .mockImplementation(createCodeMirrorRuntime)
    const loaded = { createCodeMirrorRuntime: create }
    const load = vi.fn(async () => loaded),
      connect = vi.fn(() => () => {})
    const view = render(() => (
      <NativeTextEditor services={bridge.services} target={target} load={load} />
    ))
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
    const view = render(() => (
      <NativeTextEditor services={bridge.services} target={target} load={load} />
    ))
    try {
      bridge.publish(binding('old options'))
      bridge.publish(binding('new options'))
      expect(load).toHaveBeenCalledOnce()
      resolve(module)
      await vi.waitFor(() => expect(connect).toHaveBeenCalledOnce())
      expect(target.querySelector('.cm-editor')?.textContent).toContain('new options')
      expect(target.querySelector('.cm-editor')?.textContent).not.toContain('old options')
    } finally {
      view.unmount()
    }
  })

  it('cleans a failed imperative mount and retries it under the same document attachment', async () => {
    const bridge = channel(),
      target = document.createElement('div')
    let first = true
    const disposed = vi.fn(),
      connect = vi.fn(() => () => {})
    const loaded = {
      createCodeMirrorRuntime: (options: Parameters<typeof createCodeMirrorRuntime>[0]) => {
        const runtime = createCodeMirrorRuntime(options)
        if (!first) return runtime
        first = false
        return {
          ...runtime,
          mount: () => {
            throw new Error('Mount failed')
          },
          dispose: () => {
            disposed()
            runtime.dispose()
          }
        }
      }
    }
    const view = render(() => (
      <NativeTextEditor services={bridge.services} target={target} load={async () => loaded} />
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
      expect(target.querySelector('.cm-editor')?.textContent).toContain('unchanged')
    } finally {
      view.unmount()
    }
  })

  it('restores selection and scroll after immediate teardown and remount without settling the graph', () => {
    const retained = createRetainedViewState<Record<string, unknown>>(() => ({}))
    const targets = [document.createElement('div'), document.createElement('div')]
    targets.forEach(target => document.body.append(target))
    const port = createCodeMirrorViewStatePort({
      viewState: retained.state,
      snapshotViewState: () => retained.snapshot(),
      connectViewState: read => () =>
        retained.update(draft => {
          Object.assign(draft, read())
        })
    })
    const runtimes: CodeMirrorRuntime[] = []
    const mount = (index: number) => {
      const runtime = createCodeMirrorRuntime({
        input: () => ({ modelValue: 'selection persists immediately' }),
        viewState: () => port
      })
      runtimes.push(runtime)
      runtime.mount(targets[index]!)
      return EditorView.findFromDOM(targets[index]!.querySelector('.cm-editor') as HTMLElement)!
    }
    try {
      const first = mount(0)
      first.dispatch({ selection: { anchor: 3, head: 8 } })
      first.scrollDOM.scrollTop = 123
      first.scrollDOM.scrollLeft = 17
      first.scrollDOM.dispatchEvent(new Event('scroll'))
      runtimes[0]!.dispose()
      // Deliberately no await/flush between the commands and the new view.
      const remounted = mount(1)
      expect(remounted.state.selection.main.anchor).toBe(3)
      expect(remounted.state.selection.main.head).toBe(8)
      expect(remounted.scrollDOM.scrollTop).toBe(123)
      expect(remounted.scrollDOM.scrollLeft).toBe(17)
      expect(retained.snapshot()).toMatchObject({ textScroll: { top: 123, left: 17 } })
    } finally {
      runtimes.forEach(runtime => runtime.dispose())
      retained.dispose()
      targets.forEach(target => target.remove())
    }
  })
})
