import { lspLanguageIdFromPath } from '~/workbench/codeEditor/editorLanguage'
import { whenSettled } from '~/runtime/settled'
import { createLifetime } from '~/runtime/owner'
import { createMemo, createSignal, createEffect, untrack } from '@solidjs/signals'
import { editorPanelLayoutCache } from '../../../../app/workbench/panels/editorPanelLayoutCache'
import { flush, OBSERVE } from 'solid-js'
import { describe, expect, it, vi } from 'vitest'
import type { EditorPaneRenderContext } from '../../../../app/workbench/editor/editorRegistry'
import type { EditorSession } from '../../../../app/workbench/editor/editorDefinitions'
import type { NativePaneAdapterInput } from '../nativePaneInput'
import type { FlowModel } from '../../../features/flow/contracts'
import { flowFixture } from './testFixture'
import { useNativeFlowPane } from './useNativeFlowPane'

function createAdapter(input: NativePaneAdapterInput) {
  return useNativeFlowPane({
    ...input,
    isCurrent: (session, key) =>
      untrack(() => input.session() === session && input.key() === key && !!input.context())
  })
}

describe('native Flow pane owner', () => {
  it('notifies canonical toolbar bindings and retires old commands without replacing borrowed resources', async () => {
    const first = await flowFixture({ documentKey: 'first' }),
      second = await flowFixture({ documentKey: 'second' })
    first.dispose()
    second.dispose()
    const capture = OBSERVE!.diagnostics.capture()
    const scope = createLifetime()
    const key = createSignal('first')
    const values = createSignal<Record<string, unknown>>(first.props)
    const session = createSignal({
      tab: { id: 'first', kind: 'flow' },
      resources: [first.source, first.layout]
    } as unknown as EditorSession)
    const input = {
      key: createMemo(() => key[0]()),
      session: session[0],
      context: createMemo(() => ({ tab: session[0]().tab }) as EditorPaneRenderContext),
      props: createMemo(() => values[0]()),
      loading: () => false,
      error: () => null,
      retry() {},
      binding: {}
    } as NativePaneAdapterInput
    const adapter = scope.run(() => createAdapter(input))!
    let inspector = false
    scope.run(() =>
      createEffect(
        () => adapter.handle()?.panels?.state?.open.inspector === true,
        value => {
          inspector = value
        }
      )
    )
    try {
      await new Promise(resolve => setTimeout(resolve, 0))
      flush()
      await whenSettled()
      expect(inspector).toBe(true)
      const retired = adapter.pane()!.model as FlowModel
      retired.commands.panels.setOpen('inspector', false)
      flush()
      await whenSettled()
      expect(inspector).toBe(false)
      values[1](() => second.props)
      session[1](
        () =>
          ({
            tab: { id: 'second', kind: 'flow' },
            resources: [second.source, second.layout]
          }) as unknown as EditorSession
      )
      key[1](() => 'second')
      await new Promise(resolve => setTimeout(resolve, 0))
      flush()
      const sourceBefore = first.source.source.value
      expect(await retired.commands.call('addEvent', 'demo:retired')).toBeUndefined()
      const current = adapter.pane()!.model as FlowModel
      expect(await current.commands.call('addEvent', 'demo:current')).toBe(true)
      expect(first.source.source.value).toBe(sourceBefore)
      expect(JSON.parse(second.source.source.value)['minecraft:entity'].events).toHaveProperty(
        'demo:current'
      )
      scope.dispose()
      expect(await current.commands.call('addEvent', 'demo:disposed')).toBeUndefined()
      // Disposing a presentation leaves both canonical resource owners usable.
      await first.source.flush()
      await second.source.flush()
      expect(capture.events).toEqual([])
    } finally {
      scope.dispose()
      capture.stop()
    }
  })
})

