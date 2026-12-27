import type { EditorActionAdapter, EditorSession } from '~/workbench/editor/editorDefinitions'
import type { EditorPaneHandle, EditorToolbarSelect } from '~/workbench/editor/editorRegistry'
import type { ModelPreviewSelection } from './types'
import {
  createRuntimeLocalActionGroups,
  markGroupsRequiresEditorFocus
} from '~/workbench/editor/localActionSources'

/** Viewer selection belongs to its session, including when the pane is inactive. */
export const modelPreviewActionAdapter: EditorActionAdapter<ModelPreviewSelection | null> = {
  getState: view => (view.previewSelection as ModelPreviewSelection | null) ?? null,
  writeState: (view, selection) => {
    view.previewSelection = selection
  },
  createGroups: context =>
    markGroupsRequiresEditorFocus([
      ...createRuntimeLocalActionGroups(context),
      {
        id: 'model.preview',
        label: 'Model Studio',
        displayMode: 'expanded',
        actions: [
          {
            id: 'preview.reload',
            title: 'Reload',
            tooltip: 'Reload preview',
            icon: 'i-lucide-refresh-cw',
            category: 'Model Studio',
            defaultKeybind: { key: 'r', primary: true },
            run: context.onReloadPreview
          }
        ]
      }
    ])
}

/** Shared viewer composition reuses Model selectors without teaching the shell their meaning. */
export function modelPreviewControls(
  session: EditorSession,
  pane: EditorPaneHandle | null
): EditorToolbarSelect[] {
  const selection = modelPreviewActionAdapter.getState(session.viewState)
  if (!selection) return []
  const controls: EditorToolbarSelect[] = []
  if (selection.geometries.length > 1)
    controls.push({
      id: 'model.geometry',
      label: 'Geometry',
      value: selection.selectedGeometry,
      items: selection.geometries.map(value => ({ label: value, value })),
      select: value => pane?.capabilities?.model?.selectGeometry?.(value)
    })
  if (selection.textures.length > 1)
    controls.push({
      id: 'model.texture',
      label: 'Texture',
      value: selection.selectedTexture,
      items: selection.textures.map(value => ({ label: value.split('/').pop() ?? value, value })),
      select: value => pane?.capabilities?.model?.selectTexture?.(value)
    })
  return controls
}
