import { cleanup, render } from '@solidjs/testing-library'
import type { FeatureVisual } from '@salplabs/ide-runtime/protocol'
import { flush } from 'solid-js'
import { afterEach, expect, it, vi } from 'vitest'
import type { ThumbnailContext, ThumbnailDrawers } from '../../app/shared/preview/featureThumbnails'
import { FeatureVisualView } from './FeatureVisualView'

vi.mock('../../app/shared/image/imageCodec', async importOriginal => ({
  ...(await importOriginal<typeof import('../../app/shared/image/imageCodec')>()),
  decodeImageBytes: async () => {
    throw new Error('Bad PNG')
  }
}))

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

function show(visual: FeatureVisual, drawers: ThumbnailDrawers = {}, bytes?: Uint8Array) {
  const context = {
    readBytes: async () => {
      if (bytes) return bytes
      throw new Error('Missing')
    },
    readText: () => Promise.reject(new Error('Missing')),
    parseJsonc: async (text: string) => JSON.parse(text)
  } as unknown as ThumbnailContext
  return render(() => (
    <FeatureVisualView context={context} visual={visual} drawers={drawers} label="Preview of pig" />
  ))
}

it.each<[string, FeatureVisual, string]>([
  ['a geometry', model(null), 'Missing geometry: geometry.pig'],
  [
    'a sprite',
    { type: 'sprite', texturePath: 'RP/textures/items/egg.png' } as FeatureVisual,
    'Missing texture: textures/items/egg'
  ]
])('names %s it cannot draw', async (_, visual, text) => {
  expect((await show(visual).findByRole('status')).textContent).toContain(text)
})

it('distinguishes a damaged sprite from a missing file', async () => {
  const view = show(
    { type: 'sprite', texturePath: 'RP/textures/items/egg.png' },
    {},
    new Uint8Array([0])
  )
  expect((await view.findByRole('status')).textContent).toContain(
    'Unreadable texture: textures/items/egg'
  )
})

it('names the geometry when the model drawer cannot read it', async () => {
  const view = show(model('RP/models/pig.geo.json'), {
    modelView: async ({ context }) => {
      await context.readText('RP/models/pig.geo.json')
      return null
    }
  })
  expect((await view.findByRole('status')).textContent).toContain(
    'Unreadable geometry: geometry.pig'
  )
})

it('says nothing over a complete model, and names a texture the model rests in', async () => {
  const dispose = vi.fn()
  const complete = show(model('RP/models/pig.geo.json'), {
    modelView: async () => ({ dispose, missing: [] })
  })
  await vi.waitFor(() => {
    flush()
    expect(complete.getByRole('img').classList.contains('opacity-0')).toBe(false)
  })
  expect(complete.queryByRole('status')).toBeNull()
  complete.unmount()
  expect(dispose).toHaveBeenCalledOnce()

  const bare = show(model('RP/models/pig.geo.json'), {
    modelView: async () => ({ dispose, missing: [{ kind: 'texture', name: 'textures/pig' }] })
  })
  expect((await bare.findByRole('status')).textContent).toContain('Missing texture: textures/pig')
})
