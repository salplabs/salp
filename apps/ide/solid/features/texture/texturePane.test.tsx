import { editorPanelLayoutCache } from '../../../app/workbench/panels/editorPanelLayoutCache'
import { createEditorPanelLayout } from '../../../app/workbench/panels/createEditorPanelLayout'
import { studioPanelDescriptors } from '../../../app/features/texture/studio/studioPanels'
import { createRoot, createSignal, flush } from 'solid-js'
import {
  createTextureTab,
  type TextureEditorContext
} from '../../../app/features/texture/textureContracts'
import { whenSettled as settledTick } from '~/runtime/settled'
import { expect, it, vi } from 'vitest'
import type { EditorSession } from '../../../app/workbench/editor/editorDefinitions'
import { showSession } from '../../runtime/editor/sessionPane.fixture'
import type { TexturePaneModel } from './contracts'
import { texturePane } from './texturePane'

it('retains native Texture panel layout when reopening the file with a fresh view', async () => {
  const cache = editorPanelLayoutCache()
  cache.clear('texture-cache-project')
  const mount = async (id: string, path = 'RP/textures/cached.png') => {
    const session = {
      workspaceKey: 'texture-cache-project',
      tab: { id, kind: 'image', path },
      resources: [],
      viewState: {}
    } as unknown as EditorSession
    const shown = showSession({ createPane: texturePane }, session)
    await settledTick()
    let dispose = () => {}
    // The studio builds its layout from the pane's cache exactly like this.
    const layout = createRoot(stop => {
      dispose = stop
      const memory = shown.model<TexturePaneModel>().commands.panelMemory
      return createEditorPanelLayout(
        () =>
          studioPanelDescriptors({ canAnimate: true, hasTextureSet: false, hasBiomeTint: true }),
        { memory }
      )
    })
    return {
      layout,
      dispose: () => {
        dispose()
        shown.dispose()
      }
    }
  }
  const first = await mount('texture-cache-first')
  let reopened: Awaited<ReturnType<typeof mount>> | undefined,
    isolated: Awaited<ReturnType<typeof mount>> | undefined
  try {
    first.layout.setSize('colors', 300)
    first.layout.setCollapsed('colors', true)
    first.layout.activate('biomeTint')
    flush()
    const expected = first.layout.snapshot()
    first.dispose()
    reopened = await mount('texture-cache-second')
    flush()
    expect(reopened.layout.snapshot()).toEqual(expected)
    isolated = await mount('texture-cache-other', 'RP/textures/another.png')
    flush()
    expect(isolated.layout.snapshot().collapsed.colors).toBeFalsy()
  } finally {
    first.dispose()
    reopened?.dispose()
    isolated?.dispose()
    cache.clear('texture-cache-project')
  }
})

it('asks its project to update and set up textures, and never shows one for reading as editable', async () => {
  const actions = { updatePreview: vi.fn(), requestSetup: vi.fn() }
  const texture = { readBytes: vi.fn(), actions } as unknown as TextureEditorContext
  const tab = createTextureTab({ path: 'RP/stone.png', objectUrl: 'blob:stone', mime: 'image/png' })
  const session = { tab, context: texture, resources: [], viewState: {} }
  const [readonly, setReadonly] = createSignal(false)
  const emit = vi.fn()
  const shown = showSession({ createPane: texturePane }, session as unknown as EditorSession, {
    services: () => ({ readonly: readonly() }),
    emit
  })
  try {
    await settledTick()
    const { props, callbacks } = shown.model<TexturePaneModel>()
    expect(props()).toMatchObject({ path: tab.path, objectUrl: tab.objectUrl })
    expect(props().context).toBe(texture)
    const payload = { path: tab.path, objectUrl: 'blob:updated' }
    callbacks()!.onTextureUpdated!(payload)
    callbacks()!.onTextureSetup!({ width: 16, height: 32 })
    expect(actions.updatePreview).toHaveBeenCalledExactlyOnceWith(payload)
    expect(actions.requestSetup).toHaveBeenCalledExactlyOnceWith({
      path: tab.path,
      width: 16,
      height: 32
    })
    expect(emit).not.toHaveBeenCalled()
    setReadonly(true)
    await settledTick()
    expect(props().context).toBeNull()
  } finally {
    shown.dispose()
  }
})
