import { expect, it } from 'vitest'
import { supportsParticlePreviewType } from './particleKinds'

it('previews only a resolved particle file type', () => {
  expect(supportsParticlePreviewType('particle')).toBe(true)
  expect(supportsParticlePreviewType(null)).toBe(false)
  expect(supportsParticlePreviewType('clientEntity')).toBe(false)
})
