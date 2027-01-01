import { beforeAll, describe, expect, it, vi } from 'vitest'
import { loadVanillaModelFixture } from '~/features/shared/vanillaModelFixture'

import { hasPreviewableGeometry } from '@salplabs/editor-model'
import type { ModelAssetOwner, ModelAssets } from '@salplabs/ide-runtime/protocol'
import {
  resolveAnimationAssets,
  resolveBuiltinBlockPreviewAssets,
  resolveGroupedPreviewAssets,
  resolvePreviewAssetsFromCache,
  ownerPreviewAssets
} from './previewAssets'
import type { ModelAssetQuery } from './previewAssets'
import { normalizeAssetPath } from '~/workbench/editor/documentIdentity'

vi.mock('@salplabs/ide-runtime/browser', () => ({
  classifyBedrockFile: vi.fn(async (path: string) => {
    const value = normalizeAssetPath(path)
    if (value.includes('/models/') && value.endsWith('.json')) return 'geometry'
    if (value.includes('/entity/') && value.endsWith('.json')) return 'clientEntity'
    if (value.includes('/blocks/') && value.endsWith('.json')) return 'block'
    if (value.includes('/entities/') && value.endsWith('.json')) return 'entity'
    if (value.includes('/attachables/') && value.endsWith('.json')) return 'attachable'
    if (value.includes('/animations/') && value.endsWith('.json')) return 'animation'
    return null
  })
}))

function owner(path: string, fields: Partial<ModelAssetOwner> = {}): ModelAssetOwner {
  return {
    path,
    kind: 'clientEntity',
    geometries: [],
    texturePaths: [],
    animationIdentifiers: [],
    animationPaths: [],
    unresolvedAnimationIdentifiers: [],
    animationControllerPaths: [],
    renderControllerIdentifiers: [],
    renderControllerPaths: [],
    unresolvedRenderControllerIdentifiers: [],
    ...fields
  }
}

/** `assets` stands in for the project index; `finds` for vanilla and cold lookups. */
function mockQuery(options: {
  assets?: Record<string, Partial<ModelAssets>>
  finds?: Record<string, string[]>
  texts?: Record<string, string>
}): ModelAssetQuery & { requestLightningFindMultiple: ReturnType<typeof vi.fn> } {
  return {
    requestModelAssets: vi.fn(async (path: string) => ({
      seedIdentifiers: [],
      owners: [],
      ...options.assets?.[path]
    })),
    requestLightningFindMultiple: vi.fn(async ({ fileTypes, cacheKey, matches }) => {
      for (const fileType of fileTypes) {
        const found = options.finds?.[`${fileType}:${cacheKey}:${matches.join(',')}`]
        if (found?.length) return found
      }
      return []
    }),
    readText: vi.fn(async (path: string) => options.texts?.[path] ?? '{}')
  } as ModelAssetQuery & { requestLightningFindMultiple: ReturnType<typeof vi.fn> }
}

const cow = owner('RP/entity/cow.entity.json', {
  geometries: [
    { identifier: 'geometry.cow', path: 'RP/models/entity/cow.geo.json' },
    { identifier: 'geometry.cow.baby', path: 'RP/models/entity/cow_baby.geo.json' }
  ],
  texturePaths: ['RP/textures/entity/cow.png'],
  animationIdentifiers: ['animation.cow.walk'],
  animationPaths: ['RP/animations/cow.animation.json']
})
const cowAlt = owner('RP/entity/cow_alt.entity.json', {
  geometries: [{ identifier: 'geometry.cow', path: 'RP/models/entity/cow.geo.json' }],
  texturePaths: ['RP/textures/entity/cow_alt.png'],
  animationIdentifiers: ['animation.cow.walk'],
  animationPaths: ['RP/animations/cow_alt.animation.json']
})
const cowGeometry = JSON.stringify({
  format_version: '1.12.0',
  'minecraft:geometry': [
    { description: { identifier: 'geometry.cow' }, bones: [] },
    { description: { identifier: 'geometry.cow.baby' }, bones: [] }
  ]
})

beforeAll(loadVanillaModelFixture)

