import { createMemo as createDerived, createSignal as createShallowCell } from '@solidjs/signals'
import { createLifetime as createOwnerScope } from '~/runtime/owner'
import { whenSettled as settledTick } from '~/runtime/settled'
import { expect, it, vi } from 'vitest'
import { createPreviewResource } from '../../../../app/workbench/resources/editorResources'
import type { EditorSession } from '../../../../app/workbench/editor/editorDefinitions'
import type {
  EditorPaneHandle,
  EditorPaneRenderContext
} from '../../../../app/workbench/editor/editorRegistry'
import type { NativePaneAdapterInput } from '../nativePaneInput'
import type { ModelPaneModel } from '../../../features/model/contracts'
import { useNativeModelPane } from './useNativeModelPane'

it('waits for canonical context and keeps ownership stable across chrome echoes and context recovery', async () => {
  const preview = createPreviewResource('preview:model', () => {})
  const session = createShallowCell<EditorSession | null>({
    tab: { id: 'model', kind: 'model-edit', path: 'RP/model.geo.json' },
    resources: [],
    viewState: {}
  } as unknown as EditorSession)
  const readonly = createShallowCell(true)
  const ready = createShallowCell(false)
  const chrome = createShallowCell<EditorPaneHandle | null>(null)
  const context = createDerived<EditorPaneRenderContext | null>(() => {
    void chrome[0]()?.capabilities?.model?.getTool?.()
    return ready[0]()
      ? ({ tab: session[0]()!.tab, session: session[0]()! } as EditorPaneRenderContext)
      : null
  })
  const changes = vi.fn()
  const props = createDerived(() =>
    context()
      ? {
          path: 'RP/model.geo.json',
          previewResource: preview,
          readonly: readonly[0](),
          onStateChange: changes
        }
      : {}
  )
  const scope = createOwnerScope()
  const adapter = scope.run(() =>
    useNativeModelPane({
      key: createDerived(() => session[0]()?.tab.id ?? ''),
      session: session[0],
      context,
      props,
      loading: () => false,
      error: () => null,
      isCurrent: (value: EditorSession, key: string) =>
        ready[0]() && value === session[0]() && key === value.tab.id,
      retry: vi.fn(),
      binding: {}
    } as unknown as NativePaneAdapterInput)
  )!
  try {
    expect(adapter.pane()).toBeNull()
    ready[1](true)
    await settledTick()
    const first = adapter.pane()!
    const model = first.model as ModelPaneModel
    expect(model.getSnapshot().props.path).toBe('RP/model.geo.json')
    const tool = createShallowCell('move')
    const connected: EditorPaneHandle = {
      capabilities: { model: { getTool: tool[0] } }
    } as EditorPaneHandle
    const disconnect = model.commands.connect(connected, undefined)
    chrome[1](adapter.handle())
    const published = vi.fn()
    const release = model.subscribe(published)
    tool[1]('rotate')
    await settledTick()
    expect(adapter.pane()).toBe(first)
    expect(published).not.toHaveBeenCalled()
    expect(model.getSnapshot().props.readonly).toBe(true)
    readonly[1](false)
    await settledTick()
    expect(adapter.pane()).toBe(first)
    expect(published).toHaveBeenCalledOnce()
    expect(model.getSnapshot().props.readonly).toBe(false)
    ready[1](false)
    await settledTick()
    expect(adapter.pane()).toBeNull()
    expect(model.commands.isCurrent()).toBe(false)
    model.commands.emit('state-change', {} as never)
    expect(changes).not.toHaveBeenCalled()
    disconnect()
    ready[1](true)
    await settledTick()
    expect(adapter.pane()).not.toBe(first)
    expect((adapter.pane()!.model as ModelPaneModel).getSnapshot().props.path).toBe(
      'RP/model.geo.json'
    )
    release()
  } finally {
    scope.dispose()
    preview.dispose()
  }
})
