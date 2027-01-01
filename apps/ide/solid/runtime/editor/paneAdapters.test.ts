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

import { ideContributions } from '../../../app/workbench/editor/ideCompositionStore'
import { usePaneAdapters } from './paneAdapters'
import type { PaneAdapter, PaneAdapterInput } from '~/workbench/editor/paneInput'
import type { EditorPane } from '~/workbench/editor/editorPane'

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
    vi.fn<PaneAdapter>(() => {
      expect(getContext(service)).toBe('workbench')
      onCleanup(() => retired(message))
      return {
        pane: createSignal<EditorPane | null>({ type: 'loading', key: message, message })[0],
        handle: () => null
      }
    })
  const selected = factory('selected'),
    unused = factory('unused')
  cleanup.push(ideContributions().paneRegistrations.registerAdapter('demand-unused', unused))
  const scope = createLifetime()
  cleanup.push(() => scope.dispose())
  const state = scope.run(() => {
    setContext(service, 'workbench')
    const [kind, setKind] = createSignal<string | null>('demand-selected')
    const input = {
      kind,
      key: createMemo(() => kind() ?? ''),
      session: () => null,
      context: () => null,
      props: createSignal({})[0],
      loading: () => false,
      error: () => null,
      isCurrent: () => true,
      retry: vi.fn(),
      binding: { showPane: vi.fn() }
    } as unknown as PaneAdapterInput
    return { setKind, native: usePaneAdapters(input) }
  })!
  expect(state.native.hasAdapter()).toBe(false)
  expect(unused).not.toHaveBeenCalled()
  cleanup.push(ideContributions().paneRegistrations.registerAdapter('demand-selected', selected))
  cleanup.push(ideContributions().paneRegistrations.registerAdapter('demand-related', selected))
  flush()
  expect(state.native.pane()?.key).toBe('selected')
  expect(selected).toHaveBeenCalledOnce()
  state.setKind(() => 'demand-related')
  flush()
  expect(selected).toHaveBeenCalledOnce()
  state.setKind(() => 'demand-unused')
  flush()
  expect(unused).toHaveBeenCalledOnce()
  state.setKind(() => 'demand-selected')
  flush()
  expect(selected).toHaveBeenCalledOnce()
  expect(retired).not.toHaveBeenCalled()
  scope.dispose()
  expect(retired.mock.calls.flat().sort()).toEqual(['selected', 'unused'])
  cleanup.push(
    ideContributions().paneRegistrations.registerAdapter('demand-late', factory('disposed'))
  )
  expect(retired).toHaveBeenCalledTimes(2)
  expect(capture.events).toEqual([])
})

it('publishes native adapter graph updates directly', () => {
  let publish!: (pane: EditorPane | null) => void
  const scope = createLifetime()
  cleanup.push(() => scope.dispose())
  cleanup.push(
    ideContributions().paneRegistrations.registerAdapter('native-graph-output', () => {
      const [pane, setPane] = createSignal<EditorPane | null>(null)
      publish = setPane
      return { pane, handle: () => null }
    })
  )
  const binding = { showPane: vi.fn() }
  const native = scope.run(() =>
    usePaneAdapters({
      kind: () => 'native-graph-output',
      key: () => 'native-graph',
      session: () => null,
      context: () => null,
      props: createSignal({})[0],
      loading: () => false,
      error: () => null,
      isCurrent: () => true,
      retry: vi.fn(),
      binding
    } as unknown as PaneAdapterInput)
  )!
  flush()
  const next: EditorPane = { type: 'loading', key: 'native', message: 'Native publication' }
  publish(next)
  flush()
  expect(native.pane()).toBe(next)
  expect(binding.showPane).toHaveBeenLastCalledWith(next)
})

it('revokes replaced factories immediately and disposes them only after their final registration leaves', () => {
  const scope = createLifetime()
  cleanup.push(scope.dispose)
  const retired = vi.fn()
  const [source, publish] = createSignal(0)
  const observed = vi.fn()
  const captured = new Map<string, PaneAdapterInput>()
  const factory =
    (id: string): PaneAdapter =>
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
  cleanup.push(ideContributions().paneRegistrations.registerAdapter('retiring-adapter', old))
  const removeAlias = ideContributions().paneRegistrations.registerAdapter('retiring-alias', old)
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
    binding: { showPane() {} }
  } as PaneAdapterInput
  const adapter = scope.run(() => usePaneAdapters(input))
  flush()
  expect(adapter.ownsSession(session, 'session-key')).toBe(true)
  const removeReplacement = ideContributions().paneRegistrations.registerAdapter(
    'retiring-adapter',
    replacement
  )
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
  expect(adapter.hasAdapter()).toBe(false)
})

it('revokes the previous application immediately while keeping its canonical session opaque', async () => {
  const { createPaneRegistrations } = await import('~/workbench/editor/paneRegistrations')
  const first = createPaneRegistrations(),
    second = createPaneRegistrations()
  cleanup.push(() => {
    first.dispose()
    second.dispose()
  })
  const retired = vi.fn(),
    inputs: PaneAdapterInput[] = []
  const factory: PaneAdapter = input => {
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
    usePaneAdapters(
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
        binding: { showPane() {} }
      } as unknown as PaneAdapterInput,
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
