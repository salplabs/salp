import { createWorldStudioSource } from '~/features/voxel-studio/adapters/worldStudioSourceModel'
import { worldSessionDefinition } from '../worldSessionDefinition'
import { editorParts } from '~/workbench/editor/defineEditor'
import { SpatialEditor } from '~/features/structure/ui/SpatialEditor'
import { spatialPane } from '~/features/structure/ui/spatialPane'

export const worldParts = editorParts({
  session: worldSessionDefinition,
  createPane: pane => spatialPane(pane, createWorldStudioSource),
  component: SpatialEditor
})
