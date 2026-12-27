import { beforeEach, describe, expect, it, vi } from 'vitest'
import { trackLifetimes } from '../../../test/lifetimes'
import { whenSettled } from '~/runtime/settled'
import { createBiomeTintPreview } from './biomeTintPreview'
import { useBiomeTintPreviewState } from './biomeTintPreviewState'
import { builtInVanillaBiomeTints } from './model/vanillaBiomePalette'
import { loadBiomeTintCatalog, type BiomeTintCatalog } from './model/biomeTint'
import { resolveBiomeTints } from './model/biomeTintResolver'

vi.mock('./model/biomeTint', async importOriginal => ({
  ...(await importOriginal<object>()),
  loadBiomeTintCatalog: vi.fn()
}))
vi.mock('./model/biomeTintResolver', async importOriginal => ({
  ...(await importOriginal<object>()),
  resolveBiomeTints: vi.fn()
}))

const newLifetime = trackLifetimes()
const tints = builtInVanillaBiomeTints()
const catalog: BiomeTintCatalog = { tints, files: [] }
const grass = tints.find(tint => tint.category === 'grass')!
const water = tints.find(tint => tint.category === 'water')!
function fixture() {
  const owner = newLifetime()
  return owner.run(() => {
    const context = {}
    const preferences = useBiomeTintPreviewState(
      () => context,
      () => 'textures/blocks/grass_top.png'
    )
    const calls: string[] = []
    const preview = createBiomeTintPreview({
      preferences,
      loaded: () => calls.push('loaded'),
      fallback: () => calls.push('fallback'),
      settled: () => calls.push('settled')
    })
    return { preferences, preview, calls }
  })
}
beforeEach(() => {
  vi.mocked(loadBiomeTintCatalog).mockReset().mockResolvedValue(catalog)
  vi.mocked(resolveBiomeTints)
    .mockReset()
    .mockResolvedValue({
      atlasKeys: [{ key: 'grass', texture: 'textures/blocks/grass_top.png' }],
      usages: []
    })
})

describe('biome preview palette discovery', () => {
  it('defers project discovery and retains a valid saved selection', async () => {
    const { preferences, preview, calls } = fixture()
    preferences.selectedBiomeTintId[1](grass.id)
    preferences.enabled[1](true)
    const context = { listFiles: vi.fn(() => []), revision: () => 7 }
    expect(await preview.refreshBiomeTints(context, 'grass.png', () => true)).toBe(true)
    expect(vi.mocked(loadBiomeTintCatalog).mock.calls[0]?.[0]).toMatchObject({
      listFiles: undefined,
      cacheKey: context,
      revision: { value: 7 }
    })
    expect(vi.mocked(resolveBiomeTints).mock.calls[0]?.[0]).toMatchObject({ cacheKey: context })
    expect(preview.inferredBiomeTintCategory[0]()).toBe('grass')
    expect(preferences.selectedBiomeTintId[0]()).toBe(grass.id)
    expect(preferences.enabled[0]()).toBe(true)
    expect(calls).toEqual(['loaded', 'settled'])
    await preview.refreshBiomeTints(context, 'grass.png', () => true, true)
    expect(vi.mocked(loadBiomeTintCatalog).mock.calls[1]?.[0].listFiles).toBe(context.listFiles)
  })

  it('repairs an enabled selection against the new category and the inferred category on reset', async () => {
    const { preferences, preview } = fixture()
    await preview.refreshBiomeTints(null, 'grass.png', () => true)
    preferences.selectedBiomeTintId[1](grass.id)
    preferences.enabled[1](true)
    await whenSettled()
    expect(preview.selectedBiomeTint()?.id).toBe(grass.id)
    preview.setBiomeTintCategoryOverride('water')
    await whenSettled()
    expect(preview.visibleBiomeTints()[0]?.id).toBe(water.id)
    expect(preview.selectedBiomeTint()?.id).toBe(water.id)
    expect(preferences.enabled[0]()).toBe(false)
    preview.setBiomeTintCategoryOverride(null)
    await whenSettled()
    expect(preview.selectedBiomeTint()?.id).toBe(grass.id)
  })

  it('filters exact usages and repairs unavailable selections without applying category overrides', async () => {
    const { preferences, preview } = fixture()
    preferences.selectedBiomeTintId[1](water.id)
    preferences.enabled[1](true)
    vi.mocked(resolveBiomeTints).mockResolvedValue({
      atlasKeys: [{ key: 'grass', texture: 'grass.png' }],
      usages: [
        {
          blockIdentifier: 'demo:grass',
          blockPath: 'block.json',
          materialInstance: '*',
          atlasKey: 'grass',
          texturePath: 'grass.png',
          tintMethod: 'grass',
          sourcePointer: '/minecraft:block/components/minecraft:material_instances/*'
        }
      ]
    })
    await preview.refreshBiomeTints(null, 'grass.png', () => true)
    await whenSettled()
    expect(preview.visibleBiomeTints().every(tint => tint.category === 'grass')).toBe(true)
    expect(preferences.selectedBiomeTintId[0]()).toBe(grass.id)
    expect(preferences.enabled[0]()).toBe(false)
    preview.setBiomeTintCategoryOverride('water')
    expect(preferences.categoryOverride[0]()).toBeNull()
  })

  it('keeps a newer request pending when a superseded answer arrives and honors caller retirement', async () => {
    const { preview, calls } = fixture()
    const first = Promise.withResolvers<BiomeTintCatalog>(),
      second = Promise.withResolvers<BiomeTintCatalog>()
    vi.mocked(loadBiomeTintCatalog)
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)
    const older = preview.refreshBiomeTints(null, 'old.png', () => true)
    let current = true
    const newer = preview.refreshBiomeTints(null, 'new.png', () => current)
    first.resolve(catalog)
    expect(await older).toBe(false)
    expect(preview.biomeTintLoading[0]()).toBe(true)
    expect(calls).toEqual([])
    current = false
    second.resolve(catalog)
    expect(await newer).toBe(false)
    expect(calls).toEqual([])
    expect(preview.biomeTintUsages[0]()).toEqual([])
  })

  it('restores the built-in palette on failure and applies fallback before settling', async () => {
    const { preferences, preview, calls } = fixture()
    preferences.selectedBiomeTintId[1](grass.id)
    preferences.enabled[1](true)
    preferences.categoryOverride[1]('water')
    vi.mocked(loadBiomeTintCatalog).mockRejectedValue(new Error('Unavailable catalog'))
    expect(await preview.refreshBiomeTints(null, 'textures/blocks/grass_top.png', () => true)).toBe(
      true
    )
    expect(preview.biomeTints[0]()).toEqual(tints)
    expect(preferences.selectedBiomeTintId[0]()).toBeNull()
    expect(preferences.enabled[0]()).toBe(false)
    expect(preferences.categoryOverride[0]()).toBeNull()
    expect(preview.biomeTintError[0]()).toBe('Unavailable catalog')
    expect(preview.biomeTintLoading[0]()).toBe(false)
    expect(calls).toEqual(['fallback', 'settled'])
  })
})
