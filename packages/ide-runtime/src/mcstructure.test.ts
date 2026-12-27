import { describe, expect, it } from 'vite-plus/test'
import { validateMcstructurePath } from './mcstructure'

describe('mcstructure runtime paths', () => {
  it('confines structure files to the configured behavior-pack structures directory', () => {
    expect(
      validateMcstructurePath('BP/structures/house.mcstructure', { behaviorPackRoot: 'BP' })
    ).toBe('BP/structures/house.mcstructure')
    expect(
      validateMcstructurePath('BP/structures/castle/tower.mcstructure', { behaviorPackRoot: 'BP' })
    ).toBe('BP/structures/castle/tower.mcstructure')
  })

  it('rejects traversal, absolute paths, and files outside structures', () => {
    expect(() => validateMcstructurePath('../outside.mcstructure')).toThrow()
    expect(() => validateMcstructurePath('/BP/structures/house.mcstructure')).toThrow()
    expect(() =>
      validateMcstructurePath('BP/entities/house.mcstructure', { behaviorPackRoot: 'BP' })
    ).toThrow()
    expect(() =>
      validateMcstructurePath('BP/structures2/house.mcstructure', { behaviorPackRoot: 'BP' })
    ).toThrow()
    expect(() =>
      validateMcstructurePath('BP/structures/../house.mcstructure', { behaviorPackRoot: 'BP' })
    ).toThrow()
    expect(() =>
      validateMcstructurePath('BP/structures/house.nbt', { behaviorPackRoot: 'BP' })
    ).toThrow()
  })

  it('normalizes separators without weakening confinement', () => {
    expect(
      validateMcstructurePath('.\\BP\\structures\\house.mcstructure', { behaviorPackRoot: '.\\BP' })
    ).toBe('BP/structures/house.mcstructure')
  })
})
