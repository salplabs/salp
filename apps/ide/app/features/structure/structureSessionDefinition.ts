import type {
  EditorActionAdapter,
  EditorSessionFactoryContext,
  EditorSessionSetup,
  SessionDefinition
} from '~/workbench/editor/editorDefinitions'
import { editorPanelsOf } from '~/workbench/panels/editorPanelLayoutCache'
import {
  createRuntimeLocalActionGroups,
  markGroupsRequiresEditorFocus
} from '~/workbench/editor/localActionSources'
import '../voxel-studio/studioContracts'
import {
  createVoxelStudioActions,
  type VoxelStudioActionState
} from '~/features/voxel-studio/studioActions'
import { studioControlGroups } from '~/features/voxel-studio/studioControls'
import { studioToolOf } from '~/features/voxel-studio/engine/studioViewState'
import {
  acquireJigsawPreviewResource,
  acquireStructureResource,
  type StructurePreviewContext
} from './structureResource'
import { acquireLinkedFiles } from '~/workbench/editor/linkedFiles'
import type { IdeStructureTab } from './structureContracts'
import { parseVanillaResourcePath } from '@salplabs/ide-runtime/vanilla-resource'

function createStructureSession(
  context: EditorSessionFactoryContext<IdeStructureTab>
): EditorSessionSetup {
  const resources = /\.mcstructure$/i.test(context.tab.path)
    ? [acquireStructureResource(context.tab.path, context.resources)]
    : [
        acquireJigsawPreviewResource(context.tab.path, context.resources),
        acquireLinkedFiles(context)
      ]
  const { services } = context.resources
  const project: StructurePreviewContext = services.contexts.texture
  const vanilla = parseVanillaResourcePath(context.tab.path)
  const release = vanilla && { ...project, vanillaVersion: vanilla.version }
  return {
    resources,
    // The blocks of a vanilla structure are those of its own release, until it is imported.
    context: () => (parseVanillaResourcePath(context.tab.path) ? release : project)
  }
}

export const structureActionAdapter: EditorActionAdapter<VoxelStudioActionState> = {
  getState: (viewState, session) => ({
    panels: editorPanelsOf(viewState),
    layer: viewState.selectedLayer === 'secondary' ? 'secondary' : 'primary',
    tool: studioToolOf(viewState),
    editable: session?.tab.kind === 'structure' && session.tab.mode === 'edit',
    inspectOnly: session?.tab.kind === 'structure' && !/\.mcstructure$/i.test(session.tab.path)
  }),
  writeState: (viewState, state) => {
    viewState.selectedLayer = state.layer
  },
  createGroups: (context, state) =>
    markGroupsRequiresEditorFocus([
      ...createRuntimeLocalActionGroups(context),
      ...createVoxelStudioActions('structure', state, context.pane ?? null)
    ]),
  createSettingsGroups: () =>
    createVoxelStudioActions('structure', structureActionAdapter.getState({}), null)
}

export const structureSessionDefinition: SessionDefinition<IdeStructureTab> = {
  kind: 'structure',
  createViewState: () => ({
    selectedLayer: 'primary'
  }),
  createSession: createStructureSession,
  controls: studioControlGroups,
  actionAdapter: structureActionAdapter
}
