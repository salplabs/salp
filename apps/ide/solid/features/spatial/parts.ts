import { structureSessionDefinition } from '~/features/structure/structureSessionDefinition'
import { createStructureStudioSource } from '~/features/voxel-studio/adapters/structureStudioSourceModel'
import { editorParts } from '~/workbench/editor/defineEditor'
import { SpatialEditor } from './SpatialEditor'
import { spatialPane } from './spatialPane'

export const structureParts = editorParts({
  session: structureSessionDefinition,
  createPane: pane => spatialPane(pane, createStructureStudioSource),
  component: SpatialEditor
})