it('waits for canonical context and resource props before admitting a restored session', async () => {
  const fixture = await flowFixture({ documentKey: 'restored' })
  fixture.dispose()
  const scope = createLifetime()
  const session = createSignal({
    tab: { id: 'restored', kind: 'flow' },
    resources: [fixture.source, fixture.layout]
  } as unknown as EditorSession)
  const context = createSignal<EditorPaneRenderContext | null>(null)
  const values = createSignal<Record<string, unknown>>({})
  const adapter = scope.run(() =>
    createAdapter({
      key: createMemo(() => 'restored'),
      session: session[0],
      context: createMemo(() => context[0]()),
      props: createMemo(() => values[0]()),
      loading: () => false,
      error: () => null,
      retry() {},
      binding: {}
    } as NativePaneAdapterInput)
  )!
  try {
    expect(adapter.pane()).toBeNull()
    values[1](() => fixture.props)
    expect(adapter.pane()).toBeNull()
    context[1](() => ({ tab: session[0]().tab }) as EditorPaneRenderContext)
    await new Promise(resolve => setTimeout(resolve, 0))
    flush()
    const first = adapter.pane()!.model as FlowModel
    expect(first.getSnapshot().filePath).toBe(fixture.props.filePath)
    expect(first.getSnapshot().graph.nodes.some(node => node.kind === 'event')).toBe(true)
    context[1](() => null)
    await whenSettled()
    expect(adapter.pane()).toBeNull()
    expect(await first.commands.call('addEvent', 'demo:stale')).toBeUndefined()
    context[1](() => ({ tab: session[0]().tab }) as EditorPaneRenderContext)
    await new Promise(resolve => setTimeout(resolve, 0))
    flush()
    const restored = adapter.pane()!.model as FlowModel
    expect(await restored.commands.call('addEvent', 'demo:ready')).toBe(true)
    expect(JSON.parse(fixture.source.source.value)['minecraft:entity'].events).toHaveProperty(
      'demo:ready'
    )
  } finally {
    scope.dispose()
  }
})

it('settles canonical toolbar and view-state feedback without repeatedly republishing Flow state', async () => {
  const fixture = await flowFixture({ documentKey: 'feedback' })
  fixture.dispose()
  const scope = createLifetime()
  const session = createSignal({
    tab: { id: 'feedback', kind: 'flow' },
    resources: [fixture.source, fixture.layout]
  } as unknown as EditorSession)
  const currentHandle =
    createSignal<ReturnType<ReturnType<typeof useNativeFlowPane>['handle']>>(null)
  const saved = createSignal<Record<string, unknown>>({})
  const services = createSignal<Record<string, unknown>>({})
  let projections = 0
  let writes = 0
  const values = createMemo<Record<string, unknown>>(() => {
    // Canonical services sample the native handle when projecting component
    // props. Both that notification and persisted state can replace the props.
    void currentHandle[0]()?.panels?.state?.open.inspector
    projections++
    if (projections > 100) throw new Error('Flow canonical props feedback did not settle')
    return {
      ...fixture.props,
      ...services[0](),
      viewState: saved[0](),
      onStateChange(state: Record<string, unknown>) {
        writes++
        if (writes > 100) throw new Error('Flow state feedback did not settle')
        saved[1](() => state)
      }
    }
  })
  const adapter = scope.run(() =>
    createAdapter({
      key: createMemo(() => 'feedback'),
      session: session[0],
      context: createMemo(() => ({ tab: session[0]().tab }) as EditorPaneRenderContext),
      props: values,
      loading: () => false,
      error: () => null,
      retry() {},
      binding: {}
    } as NativePaneAdapterInput)
  )!
  scope.run(() =>
    createEffect(adapter.handle, value => {
      currentHandle[1](value)
    })
  )
  try {
    await new Promise(resolve => setTimeout(resolve, 0))
    flush()
    await whenSettled()
    const model = adapter.pane()!.model as FlowModel
    model.commands.panels.setOpen('inspector', false)
    flush()
    await whenSettled()
    flush()
    await whenSettled()
    const settled = { projections, writes }
    for (let turn = 0; turn < 3; turn++) {
      flush()
      await whenSettled()
    }
    expect({ projections, writes }).toEqual(settled)
    expect(writes).toBe(1)
    expect(model.getSnapshot().panels.state.open.inspector).toBe(false)

    expect(await model.commands.call('addEvent', 'demo:feedback')).toBe(true)
    flush()
    expect(model.getSnapshot().graph.nodes.some(node => node.summary === 'demo:feedback')).toBe(
      true
    )
    await adapter.handle()!.undo?.()
    flush()
    expect(model.getSnapshot().graph.nodes.some(node => node.summary === 'demo:feedback')).toBe(
      false
    )
    expect(writes).toBeGreaterThan(settled.writes)

    const createClient = () => ({
      release: vi.fn(),
      open: vi.fn(function (this: { release(): void }) {
        return this.release
      }),
      documents: { flush: vi.fn() },
      languageIdForPath: (path: string) => lspLanguageIdFromPath(path),
      project: {
        toFileUri: (path: string) => `file:///${path}`,
        documentOf: () => fixture.source.document
      }
    })
    const first = createClient()
    const second = createClient()
    const uri = 'file:///BP/entities/demo.json'
    services[1](() => ({ lspClient: first, lspUri: uri }))
    await whenSettled()
    flush()
    expect(first.open).toHaveBeenCalledWith(uri, 'json', fixture.source.document)
    services[1](() => ({ lspClient: second, lspUri: uri, readonly: true }))
    await whenSettled()
    flush()
    expect(first.release).toHaveBeenCalledTimes(first.open.mock.calls.length)
    expect(second.open).toHaveBeenCalledWith(uri, 'json', fixture.source.document)
    expect(model.getSnapshot().readonly).toBe(true)
  } finally {
    scope.dispose()
  }
})

