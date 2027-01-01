// @vitest-environment node
import { expect, it, vi } from 'vitest'

it('imports native feature declarations without an installed application and activates each application independently', async () => {
  // A fresh module graph has no installed composition. Import side effects would
  // fail here or reach another application's global registry before validation.
  vi.resetModules()
  const { ideContributions } = await import('~/workbench/editor/ideCompositionStore')
  expect(ideContributions).toThrow(/not installed/)
  await Promise.all([
    import('./texture/textureFeatureContribution'),
    import('./model/modelFeatureContribution'),
    import('./particle/particleFeatureContribution'),
    import('./json-form/jsonFormFeatureContribution'),
    import('./flow/flowFeatureContribution'),
    import('./dialogue/dialogueFeatureContribution'),
    import('./serverPreview/serverPreviewFeatureContribution'),
    import('./spatial/spatialFeatureContribution'),
    import('./world/worldFeatureContribution'),
    import('./workbenchPaneAdapters'),
    import('./workbenchPaneRenderers')
  ])
  expect(ideContributions).toThrow(/not installed/)
  const { createIdeComposition } = await import('./ideFeatures')
  const first = createIdeComposition(),
    second = createIdeComposition()
  try {
    expect(first.contributions.paneRegistrations.hasAdapter('image')).toBe(false)
    expect(second.contributions.paneRegistrations.hasAdapter('image')).toBe(false)
    await first.contributions.loadEditor('image')
    expect(first.contributions.paneRegistrations.hasAdapter('image')).toBe(true)
    expect(second.contributions.paneRegistrations.hasAdapter('image')).toBe(false)
    await second.contributions.loadEditor('image')
    first.dispose()
    expect(first.contributions.paneRegistrations.renderer('texture')).toBeUndefined()
    expect(second.contributions.paneRegistrations.renderer('texture')).toBeDefined()
  } finally {
    first.dispose()
    second.dispose()
  }
})
