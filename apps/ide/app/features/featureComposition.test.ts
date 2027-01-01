import { describe, expect, it, vi } from 'vite-plus/test'
import { composeIdeEditorContexts } from './featureComposition'

describe('featureComposition', () => {
  it('lends structures the images of the project without the texture studio', () => {
    const texture = { id: 'image' }
    const contexts = composeIdeEditorContexts({
      model: { id: 'model' },
      texture: texture as never,
      particle: { id: 'particle' },
      textureActions: { updatePreview: vi.fn(), requestSetup: vi.fn() },
      project: () => ({}),
      controller: () => ({ sources: { active: true } as never })
    })
    expect(contexts.structure).toBe(texture)
    expect(contexts.texture).not.toBe(texture)
    expect(contexts.texture).toMatchObject(texture)
    expect(contexts.model).toEqual({ id: 'model' })
    expect(contexts.particle).toEqual({ id: 'particle' })
  })
})
