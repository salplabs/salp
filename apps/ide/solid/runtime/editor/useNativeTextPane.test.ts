import { createEffect, createRoot, createSignal, untrack } from 'solid-js'
import { whenSettled } from '~/runtime/settled'
import { expect, it, vi } from 'vitest'
import { createDocumentResource } from '../../../app/workbench/resources/editorResources'
import type { EditorSession } from '../../../app/workbench/editor/editorDefinitions'
import type { EditorPaneRenderContext } from '../../../app/workbench/editor/editorRegistry'
import type { CodeEditorHost } from '../../../app/workbench/codeEditor/types'
import type { NativePane } from '../../editor/nativePane'
import type { NativePaneAdapterInput } from './nativePaneInput'
import { followChanges } from '../../testState'
import { useNativeTextPane } from './useNativeTextPane'

it('observes the canonical native graph and releases the borrowed connection when its identity retires', async () => {
  const showCode = vi.fn()
  const runtimeReleased = vi.fn()
  const test = createRoot(dispose => {
    const resource = createDocumentResource({
      identity: 'text-native-graph',
      initialSource: 'before',
      parse: async source => source
    })
    const session = {
      tab: { kind: 'file', id: 'text', path: 'text.txt' },
      resources: [resource],
      viewState: {}
    } as unknown as EditorSession
    let acceptedKey = 'text-key'
    const [key, publishKey] = createSignal(acceptedKey)
    const selectKey = (next: string) => {
      acceptedKey = next
      publishKey(next)
    }
    const input: NativePaneAdapterInput = {
      key,
      session: () => session,
      context: () =>
        ({ tab: session.tab, session, viewState: session.viewState }) as EditorPaneRenderContext,
      props: () => ({ readonly: resource.read().source === 'after' }),
      loading: () => false,
      error: () => null,
      retry: vi.fn(),
      isCurrent: (candidate, key) => candidate === session && key === acceptedKey,
      binding: { elements: () => null, showPane() {}, showCode }
    }
    const api = useNativeTextPane(input)
    const seen: NativePane[] = []
    createEffect(api.pane, value => {
      if (value) seen.push(value)
    })
    return { dispose, resource, selectKey, api, seen }
  })
  try {
    await test.resource.flush()
    await whenSettled()
    const first = untrack(test.api.pane)
    if (first?.type !== 'text') throw new Error('Expected text attachment')
    const runtime = {
      handle: {},
      subscribe: vi.fn(() => runtimeReleased),
      getSnapshot: () => ({ panels: null, error: null }),
      contextMenuActions: () => []
    } as unknown as CodeEditorHost
    const detach = first.connect(runtime)
    await whenSettled()
    expect(untrack(test.api.handle)).toBeTruthy()
    const revision = test.resource.snapshot().revision
    expect(test.resource.stageSource('after', revision)).toBe(true)
    expect(first.options.document?.()).toBe(test.resource)
    expect(test.resource.document.text.toString()).toBe('after')
    await whenSettled()
    const current = test.seen.at(-1)
    expect(current?.type === 'text' && current.options.input().readonly).toBe(true)
    expect(current?.type === 'text' && current.connectionId).toBe(first.connectionId)
    test.selectKey('replacement')
    // A retired presentation cannot attach before native key publication settles.
    first.connect(runtime)()
    expect(runtime.subscribe).toHaveBeenCalledOnce()
    await whenSettled()
    expect(runtimeReleased).toHaveBeenCalledOnce()
    expect(showCode).toHaveBeenLastCalledWith(null)
    const shown = showCode.mock.calls.length
    expect(untrack(test.api.handle)).toBeNull()
    detach()
    expect(showCode).toHaveBeenCalledTimes(shown)
    const replacement = untrack(test.api.pane)
    if (replacement?.type !== 'text') throw new Error('Expected replacement text attachment')
    replacement.connect(runtime)()
    await whenSettled()
    expect(untrack(test.api.handle)).toBeNull()
    expect(showCode).toHaveBeenLastCalledWith(null)
  } finally {
    test.dispose()
    test.resource.dispose()
  }
})

