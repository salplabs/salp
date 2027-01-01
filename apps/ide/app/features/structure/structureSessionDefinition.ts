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
import { createStructureTab, type IdeStructureTab } from './structureContracts'
import { recoveryTabInput } from '~/workbench/editor/editorTabRecovery'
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
  // The service binding survives mode replacement and revokes foreign activations.
  let previous: StructurePreviewContext | null | undefined
  let revision: string | undefined
  let effective: StructurePreviewContext | null = null
  return {
    resources,
    context: () => {
      const value = services.getContext?.('structure') as StructurePreviewContext | null | undefined
      const vanilla = parseVanillaResourcePath(context.tab.path)
      if (value === previous && vanilla?.version.revision === revision) return effective
      previous = value
      revision = vanilla?.version.revision
      effective = value && vanilla ? { ...value, vanillaVersion: vanilla.version } : (value ?? null)
      return effective
    }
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
  recovery: {
    serializeTab: tab => ({ mode: tab.mode }),
    restoreTab: stored => {
      const input = recoveryTabInput(stored)
      return input
        ? createStructureTab({ ...input, mode: stored.mode === 'edit' ? 'edit' : 'preview' })
        : null
    },
    openDraft: draft =>
      draft.kind === 'binary' && /\.mcstructure$/i.test(draft.path)
        ? createStructureTab({ path: draft.path, mode: 'edit', preview: false })
        : null
  },
  createViewState: () => ({
    selectedLayer: 'primary'
  }),
  createSession: createStructureSession,
  controls: studioControlGroups,
  actionAdapter: structureActionAdapter
}
