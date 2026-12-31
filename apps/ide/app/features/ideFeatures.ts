/**
 * Single catalog of IDE feature descriptors. Composition, tests, and recovery
 * all read this list — do not restate feature ids elsewhere.
 */
import type { IdeFeatureDescriptor } from '~/workbench/editor/ideFeatureCatalog'
import { dialogueFeature } from './dialogue/dialogueFeature'
import { jsonFormFeature } from './json-form/jsonFormFeature'
import { particleFeature } from './particle/particleFeature'
import { serverPreviewFeature } from './serverPreview/serverPreviewFeature'
import { modelFeature } from './model/modelFeature'
import { textureFeature } from './texture/textureFeature'
import { flowFeature } from './flow/flowFeature'
import { spatialFeature } from './spatial/spatialFeature'
import { worldFeature } from './world/worldFeature'
import { biomeFeature } from './biome/biomeFeature'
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
  // Settings-only — no editor/panel body to hydrate.
  biomeFeature,
  textureAgentContribution,
  modelAgentContribution,
  particleAgentContribution,
  structureAgentContribution,
  modelCommandContribution
]
