import { worldDirectoryFromConfigValue } from '@salplabs/ide-runtime/browser'
import type {
  EditorActionAdapter,
  EditorSessionFactoryContext,
  EditorSessionSetup,
  SessionDefinition
} from '~/workbench/editor/editorDefinitions'
import { editorPanelsOf } from '~/workbench/panels/editorPanelLayoutCache'
import type { EditorResourceHandle } from '~/workbench/resources/editorResourceStore'
import { normalizeDocumentPath } from '~/workbench/editor/documentIdentity'
import {
  createRuntimeLocalActionGroups,
  markGroupsRequiresEditorFocus
} from '~/workbench/editor/localActionSources'
import '../voxel-studio/studioContracts'
import '../texture/textureContracts'
import {
  createVoxelStudioActions,
  type VoxelStudioActionState
} from '~/features/voxel-studio/studioActions'
import { studioToolOf } from '~/features/voxel-studio/engine/studioViewState'
import { studioControlGroups } from '~/features/voxel-studio/studioControls'
import { createWorldPreviewResource, type WorldPreviewResource } from './worldResource'
import type { IdeWorldTab } from './worldContracts'

export function createWorldPreviewSession(
  context: EditorSessionFactoryContext<IdeWorldTab>
): EditorSessionSetup {
  const { tab, resources } = context
  const { services } = resources
  const identity = `world:${normalizeDocumentPath(tab.path)}`
  const projectPath = services.project?.locationKey ?? ''
  const handle = resources.acquire(identity, () =>
    createWorldPreviewResource(identity, projectPath, tab.path, {
      webRoot: services.webProjectRoot,
      webWorldRoots: async () => {
        const source = await services.readExternalText('config.json')
        if (!source) return ['worlds']
        try {
          const parsed = await services.parseJsonc(source)
          const values = (parsed as { worlds?: unknown }).worlds
          if (Array.isArray(values)) {
            const roots = values
              .filter((value): value is string => typeof value === 'string')
              .map(worldDirectoryFromConfigValue)
              .filter((value): value is string => value !== null)
            if (roots.length > 0) return [...new Set(roots)]
          }
        } catch {
          // Fall back to the conventional worlds/ root.
        }
        return ['worlds']
      }
    })
  ) as EditorResourceHandle<WorldPreviewResource>
  return { resources: [handle], context: services.contexts.texture }
}

export const worldActionAdapter: EditorActionAdapter<VoxelStudioActionState> = {
  getState: (viewState, session) => ({
    panels: editorPanelsOf(viewState),
    tool: studioToolOf(viewState),
    editable: session?.tab.kind === 'world'
  }),
  writeState: () => undefined,
  createGroups: (context, state) =>
    markGroupsRequiresEditorFocus([
      ...createRuntimeLocalActionGroups(context),
      ...createVoxelStudioActions('world', state, context.pane ?? null)
    ]),
  createSettingsGroups: () =>
    createVoxelStudioActions('world', worldActionAdapter.getState({}), null)
}

export const worldSessionDefinition: SessionDefinition<IdeWorldTab> = {
  kind: 'world',
  createViewState: () => ({
    dimension: 'overworld'
  }),
  createSession: createWorldPreviewSession,
  controls: studioControlGroups,
  actionAdapter: worldActionAdapter
}
