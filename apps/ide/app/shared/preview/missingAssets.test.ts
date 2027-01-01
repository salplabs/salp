import { createRoot, flush } from '@solidjs/signals'
import type { ModelAssetOwner } from '@salplabs/ide-runtime/protocol'
import { expect, it } from 'vitest'
import {
  createMissingAssets,
  missingAssetsText,
  missingGeometries,
  missingTexture,
  vanillaMayHave,
  type MissingAsset
} from './missingAssets'

const asset = (kind: MissingAsset['kind'], name: string): MissingAsset => ({ kind, name })
const textures = (count: number) =>
  Array.from({ length: count }, (_, index) => asset('texture', `textures/${index}`))

it.each<[MissingAsset[], string]>([
  [[], ''],
  [[asset('geometry', 'geometry.pig')], 'Missing geometry: geometry.pig'],
  [[asset('clientEntity', 'demo:pig')], 'Missing client entity: demo:pig'],
  [textures(3), 'Missing textures: textures/0, textures/1, textures/2'],
  [textures(14), 'Missing textures: textures/0, textures/1 and 12 more'],
  [
    [asset('sound', 'mob.pig.say'), asset('particle', 'demo:mud'), asset('sound', 'mob.pig.step')],
    'Missing sounds: mob.pig.say, mob.pig.step · Missing particle: demo:mud'
  ],
  [
    [asset('texture', 'textures/a'), missingTexture('RP/textures/b.png', true)],
    'Missing texture: textures/a · Unreadable texture: textures/b'
  ]
])('says what is missing: %j', (missing, text) => {
  expect(missingAssetsText(missing)).toBe(text)
})

it.each<[MissingAsset, boolean]>([
  [asset('clientEntity', 'minecraft:pig'), true],
  [asset('clientEntity', 'demo:pig'), false],
  [asset('block', 'minecraft:stone'), true],
  [asset('block', 'demo:stone.red'), false],
  [asset('geometry', 'geometry.pig'), true],
  [asset('texture', 'textures/entity/pig'), true],
  [asset('sound', 'mob.pig.say'), true],
  // A short name its entity does not explain.
  [asset('particle', 'smoke'), false],
  [asset('sound', 'step'), false],
  [missingTexture('RP/textures/entity/pig.png', true), false]
])('knows whether vanilla may have %j', (missing, expected) => {
  expect(vanillaMayHave(missing)).toBe(expected)
})

it.each([
  ['RP/textures/entity/pig.png', 'textures/entity/pig'],
  ['__vanilla__/stable/1.21.0/r1/resource_pack/textures/entity/pig.tga', 'textures/entity/pig'],
  ['textures/entity/pig', 'textures/entity/pig'],
  ['pig_top', 'pig_top']
])('names the texture %s as files refer to it', (path, name) => {
  expect(missingTexture(path)).toEqual({ kind: 'texture', name })
})

const owner = (path: string) =>
  ({
    path,
    geometries: [
      { identifier: 'geometry.hat', path: 'RP/models/hat.geo.json' },
      { identifier: 'geometry.pig', path: null },
      { identifier: 'minecraft:geometry.full_block', path: null }
    ],
    // Vanilla's own controllers name some that no pack has, and draw fine.
    unresolvedRenderControllerIdentifiers: ['controller.render.pig'],
    unresolvedAnimationIdentifiers: ['riding.body']
  }) as unknown as ModelAssetOwner

it('lists only the geometries an owner names in vain, unless it is vanilla’s own', () => {
  expect(missingGeometries(owner('RP/entity/pig.entity.json'))).toEqual([
    asset('geometry', 'geometry.pig')
  ])
  const path = '__vanilla__/stable/1.21.0/r1/resource_pack/entity/boat.entity.json'
  expect(missingGeometries(owner(path))).toEqual([])
})

it('joins what each part of a preview reports and forgets what it reported before', () => {
  const { missing, dispose } = createRoot(dispose => ({ missing: createMissingAssets(), dispose }))
  const skin = asset('texture', 'textures/skin')
  missing.report('model', [asset('geometry', 'geometry.pig'), skin])
  missing.report('layers', [skin])
  flush()
  const list = missing.list()
  expect(list).toEqual([asset('geometry', 'geometry.pig'), skin])
  missing.report('layers', [{ ...skin }])
  flush()
  expect(missing.list()).toBe(list)
  missing.report('model', [])
  flush()
  expect(missing.list()).toEqual([skin])
  missing.clear()
  flush()
  expect(missing.list()).toEqual([])
  dispose()
})
