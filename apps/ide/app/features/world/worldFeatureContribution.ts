import type { IdeFeatureBody } from '~/workbench/editor/ideFeatureCatalog'
import { spatialStudio } from '../spatial/spatialFeatureContribution'
import { createWorldStudioSource } from '../voxel-studio/adapters/worldStudioSourceModel'
import { VOXEL_STUDIO_PANEL_DESCRIPTORS } from '../voxel-studio/studioPanels'
import { worldEditorDefinition } from './worldEditorDefinition'

export const worldFeatureContribution: IdeFeatureBody = {
  native: spatialStudio('world', createWorldStudioSource),
  editors: [worldEditorDefinition],
  panels: () => VOXEL_STUDIO_PANEL_DESCRIPTORS
}
