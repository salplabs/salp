import { describe, expect, it } from 'vitest'
import { resolveFileIcon, resolveDirectoryIcon } from './packAppearance'

describe('theme-owned pack accents', () => {
  it.each([
    ['behaviorPack', 'BP/entities/demo.json', '--salp-pack-behavior'],
    ['resourcePack', 'RP/textures/demo.png', '--salp-pack-resource'],
    ['skinPack', 'SP/skins.json', '--salp-pack-skin'],
    ['worldTemplate', 'WT/level.dat', '--salp-pack-world']
  ])('uses the %s theme token for files and folders', (kind, path, token) => {
    expect(resolveFileIcon(path)).toMatchObject({ packTypeId: kind, color: `var(${token})` })
    expect(resolveDirectoryIcon(path.split('/')[0]!, false)).toMatchObject({
      packTypeId: kind,
      color: `var(${token})`
    })
  })
  it('retains catalog glyphs and honors custom pack roots', () => {
    expect(
      resolveFileIcon(
        'packs/gameplay/entities/demo.json',
        { behaviorPack: 'packs/gameplay' },
        'entity'
      )
    ).toMatchObject({
      icon: expect.any(String),
      fileTypeId: 'entity',
      color: 'var(--salp-pack-behavior)'
    })
    expect(resolveFileIcon('notes.txt').color).toBeUndefined()
  })
})
