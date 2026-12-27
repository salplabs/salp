import { editorSessionContext } from '~/workbench/editor/editorDefinitions'
import type {
  EditorActionAdapter,
  EditorSessionFactoryContext,
  EditorSessionSetup
} from '~/workbench/editor/editorDefinitions'
import type { EditorPaneDefinition } from '~/workbench/editor/editorRegistry'
import type { EditorPanelActionState } from '~/workbench/panels/editorPanels'
import {
  createRuntimeLocalActionGroups,
  markGroupsRequiresEditorFocus
} from '~/workbench/editor/localActionSources'
import '../voxel-studio/studioContracts'
import { voxelStudioPanelState } from '~/features/voxel-studio/studioPanels'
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
import { acquireLinkedFiles, linkedFilesOf } from '~/workbench/editor/linkedFiles'
import { createStructureTab } from './structureContracts'
import { recoveryTabInput } from '~/workbench/editor/editorTabRecovery'
import { parseVanillaResourcePath } from '@salpland/ide-runtime/vanilla-resource'

function createStructureSession(context: EditorSessionFactoryContext): EditorSessionSetup {
  if (context.tab.kind !== 'structure')
    throw new Error('Structure session factory received another tab kind.')
  const resources = /\.mcstructure$/i.test(context.tab.path)
    ? [acquireStructureResource(context.tab.path, context.resources, context.services)]
    : [
        acquireJigsawPreviewResource(context.tab.path, context.resources, context.services),
        acquireLinkedFiles(context)
      ]
  // The service binding survives mode replacement and revokes foreign activations.
  let previous: StructurePreviewContext | null | undefined
  let revision: string | undefined
  let effective: StructurePreviewContext | null = null
  return {
    resources,
    context: () => {
      const value = context.services.getContext?.('structure') as
        | StructurePreviewContext
        | null
        | undefined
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
    panels: voxelStudioPanelState(
      viewState.panelLayout as Partial<EditorPanelActionState> | undefined
    ),
    layer: viewState.selectedLayer === 'secondary' ? 'secondary' : 'primary',
    tool: studioToolOf(viewState),
    editable: session?.tab.kind === 'structure' && session.tab.mode === 'edit',
    inspectOnly: session?.tab.kind === 'structure' && !/\.mcstructure$/i.test(session.tab.path)
  }),
  writeState: (viewState, state) => {
    Object.assign(viewState, { selectedLayer: state.layer, panelLayout: state.panels })
  },
  createGroups: (context, state) =>
    markGroupsRequiresEditorFocus([
      ...createRuntimeLocalActionGroups(context),
      ...createVoxelStudioActions('structure', state, context.pane ?? null)
    ]),
  createSettingsGroups: () =>
    createVoxelStudioActions('structure', structureActionAdapter.getState({}), null)
}

export const structureEditorDefinition: EditorPaneDefinition = {
  type: 'structure',
  recovery: {
    serializeTab: tab => (tab.kind === 'structure' ? { mode: tab.mode } : {}),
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
  actionAdapter: structureActionAdapter as EditorActionAdapter<unknown>,
  getProps: context => {
    const tab = context.tab.kind === 'structure' ? context.tab : null
    return {
      path: tab?.path ?? '',
      mode: tab?.mode ?? 'preview',
      readonly: context.readonly,
      context: editorSessionContext<StructurePreviewContext>(context.session),
      resource: context.session.resources.find(resource => resource.kind === 'binary'),
      files: linkedFilesOf(context.session),
      viewState: context.viewState,
      onOpenPath: (path: string) =>
        context.actions.emit({ type: 'open-path', path, preview: false }),
      onOpenSource: (path: string) => context.actions.emit({ type: 'open-source', path }),
      class: 'h-full min-h-0'
    }
  }
}