it('stays the same while someone types, and follows each undo that waited for other files', async () => {
  const resource = createDocumentResource({
    identity: 'text-pane-typing',
    initialSource: 'before',
    parse: async source => source
  })
  const session = {
    tab: { kind: 'file', id: 'text', path: 'text.txt' },
    resources: [resource],
    viewState: {}
  } as unknown as EditorSession
  const input = {
    key: () => 'text',
    session: () => session,
    context: () => ({ tab: session.tab, session, viewState: session.viewState }),
    props: () => ({})
  } as unknown as NativePaneAdapterInput
  await resource.flush()
  const changed = await followChanges({ pane: createRoot(() => useNativeTextPane(input).pane) })
  const { document } = resource
  const type = async () => {
    const insert = document.text.create('x')
    document.edit({ changes: [{ from: 0, to: 0, insert }] })
    await vi.waitFor(() =>
      expect(untrack(() => resource.revision.value)).toBe(resource.snapshot().revision)
    )
  }
  expect(await changed(type)).toEqual([])
  expect(await changed(type)).toEqual([])
  await resource.flush()
  await resource.commit('one')
  await resource.commit('two')
  await resource.commit('three')
  // Both leave something to undo and to redo, so only the place of the undo tells them apart.
  expect(await changed(() => resource.undo())).toEqual(['pane'])
  expect(await changed(() => resource.undo())).toEqual(['pane'])
  resource.dispose()
})

it('derives pre-session loading and failure from native inputs without a synchronous observer', async () => {
  const test = createRoot(dispose => {
    const [loading, setLoading] = createSignal(true),
      [error, setError] = createSignal<string | null>(null)
    const input = {
      key: () => 'pending',
      session: () => null,
      context: () => null,
      props: () => ({}),
      loading,
      error,
      retry: vi.fn(),
      isCurrent: () => false
    } as unknown as NativePaneAdapterInput
    return { dispose, setLoading, setError, input, api: useNativeTextPane(input) }
  })
  try {
    expect(untrack(test.api.pane)?.type).toBe('loading')
    test.setLoading(false)
    test.setError('Admission failed')
    await whenSettled()
    expect(untrack(test.api.pane)).toMatchObject({
      type: 'error',
      key: 'pending',
      message: 'Admission failed',
      retry: test.input.retry
    })
  } finally {
    test.dispose()
  }
})

it('attaches the debugger when another pane loaded it before this pane became a script', async () => {
  const test = createRoot(dispose => {
    const debug = {
      available: () => true
    } as import('../../../app/workbench/debugger/scriptDebugger').ScriptDebugger
    function pane(path: string) {
      const [tab, select] = createSignal({ kind: 'file', id: path, path })
      const session = { resources: [], viewState: {} } as unknown as EditorSession
      const input = {
        key: () => path,
        session: () => session,
        context: () => ({ tab: tab(), session, viewState: session.viewState }),
        props: () => ({})
      } as unknown as NativePaneAdapterInput
      const api = useNativeTextPane(input, { debugger: debug })
      return {
        select,
        features() {
          const value = untrack(api.pane)
          return value?.type === 'text' ? value.options.input().features : undefined
        }
      }
    }
    return { dispose, first: pane('first.txt'), second: pane('second.js') }
  })
  try {
    await vi.waitFor(() => expect(test.second.features()).toHaveLength(1))
    expect(test.first.features()).toHaveLength(0)
    test.first.select({ kind: 'file', id: 'first.ts', path: 'first.ts' })
    await whenSettled()
    expect(test.first.features()).toHaveLength(1)
  } finally {
    test.dispose()
  }
})

it('says why its file could not be read, and reads it again on request', async () => {
  const resource = createDocumentResource({
    identity: 'text-pane-unread',
    initialRead: () => Promise.reject(new Error('The disk is asleep.')),
    revert: async () => 'text',
    parse: async source => source
  })
  const session = {
    tab: { kind: 'file', id: 'text', path: 'text.txt' },
    resources: [resource],
    viewState: {}
  } as unknown as EditorSession
  const input = {
    key: () => 'text',
    session: () => session,
    context: () => ({ tab: session.tab, session, viewState: session.viewState }),
    props: () => ({})
  } as unknown as NativePaneAdapterInput
  const { pane, dispose } = createRoot(dispose => ({ ...useNativeTextPane(input), dispose }))
  try {
    await vi.waitFor(() =>
      expect(untrack(pane)).toMatchObject({ type: 'error', message: 'The disk is asleep.' })
    )
    const failed = untrack(pane)
    if (failed?.type === 'error') failed.retry?.()
    await vi.waitFor(() => expect(untrack(pane)?.type).toBe('text'))
    expect(resource.snapshot().source).toBe('text')
  } finally {
    dispose()
    resource.dispose()
  }
})
