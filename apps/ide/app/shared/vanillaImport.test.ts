import { describe, expect, it } from 'vitest'
import {
  planVanillaImport,
  vanillaImportSources,
  vanillaImportTarget,
  vanillaImportWrites,
  vanillaPickerFiles
} from './vanillaImport'

const roots = { behaviorPack: 'packs/BP', resourcePack: 'packs/RP/' }

describe('vanilla import planning', () => {
  it('maps canonical paths into the project pack roots', () => {
    expect(vanillaImportTarget('behavior_pack/entities/pig.json', roots)).toBe(
      'packs/BP/entities/pig.json'
    )
    expect(vanillaImportTarget('resource_pack/textures/entity/pig/pig.png', roots)).toBe(
      'packs/RP/textures/entity/pig/pig.png'
    )
    expect(
      vanillaImportTarget('resource_pack/entity/pig.entity.json', { behaviorPack: 'BP' })
    ).toBeNull()
    expect(vanillaImportTarget('skin_pack/skins.json', roots)).toBeNull()
  })

  it('imports the seed and every indexed group member once', () => {
    const group = {
      seedPath: 'behavior_pack/entities/pig.json',
      seedIdentifier: 'minecraft:pig',
      members: [
        {
          path: 'behavior_pack/entities/pig.json',
          kind: 'entity',
          role: 'seed',
          identifiers: ['minecraft:pig']
        },
        {
          path: 'resource_pack/entity/pig.entity.json',
          kind: 'clientEntity',
          role: 'connected',
          identifiers: ['minecraft:pig']
        },
        {
          path: 'resource_pack/entity/pig.entity.json',
          kind: 'clientEntity',
          role: 'connected',
          identifiers: ['minecraft:pig']
        },
        { path: 'textures/entity/pig/pig', kind: 'texture', role: 'asset', identifiers: [] }
      ]
    }
    expect(vanillaImportSources('behavior_pack/entities/pig.json', group)).toEqual([
      'behavior_pack/entities/pig.json',
      'resource_pack/entity/pig.entity.json'
    ])
  })

  it('lists existing and unavailable files and writes existing ones only after approval', () => {
    const entries = planVanillaImport(
      [
        'behavior_pack/entities/pig.json',
        'resource_pack/entity/pig.entity.json',
        'behavior_pack/loot_tables/entities/pig.json'
      ],
      { behaviorPack: 'BP' },
      path => path === 'BP/entities/pig.json'
    )
    expect(entries).toEqual([
      {
        source: 'behavior_pack/entities/pig.json',
        path: 'BP/entities/pig.json',
        status: 'exists',
        reason: 'Already in this project.'
      },
      {
        source: 'resource_pack/entity/pig.entity.json',
        path: null,
        status: 'unavailable',
        reason: 'This project has no resource pack.'
      },
      {
        source: 'behavior_pack/loot_tables/entities/pig.json',
        path: 'BP/loot_tables/entities/pig.json',
        status: 'new'
      }
    ])
    expect(vanillaImportWrites(entries, false).map(entry => entry.path)).toEqual([
      'BP/loot_tables/entities/pig.json'
    ])
    expect(vanillaImportWrites(entries, true).map(entry => entry.path)).toEqual([
      'BP/entities/pig.json',
      'BP/loot_tables/entities/pig.json'
    ])
  })

  it('offers JSON definitions as group seeds', () => {
    const files = [
      { path: 'behavior_pack/entities/pig.json' },
      { path: 'resource_pack/textures/entity/pig/pig.png' },
      { path: 'other/readme.json' }
    ]
    expect(vanillaPickerFiles(files, 'group')).toEqual([
      { path: 'behavior_pack/entities/pig.json' }
    ])
    expect(vanillaPickerFiles(files, 'file')).toHaveLength(2)
  })
})