describe('resolvePreviewAssetsFromCache', () => {
  it('reads an owner seed from the index bindings', async () => {
    const query = mockQuery({ assets: { [cow.path]: { owners: [cow] } } })

    await expect(resolvePreviewAssetsFromCache(query, cow.path, 'clientEntity')).resolves.toEqual({
      geometryPath: 'RP/models/entity/cow.geo.json',
      geometryIdentifier: 'geometry.cow',
      geometryIdentifiers: ['geometry.cow', 'geometry.cow.baby'],
      texturePath: 'RP/textures/entity/cow.png',
      texturePaths: ['RP/textures/entity/cow.png'],
      animationPaths: ['RP/animations/cow.animation.json']
    })
    await expect(
      resolvePreviewAssetsFromCache(query, cow.path, 'clientEntity', 'geometry.cow.baby')
    ).resolves.toMatchObject({ geometryPath: 'RP/models/entity/cow_baby.geo.json' })
    await expect(
      resolvePreviewAssetsFromCache(query, cow.path, 'clientEntity', 'demo:cow')
    ).resolves.toMatchObject({ geometryIdentifier: 'geometry.cow' })
    expect(query.requestLightningFindMultiple).not.toHaveBeenCalled()
  })

  it('resolves a server entity through the client entity the index lists', async () => {
    const query = mockQuery({
      assets: { 'BP/entities/cow.json': { seedIdentifiers: ['demo:cow'], owners: [cow] } }
    })

    await expect(
      resolvePreviewAssetsFromCache(query, 'BP/entities/cow.json', 'entity')
    ).resolves.toMatchObject({
      geometryPath: 'RP/models/entity/cow.geo.json',
      texturePath: 'RP/textures/entity/cow.png'
    })
  })

  it('takes layered answers as final and never looks a path up again', async () => {
    // The index left the geometry and a controller clip unresolved in every layer.
    const zombie = owner('RP/entity/zombie.entity.json', {
      geometries: [
        { identifier: 'geometry.zombie', path: null },
        {
          identifier: 'geometry.zombie.v2',
          path: '__vanilla__/stable/1/r/resource_pack/z.geo.json'
        }
      ],
      animationPaths: ['__vanilla__/stable/1/r/resource_pack/humanoid.animation.json'],
      unresolvedAnimationIdentifiers: ['controller.animation.humanoid.unknown']
    })
    const query = mockQuery({ assets: { [zombie.path]: { owners: [zombie] } } })

    await expect(
      resolvePreviewAssetsFromCache(query, zombie.path, 'clientEntity', 'geometry.zombie.v2')
    ).resolves.toMatchObject({
      geometryPath: '__vanilla__/stable/1/r/resource_pack/z.geo.json',
      animationPaths: ['__vanilla__/stable/1/r/resource_pack/humanoid.animation.json']
    })
    await expect(
      resolvePreviewAssetsFromCache(query, zombie.path, 'clientEntity')
    ).resolves.toBeNull()
    expect(query.requestLightningFindMultiple).not.toHaveBeenCalled()
  })

  it('collects textures and animations from every owner of a geometry seed', async () => {
    const path = 'RP/models/entity/cow.geo.json'
    const query = mockQuery({
      assets: { [path]: { seedIdentifiers: ['geometry.cow'], owners: [cow, cowAlt] } },
      texts: { [path]: cowGeometry }
    })

    await expect(resolvePreviewAssetsFromCache(query, path, 'geometry')).resolves.toEqual({
      geometryPath: path,
      geometryIdentifier: 'geometry.cow',
      geometryIdentifiers: ['geometry.cow'],
      texturePath: 'RP/textures/entity/cow.png',
      texturePaths: ['RP/textures/entity/cow.png', 'RP/textures/entity/cow_alt.png'],
      animationPaths: ['RP/animations/cow.animation.json', 'RP/animations/cow_alt.animation.json']
    })
  })

  it('reads geometry identifiers and looks up owners while the index is cold', async () => {
    const path = 'RP/models/entity/cow.geo.json'
    const query = mockQuery({
      assets: { [cow.path]: { owners: [cow] } },
      finds: { 'clientEntity:geometryIdentifier:geometry.cow,geometry.cow.baby': [cow.path] },
      texts: { [path]: cowGeometry }
    })

    await expect(
      resolvePreviewAssetsFromCache(query, path, 'geometry', 'geometry.cow.baby')
    ).resolves.toMatchObject({
      geometryIdentifier: 'geometry.cow.baby',
      geometryIdentifiers: ['geometry.cow', 'geometry.cow.baby'],
      texturePaths: ['RP/textures/entity/cow.png']
    })
  })

  it('names a legacy child geometry by its base identifier when its parent is in no file', async () => {
    const path = 'RP/models/entity/sheep.geo.json'
    const query = mockQuery({
      texts: {
        [path]: JSON.stringify({
          format_version: '1.8.0',
          'geometry.sheep:geometry.sheep.sheared': { bones: [] }
        })
      }
    })
    await expect(resolvePreviewAssetsFromCache(query, path, 'geometry')).resolves.toMatchObject({
      geometryIdentifier: 'geometry.sheep',
      geometryIdentifiers: ['geometry.sheep']
    })
  })

  it('looks up owners for each geometry identifier no project owner binds', async () => {
    const path = 'RP/models/entity/cow.geo.json'
    const adult = owner(cow.path, {
      geometries: [cow.geometries[0]!],
      texturePaths: cow.texturePaths
    })
    // The vanilla owner binds both geometries but was only looked up for the baby.
    const baby = owner('vanilla/cow.entity.json', {
      geometries: [
        { identifier: 'geometry.cow', path: null },
        { identifier: 'geometry.cow.baby', path: null }
      ],
      texturePaths: ['vanilla/cow_baby.png']
    })
    const query = mockQuery({
      assets: {
        [path]: { seedIdentifiers: ['geometry.cow', 'geometry.cow.baby'], owners: [adult] },
        [baby.path]: { owners: [baby] }
      },
      finds: { 'clientEntity:geometryIdentifier:geometry.cow.baby': [baby.path] },
      texts: { [path]: cowGeometry }
    })

    await expect(
      resolvePreviewAssetsFromCache(query, path, 'geometry', 'geometry.cow.baby')
    ).resolves.toMatchObject({ texturePaths: ['vanilla/cow_baby.png'] })
    await expect(
      resolvePreviewAssetsFromCache(query, path, 'geometry', 'geometry.cow')
    ).resolves.toMatchObject({ texturePaths: ['RP/textures/entity/cow.png'] })
    // Geometry seeds preview their own file, so owner geometry paths stay unresolved.
    expect(query.requestLightningFindMultiple).not.toHaveBeenCalledWith(
      expect.objectContaining({ fileTypes: expect.arrayContaining(['geometry']) })
    )
  })

  it('returns null when the owner binds no geometry file', async () => {
    const bare = owner('RP/entity/bare.entity.json', {
      geometries: [{ identifier: 'geometry.missing', path: null }]
    })
    const query = mockQuery({ assets: { [bare.path]: { owners: [bare] } } })

    await expect(
      resolvePreviewAssetsFromCache(query, bare.path, 'clientEntity')
    ).resolves.toBeNull()
  })
})

