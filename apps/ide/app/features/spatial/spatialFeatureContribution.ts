import {
  nativeRenderer,
  type NativeEditorContribution
} from '../../../solid/editor/nativeRegistrations'
import { SpatialEditor } from '../../../solid/features/spatial/SpatialEditor'
import { useNativeSpatialPane } from '../../../solid/runtime/editor/spatial/useNativeSpatialPane'
import type { IdeFeatureBody } from '~/workbench/editor/ideFeatureCatalog'
import type { CreateSpatialSource, SpatialResource } from '../voxel-studio/adapters/spatialSource'
import { createStructureStudioSource } from '../voxel-studio/adapters/structureStudioSourceModel'
import {
  JIGSAW_PANEL_DESCRIPTORS,
  VOXEL_STUDIO_PANEL_DESCRIPTORS
} from '../voxel-studio/studioPanels'
import { structureEditorDefinition } from '../structure/structureEditorDefinition'

/** The studio that structures and worlds share, for tabs of one kind and the blocks they show. */
export function spatialStudio<Resource extends SpatialResource>(
  kind: 'structure' | 'world',
  createSource: CreateSpatialSource<Resource>
): NativeEditorContribution {
  return {
    adapters: {
      // A tab only ever has a resource of its kind.
      [kind]: input => useNativeSpatialPane(input, createSource as CreateSpatialSource)
    },
    renderers: { spatial: nativeRenderer(SpatialEditor) }
  }
}

export const spatialFeatureContribution: IdeFeatureBody = {
  native: spatialStudio('structure', createStructureStudioSource),
  editors: [structureEditorDefinition],
  panels: () => [
    ...VOXEL_STUDIO_PANEL_DESCRIPTORS,
    ...JIGSAW_PANEL_DESCRIPTORS.filter(panel => panel.id === 'parts')
  ]
}
