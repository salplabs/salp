import { type VoxelPreviewContext } from '~/features/voxel-studio/studioContracts'
import {
  type EditorSessionFactoryContext,
  type SessionDefinition
} from '~/workbench/editor/editorDefinitions'
import { voxelActionAdapter } from '~/features/voxel-studio/studioActions'
import { studioControlGroups } from '~/features/voxel-studio/studioControls'
import { acquireJigsawPreviewResource, acquireStructureResource } from '../structureResource'
import { acquireLinkedFiles } from '~/workbench/editor/linkedFiles'
import { type IdeStructureTab } from '../structureContracts'
import { parseVanillaResourcePath } from '@salplabs/ide-runtime/vanilla-resource'
import { createStructureStudioSource } from '~/features/voxel-studio/adapters/structureStudioSourceModel'
import { editorParts } from '~/workbench/editor/defineEditor'
import { SpatialEditor } from './SpatialEditor'
import { spatialPane } from './spatialPane'

import '~/features/voxel-studio/studioContracts'

function createStructureSession(context: EditorSessionFactoryContext<IdeStructureTab>) {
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

export const structureSessionDefinition = {
  kind: 'structure',
  createViewState: () => ({
    selectedLayer: 'primary'
  }),
  createSession: createStructureSession,
  controls: studioControlGroups,
  actionAdapter: structureActionAdapter
} satisfies SessionDefinition<IdeStructureTab>

export const structureParts = editorParts({
  session: structureSessionDefinition,
  createPane: pane => spatialPane(pane, createStructureStudioSource),
  component: SpatialEditor
})