describe('attachables', () => {
  it('keeps the description as context, not as a source of paths', async () => {
    const path = 'RP/attachables/wrench.attachable.json'
    const query = mockQuery({
      assets: {
        [path]: {
          owners: [
            owner(path, {
              kind: 'attachable',
              geometries: [{ identifier: 'geometry.wrench', path: 'RP/models/wrench.geo.json' }],
              texturePaths: ['RP/textures/items/wrench.png']
            })
          ]
        }
      },
      texts: {
        [path]: JSON.stringify({
          'minecraft:attachable': {
            description: {
              geometry: { default: 'geometry.wrench' },
              textures: { default: 'textures/items/other' }
            }
          }
        })
      }
    })

    await expect(resolvePreviewAssetsFromCache(query, path, 'attachable')).resolves.toMatchObject({
      geometryPath: 'RP/models/wrench.geo.json',
      texturePaths: ['RP/textures/items/wrench.png'],
      attachableContext: {
        materialTexturePaths: { default: 'RP/textures/items/other' }
      }
    })
  })

  it('carries material context into grouped assets', async () => {
    const path = 'RP/attachables/wrench.json'
    const wrench = owner(path, {
      kind: 'attachable',
      geometries: [{ identifier: 'geometry.wrench', path: 'RP/models/entity/wrench.geo.json' }],
      texturePaths: ['RP/textures/items/wrench.png']
    })
    const query = mockQuery({
      assets: { [path]: { owners: [wrench] } },
      texts: {
        [path]: JSON.stringify({
          'minecraft:attachable': {
            description: {
              identifier: 'demo:wrench',
              textures: { default: 'textures/items/wrench' },
              geometry: { default: 'geometry.wrench' }
            }
          }
        })
      }
    })

    await expect(resolveGroupedPreviewAssets(query, path, 'attachable')).resolves.toMatchObject({
      geometries: [
        { geometryId: 'geometry.wrench', texturePaths: ['RP/textures/items/wrench.png'] }
      ],
      attachableContext: {
        identifier: 'demo:wrench',
        materialTexturePaths: { default: 'RP/textures/items/wrench' }
      }
    })
  })
})

