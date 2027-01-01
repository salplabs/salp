/**
 * Single catalog of IDE feature descriptors. Composition, tests, and recovery
 * all read this list — do not restate feature ids elsewhere.
 */
import { IdeFeatureCatalog, type IdeFeatureDescriptor } from '~/workbench/editor/ideFeatureCatalog'
import type { IdeComposition } from '~/workbench/editor/ideComposition'
import { dialogueFeature } from './dialogueFeature'
import { jsonFormFeature } from './jsonFormFeature'
import { particleFeature } from './particleFeature'
import { serverPreviewFeature } from './serverPreviewFeature'
import { modelFeature } from './modelFeature'
import { textureFeature } from './textureFeature'
import { flowFeature } from './flowFeature'
import { spatialFeature } from './spatialFeature'
import { worldFeature } from './worldFeature'
import {
  modelAgentContribution,
  particleAgentContribution,
  structureAgentContribution,
  modelCommandContribution,
  textureAgentContribution,
  workbenchFeatureContribution
} from './ideEagerFeatures'

/**
 * Registration order is the Open With preference order for overlapping openers.
 * Eager entries activate fully; lazy descriptors register cold metadata immediately,
 * then load on editor or keybindings first use.
 */
export const ideFeatureDescriptors: readonly IdeFeatureDescriptor[] = [
  workbenchFeatureContribution,
  jsonFormFeature,
  flowFeature,
  spatialFeature,
  worldFeature,
  textureFeature,
  modelFeature,
  particleFeature,
  serverPreviewFeature,
  dialogueFeature,
  textureAgentContribution,
  modelAgentContribution,
  particleAgentContribution,
  structureAgentContribution,
  modelCommandContribution
]

/** Creates the feature catalog. The studios load on first use. */
export function createIdeComposition(
  features: readonly IdeFeatureDescriptor[] = ideFeatureDescriptors
): IdeComposition {
  const contributions = new IdeFeatureCatalog(features)
  return { contributions, dispose: () => contributions.dispose() }
}
