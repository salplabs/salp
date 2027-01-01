import { createEffect, createSignal } from '@solidjs/signals'
import { expect, it, vi } from 'vitest'
import { whenSettled } from '~/runtime/settled'
import type { EditorSession } from '../../../app/workbench/editor/editorDefinitions'
import type { EditorPaneHandle } from '../../../app/workbench/editor/editorRegistry'
import { createPreviewResource } from '../../../app/workbench/resources/editorResources'
import { showSession } from '../../runtime/editor/sessionPane.fixture'
import type { ModelPaneModel } from './contracts'
import { modelPane } from './modelPane'

it('waits for its session, and stays the same while only its surroundings change', async () => {
  const preview = createPreviewResource('preview:model', () => {})
  const session = {
    tab: { id: 'model', kind: 'model-edit', path: 'RP/model.geo.json' },
    resources: [preview],
    viewState: {}
  } as unknown as EditorSession
  const [readonly, setReadonly] = createSignal(true)
  const [chrome, setChrome] = createSignal<EditorPaneHandle | null>(null)
  const changes = vi.fn()
  const shown = showSession({ createPane: modelPane }, null, {
    services() {
      void chrome()?.canUndo?.()
      return { readonly: readonly() }
    },
    emit: changes
  })
  try {
    expect(shown.pane()).toBeNull()
    shown.select(session)
    await whenSettled()
    const first = shown.pane()!
    const model = shown.model<ModelPaneModel>()
    expect(model.props()).toMatchObject({ path: 'RP/model.geo.json', previewResource: preview })
    const [canUndo, setCanUndo] = createSignal(false)
    const connected: EditorPaneHandle = { canUndo }
    const disconnect = model.commands.connect(connected, undefined)
    await whenSettled()
    expect(shown.handle()).toBe(connected)
    setChrome(shown.handle())
    const published = vi.fn()
    shown.run(() => createEffect(model.props, published, { defer: true }))
    await whenSettled()
    setCanUndo(true)
    await whenSettled()
    expect(shown.pane()).toBe(first)
    expect(published).not.toHaveBeenCalled()
    expect(model.props().readonly).toBe(true)
    setReadonly(false)
    await whenSettled()
    expect(shown.pane()).toBe(first)
    expect(shown.handle()).toBe(connected)
    expect(published).toHaveBeenCalledOnce()
    expect(model.props().readonly).toBe(false)
    shown.select(null)
    await whenSettled()
    expect(shown.pane()).toBeNull()
    expect(model.commands.isCurrent()).toBe(false)
    model.callbacks()?.onStateChange?.({} as never)
    expect(changes).not.toHaveBeenCalled()
    disconnect()
    shown.select(session)
    await whenSettled()
    expect(shown.pane()).not.toBe(first)
    expect(shown.model<ModelPaneModel>().props().path).toBe('RP/model.geo.json')
  } finally {
    shown.dispose()
    preview.dispose()
  }
})
