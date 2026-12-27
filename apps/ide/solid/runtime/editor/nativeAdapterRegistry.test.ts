import { createLifetime } from '~/runtime/owner'
import {
  createContext,
  createEffect,
  createMemo,
  createSignal,
  getContext,
  onCleanup,
  setContext
} from '@solidjs/signals'
import { afterEach, expect, it, vi } from 'vitest'
import { flush, OBSERVE } from 'solid-js'

import {
  registerNativeEditorAdapter,
  useNativeEditorAdapters,
  type NativeEditorAdapter
} from './nativeAdapterRegistry'
import type { NativePaneAdapterInput } from './nativePaneInput'
import type { NativePane } from '../../editor/nativePane'

const cleanup: Array<() => void> = []
afterEach(() => {
  for (const dispose of cleanup.splice(0).reverse()) dispose()
})

it('constructs only selected factories, admits late registrations and retains their scoped lifetime', () => {
  const capture = OBSERVE!.diagnostics.capture()
  cleanup.push(() => capture.stop())
  const service = createContext<string>()
  const retired = vi.fn()
  const factory = (message: string) =>
    vi.fn<NativeEditorAdapter>(() => {
      expect(getContext(service)).toBe('workbench')
      onCleanup(() => retired(message))
      return {
        pane: createSignal<NativePane | null>({ type: 'loading', key: message, message })[0],
        handle: createSignal(null)[0]
      }
    })
  const selected = factory('selected'),
    unused = factory('unused')
  cleanup.push(registerNativeEditorAdapter('demand-unused', unused))
  const scope = createLifetime()
  cleanup.push(() => scope.dispose())
  const state = scope.run(() => {
    setContext(service, 'workbench')
    const kind = createSignal<string | null>('demand-selected')
    const input = {
      kind: kind[0],
      key: createMemo(() => kind[0]() ?? ''),
      session: createSignal(null)[0],
      context: createSignal(null)[0],
      props: createSignal({})[0],
      loading: createSignal(false)[0],
      error: createSignal(null)[0],
      isCurrent: () => true,
      retry: vi.fn(),
      binding: { publishPane: vi.fn() }
    } as unknown as NativePaneAdapterInput
    return { kind, native: useNativeEditorAdapters(input) }
  })!
  expect(state.native.native()).toBe(false)
  expect(unused).not.toHaveBeenCalled()
  cleanup.push(registerNativeEditorAdapter('demand-selected', selected))
  cleanup.push(registerNativeEditorAdapter('demand-related', selected))
  flush()
  expect(state.native.pane()?.key).toBe('selected')
  expect(selected).toHaveBeenCalledOnce()
  state.kind[1](() => 'demand-related')
  flush()
  expect(selected).toHaveBeenCalledOnce()
  state.kind[1](() => 'demand-unused')
  flush()
  expect(unused).toHaveBeenCalledOnce()
  state.kind[1](() => 'demand-selected')
  flush()
  expect(selected).toHaveBeenCalledOnce()
  expect(retired).not.toHaveBeenCalled()
  scope.dispose()
  expect(retired.mock.calls.flat().sort()).toEqual(['selected', 'unused'])
  cleanup.push(registerNativeEditorAdapter('demand-late', factory('disposed')))
  expect(retired).toHaveBeenCalledTimes(2)
  expect(capture.events).toEqual([])
})

it('publishes native adapter graph updates directly', () => {
  let publish!: (pane: NativePane | null) => void
  const scope = createLifetime()
  cleanup.push(() => scope.dispose())
  cleanup.push(
    registerNativeEditorAdapter('native-graph-output', () => {
      const [pane, setPane] = createSignal<NativePane | null>(null)
      publish = setPane
      return { pane, handle: () => null }
    })
  )
  const binding = { publishPane: vi.fn() }
  const native = scope.run(() =>
    useNativeEditorAdapters({
      kind: createSignal('native-graph-output')[0],
      key: createSignal('native-graph')[0],
      session: createSignal(null)[0],
      context: createSignal(null)[0],
      props: createSignal({})[0],
      loading: createSignal(false)[0],
      error: createSignal(null)[0],
      isCurrent: () => true,
      retry: vi.fn(),
      binding
    } as unknown as NativePaneAdapterInput)
  )!
  flush()
  const next: NativePane = { type: 'loading', key: 'native', message: 'Native publication' }
  publish(next)
  flush()
  expect(native.pane()).toBe(next)
  expect(binding.publishPane).toHaveBeenLastCalledWith(next)
})