it('restores Flow panels for the canonical file rather than the old view or document slot', async () => {
  const fixture = await flowFixture()
  fixture.dispose()
  const cache = editorPanelLayoutCache()
  cache.clear('flow-cache-project')
  const mount = async (id: string, path = fixture.props.filePath) => {
    const scope = createLifetime()
    const session = createSignal({
      workspaceKey: 'flow-cache-project',
      tab: { id, kind: 'flow', path },
      resources: [fixture.source, fixture.layout]
    } as unknown as EditorSession)
    const props = { ...fixture.props, documentKey: id, filePath: path, viewState: {} }
    const adapter = scope.run(() =>
      createAdapter({
        key: createMemo(() => id),
        session: session[0],
        context: createMemo(() => ({ tab: session[0]().tab }) as EditorPaneRenderContext),
        props: createMemo(() => props),
        loading: () => false,
        error: () => null,
        retry() {},
        binding: {}
      } as NativePaneAdapterInput)
    )!
    await whenSettled()
    return { scope, model: adapter.pane()!.model as FlowModel }
  }
  const first = await mount('flow-cache-first')
  let reopened: Awaited<ReturnType<typeof mount>> | undefined,
    isolated: Awaited<ReturnType<typeof mount>> | undefined
  try {
    first.model.commands.panels.setSize('inspector', 390)
    first.model.commands.panels.setCollapsed('inspector', true)
    // Commands persist the canonical draft immediately; the first publication
    // can still be held while the controller's initial async reads settle.
    await vi.waitFor(() => {
      flush()
      expect(first.model.getSnapshot().panels.state).toMatchObject({
        sizes: { inspector: 390 },
        collapsed: { inspector: true }
      })
    })
    const expected = first.model.getSnapshot().panels.state
    first.scope.dispose()
    reopened = await mount('flow-cache-second')
    flush()
    expect(reopened.model.getSnapshot().panels.state).toEqual(expected)
    isolated = await mount('flow-cache-other', 'BP/entities/other.json')
    flush()
    expect(isolated.model.getSnapshot().panels.state).toMatchObject({
      sizes: { inspector: 320 },
      collapsed: { inspector: false }
    })
  } finally {
    first.scope.dispose()
    reopened?.scope.dispose()
    isolated?.scope.dispose()
    cache.clear('flow-cache-project')
  }
})
