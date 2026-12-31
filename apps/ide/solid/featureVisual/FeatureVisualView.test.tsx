import { cleanup, render } from '@solidjs/testing-library'
import type { FeatureVisual } from '@salplabs/ide-runtime/protocol'
import { flush } from 'solid-js'
import { afterEach, expect, it, vi } from 'vitest'
import type { ThumbnailContext, ThumbnailDrawers } from '../../app/shared/preview/featureThumbnails'
import { FeatureVisualView } from './FeatureVisualView'

afterEach(cleanup)

const model = (geometry: string | null) =>
  ({
    type: 'model',
    owner: {
      path: 'RP/entity/pig.entity.json',
      kind: 'clientEntity',
      geometries: [{ identifier: 'geometry.pig', path: geometry }],
      texturePaths: [],
      animationPaths: [],
      unresolvedAnimationIdentifiers: [],
      unresolvedRenderControllerIdentifiers: []
    }
  }) as unknown as FeatureVisual

async function show(visual: FeatureVisual, drawers: ThumbnailDrawers = {}) {
  const context = {
    readBytes: () => Promise.reject(new Error('Missing')),
    readText: () => Promise.reject(new Error('Missing')),
    parseJsonc: async (text: string) => JSON.parse(text)
  } as unknown as ThumbnailContext
  const view = render(() => (
    <FeatureVisualView context={context} visual={visual} drawers={drawers} label="Preview of pig" />
  ))
  await new Promise(resolve => setTimeout(resolve, 20))
  flush()
  return view
}

it.each<[string, FeatureVisual, string]>([
  ['a geometry', model(null), 'Missing geometry: geometry.pig'],
  [
    'a sprite',
    { type: 'sprite', texturePath: 'RP/textures/items/egg.png' } as FeatureVisual,
    'Missing texture: textures/items/egg'
  ]
])('names %s it cannot draw', async (_, visual, text) => {
  const view = await show(visual)
  await vi.waitFor(() => {
    flush()
    expect(view.getByRole('status').textContent).toContain(text)
  })
})

it('says nothing over a complete model, and names a texture the model rests in', async () => {
  const dispose = vi.fn()
  const complete = await show(model('RP/models/pig.geo.json'), {
    modelView: async () => ({ dispose, missing: [] })
  })
  expect(complete.queryByRole('status')).toBeNull()
  complete.unmount()
  expect(dispose).toHaveBeenCalledOnce()

  const bare = await show(model('RP/models/pig.geo.json'), {
    modelView: async () => ({ dispose, missing: [{ kind: 'texture', name: 'textures/pig' }] })
  })
  expect(bare.getByRole('status').textContent).toContain('Missing texture: textures/pig')
})
