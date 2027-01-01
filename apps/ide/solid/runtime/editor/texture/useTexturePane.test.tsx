import { editorPanelLayoutCache } from '../../../../app/workbench/panels/editorPanelLayoutCache'
import { createEditorPanelLayout } from '../../../../app/workbench/panels/createEditorPanelLayout'
import { studioPanelDescriptors } from '../../../../app/features/texture/studio/studioPanels'
import { createRoot, flush } from 'solid-js'
import { createLifetime as createOwnerScope } from '~/runtime/owner'
import { whenSettled as settledTick } from '~/runtime/settled'
import { expect, it } from 'vitest'
import type { EditorSession } from '../../../../app/workbench/editor/editorDefinitions'
import type { EditorPaneRenderContext } from '../../../../app/workbench/editor/editorRegistry'
import type { TexturePaneModel } from '../../../features/texture/contracts'
import type { PaneAdapterInput } from '~/workbench/editor/paneInput'
import { useTexturePane } from './useTexturePane'

it('retains native Texture panel layout when reopening the file with a fresh view', async () => {
  const cache = editorPanelLayoutCache()
  cache.clear('texture-cache-project')
  const mount = async (id: string, path = 'RP/textures/cached.png') => {
    const scope = createOwnerScope()
    const session = {
      workspaceKey: 'texture-cache-project',
      tab: { id, kind: 'image', path },
      resources: []
    } as unknown as EditorSession
    const props = { path, viewState: {} }
    const context = { tab: session.tab } as EditorPaneRenderContext
    const adapter = scope.run(() =>
      useTexturePane({
        key: () => id,
        session: () => session,
        isCurrent: (value, key) => value === session && key === id,
        props: () => props,
        context: () => context,
        loading: () => false,
        error: () => null,
        retry() {},
        binding: {} as PaneAdapterInput['binding']
      })
    )!
    await settledTick()
    let dispose = () => {}
    // The studio builds its layout from the pane's cache exactly like this.
    const layout = createRoot(stop => {
      dispose = stop
      const memory = (adapter.pane()!.model as TexturePaneModel).commands.panelMemory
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
        scope.dispose()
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
