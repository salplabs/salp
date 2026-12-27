import type { EditorActionAdapter } from '~/workbench/editor/editorDefinitions'
import {
  createRuntimeLocalActionGroups,
  markGroupsRequiresEditorFocus
} from '~/workbench/editor/localActionSources'
import type { EditorPanelActionState } from '~/workbench/panels/editorPanels'
import type { PreviewCameraView } from '~/shared/preview/previewContracts'
import {
  createParticleEditorActions,
  particlePanelLayoutState,
  type ParticleEditorActionState
} from './particleActions'
import { isParticleView } from './particleViews'

export const particleActionAdapter: EditorActionAdapter<ParticleEditorActionState> = {
  getState: viewState => {
    const panels = particlePanelLayoutState(
      viewState.panels as Partial<EditorPanelActionState> | null | undefined
    )
    return {
      view: isParticleView(viewState.view) ? viewState.view : 'recipe',
      panels,
      projection: viewState.projection as ParticleEditorActionState['projection'],
      ready: viewState.ready as boolean | undefined,
      playing: Boolean(viewState.playing ?? true),
      time: Number(viewState.time ?? 0),
      cameraView: (viewState.cameraView ?? 'perspective') as PreviewCameraView,
      texturePath: (viewState.texturePath ?? null) as string | null,
      diagnostics: viewState.diagnostics as ParticleEditorActionState['diagnostics'],
      previewSettings: viewState.previewSettings as ParticleEditorActionState['previewSettings']
    }
  },
  writeState: (viewState, state) => {
    Object.assign(viewState, {
      view: state.view,
      panels: state.panels,
      playing: state.playing,
      ready: state.ready,
      projection: state.projection,
      time: state.time,
      cameraView: state.cameraView,
      texturePath: state.texturePath,
      previewSettings: state.previewSettings
    })
  },
  createGroups: (context, state) => [
    ...markGroupsRequiresEditorFocus(createParticleEditorActions(state, context.pane ?? null)),
    ...createRuntimeLocalActionGroups(context)
  ],
  createSettingsGroups: () => createParticleEditorActions(particleActionAdapter.getState({}), null)
}