describe('resolveBuiltinBlockPreviewAssets', () => {
  it('synthesizes built-in block shapes with the block textures', async () => {
    const block = (path: string, geometries: string[]) =>
      owner(path, {
        kind: 'block',
        geometries: geometries.map(identifier => ({ identifier, path: null })),
        texturePaths: [path.replace('BP/blocks/', 'RP/textures/blocks/').replace('.json', '.png')]
      })
    const query = mockQuery({
      assets: Object.fromEntries(
        [
          block('BP/blocks/plain.json', []),
          block('BP/blocks/flower.json', ['minecraft:geometry.cross']),
          block('BP/blocks/table.json', ['geometry.table'])
        ].map(entry => [entry.path, { owners: [entry] }])
      )
    })

    const plain = await resolveBuiltinBlockPreviewAssets(query, 'BP/blocks/plain.json')
    expect(plain?.geometry.description?.identifier).toBe('minecraft:geometry.full_block')
    expect(plain?.texturePaths).toEqual(['RP/textures/blocks/plain.png'])
    expect(hasPreviewableGeometry(plain!.geometry)).toBe(true)
    const flower = await resolveBuiltinBlockPreviewAssets(query, 'BP/blocks/flower.json')
    expect(flower?.geometry.description?.identifier).toBe('minecraft:geometry.cross')
    expect(hasPreviewableGeometry(flower!.geometry)).toBe(true)
    await expect(
      resolveBuiltinBlockPreviewAssets(query, 'BP/blocks/table.json')
    ).resolves.toBeNull()
  })

  it('reads minecraft:geometry from the block document on a cold index', async () => {
    const query = mockQuery({
      texts: {
        'BP/blocks/flower.json': JSON.stringify({
          'minecraft:block': {
            description: { identifier: 'demo:flower' },
            components: { 'minecraft:geometry': 'minecraft:geometry.cross' }
          }
        })
      }
    })

    const flower = await resolveBuiltinBlockPreviewAssets(query, 'BP/blocks/flower.json')
    expect(flower?.geometry.description?.identifier).toBe('minecraft:geometry.cross')
  })
})

