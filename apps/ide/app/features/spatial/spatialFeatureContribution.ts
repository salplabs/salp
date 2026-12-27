import {
  nativeRenderer,
  type NativeEditorContribution
} from '../../../solid/editor/nativeRegistrations'
import { SpatialEditor } from '../../../solid/features/spatial/SpatialEditor'
import { useNativeSpatialPane } from '../../../solid/runtime/editor/spatial/useNativeSpatialPane'
import type { IdeFeatureBody } from '~/workbench/editor/ideFeatureCatalog'
import {
  JIGSAW_PANEL_DESCRIPTORS,
  VOXEL_STUDIO_PANEL_DESCRIPTORS
} from '../voxel-studio/studioPanels'
import { structureEditorDefinition } from '../structure/structureEditorDefinition'
import { worldEditorDefinition } from '../world/worldEditorDefinition'

/** Shared voxel-studio presentation leased once for both spatial editor kinds. */
const spatialNativeEditors: NativeEditorContribution = {
  adapters: {
    structure: useNativeSpatialPane,
    world: useNativeSpatialPane
  },
  renderers: { spatial: nativeRenderer(SpatialEditor) }
}

/** Full spatial contribution — world and structure share one studio registration. */
export const spatialFeatureContribution: IdeFeatureBody = {
  native: spatialNativeEditors,
  editors: [structureEditorDefinition, worldEditorDefinition],
  panels: () => [
    ...VOXEL_STUDIO_PANEL_DESCRIPTORS,
    ...JIGSAW_PANEL_DESCRIPTORS.filter(panel => panel.id === 'parts')
  ]
}
