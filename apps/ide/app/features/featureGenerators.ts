/**
 * Feature kinds whose files are generated rather than copied (authored
 * templates), contributed by IDE features to Create Feature's planner, its
 * tab, Explorer Duplicate and the agent's ListFeatures/CreateFeature alike.
 * A generator's bases have source `template`. None ship yet.
 */
import type { FeatureGenerator } from '~/project/featurePlanning'

export const featureGenerators: readonly FeatureGenerator[] = []
