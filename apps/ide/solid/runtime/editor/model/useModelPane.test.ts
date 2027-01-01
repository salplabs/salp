import { createEffect, createMemo, createSignal } from '@solidjs/signals'
import { createLifetime as createOwnerScope } from '~/runtime/owner'
import { whenSettled as settledTick } from '~/runtime/settled'
import { expect, it, vi } from 'vitest'
import { createPreviewResource } from '../../../../app/workbench/resources/editorResources'
import type { EditorSession } from '../../../../app/workbench/editor/editorDefinitions'
import type {
  EditorPaneHandle,
  EditorPaneRenderContext
} from '../../../../app/workbench/editor/editorRegistry'
import type { PaneAdapterInput } from '~/workbench/editor/paneInput'
import type { ModelPaneModel } from '../../../features/model/contracts'
import { useModelPane } from './useModelPane'

it('waits for canonical context and keeps ownership stable across chrome echoes and context recovery', async () => {
  const preview = createPreviewResource('preview:model', () => {})
  const session = {
    tab: { id: 'model', kind: 'model-edit', path: 'RP/model.geo.json' },
    resources: [],
    viewState: {}
  } as unknown as EditorSession
  const [readonly, setReadonly] = createSignal(true)
  const [hasPreview, setHasPreview] = createSignal(false)
  const [ready, setReady] = createSignal(false)
  const [chrome, setChrome] = createSignal<EditorPaneHandle | null>(null)
  const context = createMemo<EditorPaneRenderContext | null>(() => {
    void chrome()?.canUndo?.()
    return ready() ? ({ tab: session.tab, session } as EditorPaneRenderContext) : null
  })
  const changes = vi.fn()
  const props = createMemo(() =>
    context()
      ? {
          path: 'RP/model.geo.json',
          previewResource: hasPreview() ? preview : undefined,
          readonly: readonly(),
          onStateChange: changes
        }
      : {}
  )
  const scope = createOwnerScope()
  const adapter = scope.run(() =>
    useModelPane({
      key: () => session.tab.id,
      session: () => session,
      context,
      props,
      loading: () => false,
      error: () => null,
      isCurrent: (value, key) => ready() && value === session && key === value.tab.id,
      retry: vi.fn(),
      binding: {} as PaneAdapterInput['binding']
    })
  )!
  try {
    expect(adapter.pane()).toBeNull()
    setReady(true)
    await settledTick()
    expect(adapter.pane()).toBeNull()
    setHasPreview(true)
    await settledTick()
    const first = adapter.pane()!
    const model = first.model as ModelPaneModel
    expect(model.props().path).toBe('RP/model.geo.json')
    const [canUndo, setCanUndo] = createSignal(false)
    const connected: EditorPaneHandle = { canUndo }
    const disconnect = model.commands.connect(connected, undefined)
    await settledTick()
    expect(adapter.handle()).toBe(connected)
    setChrome(adapter.handle())
    const published = vi.fn()
    scope.run(() => createEffect(model.props, published, { defer: true }))
    await settledTick()
    setCanUndo(true)
    await settledTick()
    expect(adapter.pane()).toBe(first)
    expect(published).not.toHaveBeenCalled()
    expect(model.props().readonly).toBe(true)
    setReadonly(false)
    await settledTick()
    expect(adapter.pane()).toBe(first)
    expect(adapter.handle()).toBe(connected)
    expect(published).toHaveBeenCalledOnce()
    expect(model.props().readonly).toBe(false)
    setReady(false)
    await settledTick()
    expect(adapter.pane()).toBeNull()
    expect(model.commands.isCurrent()).toBe(false)
    model.callbacks()?.onStateChange?.({} as never)
    expect(changes).not.toHaveBeenCalled()
    disconnect()
    setReady(true)
    await settledTick()
    expect(adapter.pane()).not.toBe(first)
    expect((adapter.pane()!.model as ModelPaneModel).props().path).toBe('RP/model.geo.json')
  } finally {
    scope.dispose()
    preview.dispose()
  }
})
