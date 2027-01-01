import { isToolId } from '@salplabs/editor-texture/sprite'
import type { EditorActionAdapter } from '~/workbench/editor/editorDefinitions'
import { markGroupsRequiresEditorFocus } from '~/workbench/editor/localActionSources'
import { storedActionState } from '~/workbench/editor/editorActionAdapters'
import { editorPanelsOf } from '~/workbench/editorPanels/editorPanelLayoutCache'
import { textureCreateTargetForPath } from '~/workbench/creation/textureCreateTarget'
import { isBiomeTintAlbedoPath } from '~/features/biome'
import { createTextureEditorActions, type TextureActionState } from './textureActions'
import { hasTextureClipboard } from '@salplabs/editor-texture'
import { storedTgaView } from './studio/studioTgaView'

export const textureActionAdapter: EditorActionAdapter<TextureActionState> = {
  getState: (viewState, session) => {
    const view = storedActionState(viewState, 'textureView')
    const resource = session?.resources.find(
      entry => entry.kind === 'binary' || entry.kind === 'collection'
    ) as { isTextureSet?: boolean } | undefined
    const path = session?.tab.kind === 'image' ? session.tab.path : ''
    const blockTexture = !!path && textureCreateTargetForPath(path, 'file').mode === 'block'
    return {
      tool: isToolId(view.tool) ? view.tool : 'pencil',
      hasSelection: Boolean(view.hasSelection),
      clipboardReady: hasTextureClipboard(),
      showGrid: view.showGrid === undefined ? undefined : Boolean(view.showGrid),
      tilePreview: Boolean(view.tilePreview),
      hasAnimation: Boolean(view.hasAnimation ?? blockTexture),
      hasTextureSet: Boolean(view.hasTextureSet ?? resource?.isTextureSet),
      // Block albedo textures can always simulate a tint, before the studio has looked.
      hasBiomeTint: Boolean(view.hasBiomeTint ?? (blockTexture && isBiomeTintAlbedoPath(path))),
      tgaView: storedTgaView(viewState),
      panels: editorPanelsOf(viewState)
    }
  },
  writeState: (viewState, state) => {
    const view = storedActionState(viewState, 'textureView')
    viewState.textureView = {
      ...view,
      tool: state.tool,
      hasSelection: state.hasSelection,
      showGrid: state.showGrid,
      tilePreview: state.tilePreview,
      hasAnimation: state.hasAnimation,
      hasTextureSet: state.hasTextureSet,
      hasBiomeTint: state.hasBiomeTint,
      tgaView: state.tgaView
    }
  },
  createGroups: (context, state) =>
    markGroupsRequiresEditorFocus(createTextureEditorActions(state, context.pane ?? null)),
  createSettingsGroups: () =>
    createTextureEditorActions(
      {
        ...textureActionAdapter.getState({}),
        hasAnimation: true,
        hasTextureSet: true,
        hasBiomeTint: true,
        tgaView: 'normal'
      },
      null
    )
}
