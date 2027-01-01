import type { VoxelPreviewContext } from '~/features/voxel-studio/studioContracts'
import type {
  EditorSessionFactoryContext,
  EditorSessionSetup,
  SessionDefinition
} from '~/workbench/editor/editorDefinitions'
import '~/features/voxel-studio/studioContracts'
import { voxelActionAdapter } from '~/features/voxel-studio/studioActions'
import { studioControlGroups } from '~/features/voxel-studio/studioControls'
import { acquireJigsawPreviewResource, acquireStructureResource } from './structureResource'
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
  const project: VoxelPreviewContext = services.contexts.texture
  const vanilla = parseVanillaResourcePath(context.tab.path)
  const release = vanilla && { ...project, vanillaVersion: vanilla.version }
  return {
    resources,
    // The blocks of a vanilla structure are those of its own release, until it is imported.
    context: () => (parseVanillaResourcePath(context.tab.path) ? release : project)
  }
}

export const structureActionAdapter = voxelActionAdapter('structure')

export const structureSessionDefinition: SessionDefinition<IdeStructureTab> = {
  kind: 'structure',
  createViewState: () => ({
    selectedLayer: 'primary'
  }),
  createSession: createStructureSession,
  controls: studioControlGroups,
  actionAdapter: structureActionAdapter
}