describe('resolveAnimationAssets', () => {
  it('groups the owners that play the clips and unions shared geometry textures', async () => {
    const path = 'RP/animations/cow.animation.json'
    const query = mockQuery({
      assets: { [path]: { seedIdentifiers: ['animation.cow.walk'], owners: [cow, cowAlt] } }
    })

    const assets = await resolveAnimationAssets(query, path)
    expect(assets?.animationIds).toEqual(['animation.cow.walk'])
    expect(assets?.owners.map(entry => entry.clientEntityPath)).toEqual([cow.path, cowAlt.path])
    expect(assets?.geometries).toEqual([
      {
        geometryId: 'geometry.cow',
        geometryPath: 'RP/models/entity/cow.geo.json',
        texturePaths: ['RP/textures/entity/cow.png', 'RP/textures/entity/cow_alt.png']
      },
      {
        geometryId: 'geometry.cow.baby',
        geometryPath: 'RP/models/entity/cow_baby.geo.json',
        texturePaths: ['RP/textures/entity/cow.png']
      }
    ])
  })

  it('finds owners of clips added since the last index pass', async () => {
    const path = 'RP/animations/cow.animation.json'
    const query = mockQuery({
      assets: {
        [path]: { seedIdentifiers: ['animation.cow.idle'] },
        [cow.path]: { owners: [cow] }
      },
      finds: {
        'clientEntity:animationIdentifier:animation.cow.walk,animation.cow.idle': [cow.path]
      },
      texts: { [path]: JSON.stringify({ animations: { 'animation.cow.walk': {} } }) }
    })

    const assets = await resolveAnimationAssets(query, path)
    expect(assets?.animationIds).toEqual(['animation.cow.walk', 'animation.cow.idle'])
    expect(assets?.owners.map(entry => entry.clientEntityPath)).toEqual([cow.path])
  })

  it('returns empty owners when nothing plays the animation', async () => {
    const path = 'RP/animations/orphan.animation.json'
    const query = mockQuery({
      texts: { [path]: JSON.stringify({ animations: { 'animation.orphan.idle': {} } }) }
    })

    await expect(resolveAnimationAssets(query, path)).resolves.toEqual({
      animationPath: path,
      animationIds: ['animation.orphan.idle'],
      owners: [],
      geometries: []
    })
  })
})

describe('resolveGroupedPreviewAssets', () => {
  it('groups client entity geometries with entity textures', async () => {
    const query = mockQuery({ assets: { [cow.path]: { owners: [cow] } } })

    await expect(resolveGroupedPreviewAssets(query, cow.path)).resolves.toEqual({
      seedPath: cow.path,
      seedKind: 'clientEntity',
      missing: [],
      owners: [
        {
          clientEntityPath: cow.path,
          geometries: [
            {
              geometryId: 'geometry.cow',
              geometryPath: 'RP/models/entity/cow.geo.json',
              texturePaths: ['RP/textures/entity/cow.png']
            },
            {
              geometryId: 'geometry.cow.baby',
              geometryPath: 'RP/models/entity/cow_baby.geo.json',
              texturePaths: ['RP/textures/entity/cow.png']
            }
          ]
        }
      ],
      geometries: [
        {
          geometryId: 'geometry.cow',
          geometryPath: 'RP/models/entity/cow.geo.json',
          texturePaths: ['RP/textures/entity/cow.png']
        },
        {
          geometryId: 'geometry.cow.baby',
          geometryPath: 'RP/models/entity/cow_baby.geo.json',
          texturePaths: ['RP/textures/entity/cow.png']
        }
      ]
    })
  })

  it('pairs each geometry of a geometry seed with the textures of its owners', async () => {
    const path = 'RP/models/entity/cow.geo.json'
    const query = mockQuery({
      assets: {
        [path]: { seedIdentifiers: ['geometry.cow', 'geometry.cow.baby'], owners: [cow, cowAlt] }
      }
    })

    const assets = await resolveGroupedPreviewAssets(query, path)
    expect(assets?.geometries).toEqual([
      {
        geometryId: 'geometry.cow',
        geometryPath: path,
        texturePaths: ['RP/textures/entity/cow.png', 'RP/textures/entity/cow_alt.png']
      },
      {
        geometryId: 'geometry.cow.baby',
        geometryPath: path,
        texturePaths: ['RP/textures/entity/cow.png']
      }
    ])
  })

  it('previews the client entity of an entity whose only project owner is an attachable', async () => {
    const trident = owner('RP/attachables/trident.json', {
      kind: 'attachable',
      geometries: [{ identifier: 'geometry.trident', path: 'RP/models/trident.geo.json' }]
    })
    const vanillaTrident = owner('vanilla/thrown_trident.entity.json', {
      geometries: [{ identifier: 'geometry.thrown_trident', path: 'vanilla/trident.geo.json' }]
    })
    const query = mockQuery({
      assets: {
        'BP/entities/trident.json': {
          seedIdentifiers: ['minecraft:thrown_trident'],
          owners: [trident]
        },
        [vanillaTrident.path]: { owners: [vanillaTrident] }
      },
      finds: { 'clientEntity:identifier:minecraft:thrown_trident': [vanillaTrident.path] }
    })

    const assets = await resolveGroupedPreviewAssets(query, 'BP/entities/trident.json')
    expect(assets?.owners.map(entry => entry.clientEntityPath)).toEqual([vanillaTrident.path])
  })

  it('looks up owners by seed identifier when the project has none', async () => {
    const vanillaCow = { ...cow, path: 'vanilla/cow.entity.json' }
    const query = mockQuery({
      assets: {
        'BP/entities/cow.json': { seedIdentifiers: ['minecraft:cow'] },
        'vanilla/cow.entity.json': { owners: [vanillaCow] }
      },
      finds: { 'clientEntity:identifier:minecraft:cow': ['vanilla/cow.entity.json'] }
    })

    const assets = await resolveGroupedPreviewAssets(query, 'BP/entities/cow.json')
    expect(assets?.owners.map(entry => entry.clientEntityPath)).toEqual(['vanilla/cow.entity.json'])
  })

  it('names the geometries of an owner that no pack has', async () => {
    const skeleton = owner('RP/entity/jungle_skeleton.entity.json', {
      geometries: [
        { identifier: 'geometry.skeleton.stray', path: null },
        { identifier: 'minecraft:geometry.full_block', path: null },
        { identifier: 'geometry.hat', path: 'RP/models/entity/hat.geo.json' }
      ]
    })
    const path = 'BP/entities/jungle_skeleton.json'
    const query = mockQuery({ assets: { [path]: { owners: [skeleton] } } })

    const assets = await resolveGroupedPreviewAssets(query, path)
    expect(assets?.geometries.map(entry => entry.geometryId)).toEqual(['geometry.hat'])
    expect(assets?.missing).toEqual([{ kind: 'geometry', name: 'geometry.skeleton.stray' }])
  })

  it('names the missing geometry of an owner that has no other', async () => {
    const skeleton = owner('RP/entity/jungle_skeleton.entity.json', {
      geometries: [{ identifier: 'geometry.skeleton.stray', path: null }]
    })
    const query = mockQuery({ assets: { [skeleton.path]: { owners: [skeleton] } } })

    await expect(resolveGroupedPreviewAssets(query, skeleton.path)).resolves.toMatchObject({
      geometries: [],
      missing: [{ kind: 'geometry', name: 'geometry.skeleton.stray' }]
    })
  })

  it('names the entity that no client entity draws', async () => {
    const path = 'BP/entities/purple_turtle.json'
    const query = mockQuery({ assets: { [path]: { seedIdentifiers: ['demo:red_turtle'] } } })

    await expect(resolveGroupedPreviewAssets(query, path)).resolves.toMatchObject({
      geometries: [],
      missing: [{ kind: 'clientEntity', name: 'demo:red_turtle' }]
    })
  })
})

