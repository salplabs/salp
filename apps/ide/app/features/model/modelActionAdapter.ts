import type { EditorActionAdapter } from '~/workbench/editor/editorDefinitions'
import { storedActionState } from '~/workbench/editor/editorActionAdapters'
import {
  createRuntimeLocalActionGroups,
  markGroupsRequiresEditorFocus
} from '~/workbench/editor/localActionSources'
import type { EditorPanelActionState } from '~/workbench/panels/editorPanels'
import type { ModelResource, ModelResourceState } from './modelEditorResource'
import { createModelEditorActions, type ModelEditActionState } from './modelActions'
import { restoreViewportSettings } from './runtime/useModelSelectionState'

export const modelActionAdapter: EditorActionAdapter<ModelEditActionState> = {
  getState: (viewState, session) => {
    const view = storedActionState(viewState, 'modelView')
    const resource = session?.resources.find(entry => entry.kind === 'collection') as
      | ModelResource
      | undefined
    const resourceState = resource?.value.value as ModelResourceState | null
    const selection = resourceState?.selection
    // The panel publishes its live selection with every state change; the
    // resource snapshot only updates on history commits and is a fallback.
    const liveKind = view.selectionKind
    const selectionKind: ModelEditActionState['selectionKind'] =
      liveKind === 'cube' || liveKind === 'bone' || liveKind === 'locator'
        ? liveKind
        : liveKind === null
          ? null
          : selection?.locator
            ? 'locator'
            : selection?.cube !== null && selection?.cube !== undefined
              ? 'cube'
              : selection?.bone
                ? 'bone'
                : null
    return {
      tool: (view.tool ?? 'select') as ModelEditActionState['tool'],
      panel: (view.sidePanel ?? 'none') as ModelEditActionState['panel'],
      outlinerCollapsed: Boolean(view.outlinerCollapsed ?? false),
      panels: view.layout as EditorPanelActionState | undefined,
      snap: Boolean(view.snap ?? false),
      hasSelection: selectionKind !== null,
      canAddToBone:
        typeof view.canAddToBone === 'boolean'
          ? view.canAddToBone
          : selection?.bone !== null && selection?.bone !== undefined,
      selectionKind,
      selectionCount:
        typeof view.selectionCount === 'number' ? view.selectionCount : selectionKind ? 1 : 0,
      canPaste: Boolean(view.canPaste),
      texturePath: (view.texturePath ?? null) as string | null,
      cameraView: (view.cameraView ?? 'perspective') as ModelEditActionState['cameraView'],
      viewport: restoreViewportSettings(view.viewport),
      animate: (view.animate ?? null) as ModelEditActionState['animate']
    }
  },
  writeState: (viewState, state) => {
    const view = storedActionState(viewState, 'modelView')
    viewState.modelView = {
      ...view,
      tool: state.tool,
      sidePanel: state.panel,
      outlinerCollapsed: state.outlinerCollapsed,
      layout: state.panels ?? view.layout,
      snap: state.snap,
      texturePath: state.texturePath,
      cameraView: state.cameraView,
      viewport: state.viewport ?? view.viewport,
      selectionKind: state.selectionKind ?? null,
      canAddToBone: state.canAddToBone,
      selectionCount: state.selectionCount,
      canPaste: state.canPaste,
      animate: state.animate
    }
  },
  createGroups: (context, state) =>
    markGroupsRequiresEditorFocus([
      ...createRuntimeLocalActionGroups(context),
      ...createModelEditorActions(state, context.pane ?? null)
    ]),
  createSettingsGroups: () => [
    ...createModelEditorActions(modelActionAdapter.getState({}), null),
    {
      id: 'model.opening',
      label: 'Model Studio',
      actions: [
        {
          id: 'edit.model',
          title: 'Edit Model',
          category: 'Model Studio',
          icon: 'i-lucide-cuboid',
          keywords: ['geometry', 'model', 'edit', 'rig']
        },
        {
          id: 'edit.animation',
          title: 'Edit Animation',
          category: 'Model Studio',
          icon: 'i-lucide-clapperboard',
          keywords: ['animation', 'edit', 'keyframe']
        },
        {
          id: 'preview.reload',
          title: 'Reload',
          category: 'Model Studio',
          icon: 'i-lucide-refresh-cw',
          defaultKeybind: { key: 'r', primary: true }
        }
      ]
    }
  ]
}
