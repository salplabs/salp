import { expect, it } from 'vitest'
import { animationEditorDataPath, layerFilePathFor } from './studioFiles'

it('keeps the files of the studios in the project, outside the packs', () => {
  expect(animationEditorDataPath('RP/animations/test.animation.json')).toBe(
    'salp/animation-curves/RP/animations/test.animation.json'
  )
  expect(animationEditorDataPath('../outside.json')).not.toContain('../')
  expect(layerFilePathFor('RP/textures/blocks/x.png')).toBe(
    'art/layers/RP/textures/blocks/x.png.layers'
  )
})
