import { expect, it, vi } from 'vite-plus/test'
import { featureContexts } from './featureComposition'

it('adds what the texture studio asks the window for', () => {
  const requestSetup = vi.fn()
  const contexts = featureContexts({
    previews: { shared: { id: 'shared' } as never, project: null },
    textureActions: { requestSetup },
    isCurrent: () => true
  })
  expect(contexts).toMatchObject({
    model: { id: 'shared', requestModelAssets: expect.any(Function) },
    texture: { id: 'shared', parseTextureSet: expect.any(Function) },
    particle: { id: 'shared', requestLightningCacheData: expect.any(Function) }
  })
  const setup = { path: 'RP/a.png', width: 16, height: 16 }
  contexts.texture.actions!.requestSetup(setup)
  expect(requestSetup).toHaveBeenCalledExactlyOnceWith(setup)
})
