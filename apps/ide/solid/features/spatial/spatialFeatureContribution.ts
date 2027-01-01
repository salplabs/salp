import { paneRenderer, type PaneContribution } from '~/workbench/editor/paneRegistrations'
import { SpatialEditor } from './SpatialEditor'
import { useSpatialPane } from '../../runtime/editor/spatial/useSpatialPane'
import type { IdeFeatureBody } from '~/workbench/editor/ideFeatureCatalog'
import type {
  CreateSpatialSource,
  SpatialResource
} from '~/features/voxel-studio/adapters/spatialSource'
import { createStructureStudioSource } from '~/features/voxel-studio/adapters/structureStudioSourceModel'
import {
  JIGSAW_PANEL_DESCRIPTORS,
  VOXEL_STUDIO_PANEL_DESCRIPTORS
} from '~/features/voxel-studio/studioPanels'
import { structureEditorDefinition } from '~/features/structure/structureEditorDefinition'

/** The pane for structure or world tabs. Both use the same studio. */
export function spatialStudio<Resource extends SpatialResource>(
  kind: 'structure' | 'world',
  createSource: CreateSpatialSource<Resource>
): PaneContribution {
  return {
    adapters: {
      // The cast is safe, because a tab of this kind always has a matching resource.
      [kind]: input => useSpatialPane(input, createSource as CreateSpatialSource)
    },
    renderers: { spatial: paneRenderer(SpatialEditor) }
  }
}

export const spatialFeatureContribution: IdeFeatureBody = {
  panes: spatialStudio('structure', createStructureStudioSource),
  editors: [structureEditorDefinition],
  panels: () => [
    ...VOXEL_STUDIO_PANEL_DESCRIPTORS,
    ...JIGSAW_PANEL_DESCRIPTORS.filter(panel => panel.id === 'parts')
  ]
}
