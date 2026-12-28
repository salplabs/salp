import { createEffect, createRoot, createSignal, untrack } from 'solid-js'
import { whenSettled } from '~/runtime/settled'
import { expect, it, vi } from 'vitest'
import { createDocumentResource } from '../../../app/workbench/resources/editorResources'
import type { EditorSession } from '../../../app/workbench/editor/editorDefinitions'
import type { EditorPaneRenderContext } from '../../../app/workbench/editor/editorRegistry'
import type { CodeEditorHost } from '../../../app/workbench/codeEditor/types'
import type { NativePane } from '../../editor/nativePane'
import type { NativePaneAdapterInput } from './nativePaneInput'
import { useNativeTextPane } from './useNativeTextPane'

it('observes the canonical native graph and releases the borrowed connection when its identity retires', async () => {
  const menuReleased = vi.fn(),
    runtimeReleased = vi.fn()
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
      binding: {
        registerCode: vi.fn(() => menuReleased),
        publishCode: vi.fn()
      } as unknown as NativePaneAdapterInput['binding']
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
    expect(menuReleased).toHaveBeenCalledOnce()
    expect(untrack(test.api.handle)).toBeNull()
    detach()
    expect(menuReleased).toHaveBeenCalledOnce()
    const replacement = untrack(test.api.pane)
    if (replacement?.type !== 'text') throw new Error('Expected replacement text attachment')
    replacement.connect(runtime)()
    await whenSettled()
    expect(untrack(test.api.handle)).toBeNull()
    expect(menuReleased).toHaveBeenCalledTimes(2)
  } finally {
    test.dispose()
    test.resource.dispose()
  }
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