it('revokes replaced factories immediately and disposes them only after their final registration leaves', () => {
  const scope = createLifetime()
  cleanup.push(scope.dispose)
  const retired = vi.fn()
  const [source, publish] = createSignal(0)
  const observed = vi.fn()
  const captured = new Map<string, NativePaneAdapterInput>()
  const factory =
    (id: string): NativeEditorAdapter =>
    input => {
      captured.set(id, input)
      onCleanup(() => {
        retired(id)
      })
      createEffect(source, value => {
        observed(id, value)
      })
      return { pane: () => null, handle: () => ({}) }
    }
  const old = factory('old'),
    replacement = factory('replacement')
  cleanup.push(registerNativeEditorAdapter('retiring-adapter', old))
  const removeAlias = registerNativeEditorAdapter('retiring-alias', old)
  cleanup.push(removeAlias)
  const session = {
    tab: { id: 'session', kind: 'retiring-adapter' }
  } as import('../../../app/workbench/editor/editorDefinitions').EditorSession
  const input = {
    kind: () => session.tab.kind,
    key: () => 'session-key',
    session: () => session,
    context: () => null,
    props: () => ({}),
    loading: () => false,
    error: () => null,
    isCurrent: (owner: typeof session, key: string) => owner === session && key === 'session-key',
    retry() {},
    binding: { publishPane() {} }
  } as NativePaneAdapterInput
  const adapter = scope.run(() => useNativeEditorAdapters(input))
  flush()
  expect(adapter.ownsSession(session, 'session-key')).toBe(true)
  const removeReplacement = registerNativeEditorAdapter('retiring-adapter', replacement)
  cleanup.push(removeReplacement)
  expect(captured.get('old')!.isCurrent(session, 'session-key')).toBe(false)
  expect(adapter.ownsSession(session, 'session-key')).toBe(false)
  expect(retired).not.toHaveBeenCalled()
  flush()
  expect(adapter.ownsSession(session, 'session-key')).toBe(true)

  removeAlias()
  expect(retired).toHaveBeenCalledExactlyOnceWith('old')
  removeReplacement()
  expect(captured.get('replacement')!.isCurrent(session, 'session-key')).toBe(false)
  expect(adapter.ownsSession(session, 'session-key')).toBe(false)
  expect(retired.mock.calls.flat()).toEqual(['old', 'replacement'])
  flush()
  observed.mockClear()
  publish(1)
  flush()
  expect(observed).not.toHaveBeenCalled()
  expect(adapter.native()).toBe(false)
})

it('revokes the previous application immediately while keeping its canonical session opaque', async () => {
  const { createNativeEditorRegistrations } = await import('../../editor/nativeRegistrations')
  const first = createNativeEditorRegistrations(),
    second = createNativeEditorRegistrations()
  cleanup.push(() => {
    first.dispose()
    second.dispose()
  })
  const retired = vi.fn(),
    inputs: NativePaneAdapterInput[] = []
  const factory: NativeEditorAdapter = input => {
    inputs.push(input)
    onCleanup(retired)
    return { pane: () => null, handle: () => ({}) }
  }
  first.install({ adapters: { image: factory } })
  second.install({ adapters: { image: factory } })
  const session = {
    tab: { id: 'retained', kind: 'image' },
    resources: [{ identity: 'canonical' }]
  } as unknown as import('../../../app/workbench/editor/editorDefinitions').EditorSession
  let accepted = first
  const [version, publish] = createSignal(0)
  const registry = () => {
    version()
    return accepted
  }
  const scope = createLifetime()
  cleanup.push(scope.dispose)
  const native = scope.run(() =>
    useNativeEditorAdapters(
      {
        kind: () => 'image',
        key: () => 'retained-key',
        session: () => session,
        context: () => null,
        props: () => ({}),
        loading: () => false,
        error: () => null,
        isCurrent: owner => owner === session,
        retry() {},
        binding: { publishPane() {} }
      } as unknown as NativePaneAdapterInput,
      registry
    )
  )
  flush()
  expect(native.ownsSession(session, 'retained-key')).toBe(true)
  accepted = second
  publish(1)
  expect(inputs[0]!.isCurrent(session, 'retained-key')).toBe(false)
  expect(native.ownsSession(session, 'retained-key')).toBe(false)
  expect(retired).not.toHaveBeenCalled()
  flush()
  expect(retired).toHaveBeenCalledOnce()
  expect(inputs[1]!.session()).toBe(session)
  expect(native.ownsSession(session, 'retained-key')).toBe(true)
  scope.dispose()
  expect(second.hasAdapter('image')).toBe(true)
})
