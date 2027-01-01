import { expect, it, vi } from 'vitest'
import { createPreviewPasses } from './passes'

it('draws no geometry of an entity that stopped while it loaded', async () => {
  const found = Promise.withResolvers<string[]>()
  const viewer = { setGeometryPasses: vi.fn() }
  const release = vi.fn()
  const passes = createPreviewPasses(
    {
      props: {
        context: {
          requestLightningFind: () => found.promise,
          parseJsonc: async (text: string) => JSON.parse(text),
          readText: async () =>
            JSON.stringify({
              'minecraft:geometry': [{ description: { identifier: 'geometry.wool' }, bones: [] }]
            })
        }
      },
      viewerSession: { snapshot: () => viewer }
    } as never,
    {
      subject: { groupedGeometries: () => [] },
      owner: { textureFiles: () => ['wool.png'] },
      textures: {
        resolveTextureUrl: async () => ({
          url: 'blob:wool',
          loadedPath: 'wool.png',
          asset: { release }
        })
      },
      lookups: { reportMissing: vi.fn() }
    } as never
  )
  const wool = {
    controller: 'controller.render.wool',
    geometry: 'geometry.wool',
    textures: ['wool'],
    material: null
  }
  const loading = passes.applyEntityPasses([wool] as never)
  passes.releaseEntityPasses()
  found.resolve(['RP/models/wool.geo.json'])
  await loading
  expect(viewer.setGeometryPasses).not.toHaveBeenCalled()
  expect(release).toHaveBeenCalledOnce()

  await passes.applyEntityPasses([wool] as never)
  expect(viewer.setGeometryPasses).toHaveBeenCalledExactlyOnceWith([
    expect.objectContaining({ controller: wool.controller })
  ])
})
