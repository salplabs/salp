import { describe, expect, it } from 'vitest'
import { initialFileContents } from './fileCreation'

describe('initial file contents', () => {
  it('starts JSON documents as empty objects', () => {
    expect(initialFileContents('BP/entities/cow.json')).toBe('{}')
    expect(initialFileContents('BP/entities/cow.JSONC')).toBe('{}')
  })

  it('starts material files with a material inheriting from vanilla', () => {
    for (const [path, key] of [
      ['RP/materials/Glow Effect.material', 'my_glow_effect:entity_alphatest'],
      // Not vanilla's `entity`, which every entity material inherits from.
      ['RP/materials/entity.material', 'my_entity:entity_alphatest']
    ] as const) {
      const { version, ...materials } = JSON.parse(initialFileContents(path)).materials
      expect(version).toBe('1.0.0')
      expect(Object.keys(materials)).toEqual([key])
    }
  })

  it('keeps non-JSON documents empty', () => {
    expect(initialFileContents('RP/texts/en_US.lang')).toBe('')
  })
})