describe('ownerPreviewAssets', () => {
  it("reads a layered owner's resolved paths without looking anything up", async () => {
    const vanillaOwner = owner('__vanilla__/stable/1.21.0/r/resource_pack/entity/cow.entity.json', {
      geometries: [
        { identifier: 'geometry.cow.baby', path: null },
        {
          identifier: 'geometry.cow',
          path: '__vanilla__/stable/1.21.0/r/resource_pack/models/cow.json'
        }
      ],
      texturePaths: ['RP/textures/entity/cow/cow.png'],
      animationIdentifiers: ['animation.cow.walk'],
      animationPaths: ['__vanilla__/stable/1.21.0/r/resource_pack/animations/cow.json']
    })
    const readText = vi.fn(async () => '{}')
    expect(await ownerPreviewAssets({ readText }, vanillaOwner)).toEqual({
      geometryPath: '__vanilla__/stable/1.21.0/r/resource_pack/models/cow.json',
      geometryIdentifier: 'geometry.cow',
      geometryIdentifiers: ['geometry.cow.baby', 'geometry.cow'],
      texturePath: 'RP/textures/entity/cow/cow.png',
      texturePaths: ['RP/textures/entity/cow/cow.png'],
      animationPaths: ['__vanilla__/stable/1.21.0/r/resource_pack/animations/cow.json']
    })
    expect(readText).not.toHaveBeenCalled()
    expect(
      await ownerPreviewAssets(
        { readText },
        { ...vanillaOwner, geometries: [vanillaOwner.geometries[0]!] }
      )
    ).toBeNull()
  })
})
