import { expect, it, vi } from 'vite-plus/test'
import { featureContexts } from './featureComposition'

it('adds what the texture studio asks the window for', () => {
  const requestSetup = vi.fn()
  const contexts = featureContexts({
    model: { id: 'model' } as never,
    image: { id: 'image' } as never,
    particle: { id: 'particle' } as never,
    textureActions: { requestSetup },
    isCurrent: () => true
  })
  expect(contexts).toMatchObject({
    model: { id: 'model' },
    texture: { id: 'image' },
    particle: { id: 'particle' }
  })
  const setup = { path: 'RP/a.png', width: 16, height: 16 }
  contexts.texture.actions!.requestSetup(setup)
  expect(requestSetup).toHaveBeenCalledExactlyOnceWith(setup)
})
