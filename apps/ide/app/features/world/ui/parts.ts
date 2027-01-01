import { createWorldStudioSource } from '~/features/voxel-studio/adapters/worldStudioSourceModel'
import { worldSessionDefinition } from '~/features/world/worldSessionDefinition'
import { editorParts } from '~/workbench/editor/defineEditor'
import { SpatialEditor } from '../../structure/ui/SpatialEditor'
import { spatialPane } from '../../structure/ui/spatialPane'

export const worldParts = editorParts({
  session: worldSessionDefinition,
  createPane: pane => spatialPane(pane, createWorldStudioSource),
  component: SpatialEditor
})
