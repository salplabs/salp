import { beforeAll } from 'vitest'

/**
 * Importing every feature module transforms most of the IDE. A cold module
 * cache on a busy machine can take longer than the 10s default hook timeout.
 */
const FEATURE_LOAD_TIMEOUT_MS = 60_000

// Load concrete features after each test file has installed its transport mocks.
beforeAll(async () => {
  const { createIdeComposition } = await import('~/features/composeIdeContributions')
  const { installIdeComposition, ideContributions } =
    await import('~/workbench/editor/ideComposition')
  // Most editor tests assert synchronous contracts; opt into loading in tests only.
  installIdeComposition(createIdeComposition)
  const contributions = ideContributions()
  await Promise.all(contributions.listFeatureIds().map(id => contributions.loadFeature(id)))
}, FEATURE_LOAD_TIMEOUT_MS)
