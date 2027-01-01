import type { IdeFeatureBody } from '~/workbench/editor/ideFeatureCatalog'
import { spatialStudio } from '../spatial/spatialFeatureContribution'
import { createWorldStudioSource } from '~/features/voxel-studio/adapters/worldStudioSourceModel'
import { VOXEL_STUDIO_PANEL_DESCRIPTORS } from '~/features/voxel-studio/studioPanels'
import { worldEditorDefinition } from '~/features/world/worldEditorDefinition'

export const worldFeatureContribution: IdeFeatureBody = {
  panes: spatialStudio('world', createWorldStudioSource),
  editors: [worldEditorDefinition],
  panels: () => VOXEL_STUDIO_PANEL_DESCRIPTORS
}
