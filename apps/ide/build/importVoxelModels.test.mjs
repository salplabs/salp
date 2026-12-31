import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { onTestFinished, test } from 'vite-plus/test'
import { dataDirectory } from '@salplabs/data'
import AdmZip from 'adm-zip'
import {
  convertReferenceModel,
  entityHead,
  importModels,
  main,
  referenceModel,
  validateMaterials
} from './importVoxelModels.mjs'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('../../../', import.meta.url))

test('reference models inherit geometry and merge material overrides through pinned-archive paths', () => {
  const archive = new AdmZip()
  const add = (name, value) =>
    archive.addFile(
      `assets/minecraft/models/block/${name}.json`,
      Buffer.from(JSON.stringify(value))
    )
  add('base', {
    textures: { inherited: 'block/stone', replaced: 'block/dirt' },
    elements: [{ from: [0, 0, 0], to: [16, 16, 16], faces: {} }]
  })
  add('child', { parent: 'minecraft:block/base', textures: { replaced: 'block/oak_planks' } })
  const child = referenceModel('minecraft:block/child', archive)
  assert.deepEqual(child.textures, { inherited: 'block/stone', replaced: 'block/oak_planks' })
  assert.equal(child.elements.length, 1)
  add('cycle', { parent: 'block/cycle' })
  assert.throws(() => referenceModel('cycle', archive), /Cyclic model parent/)
  assert.throws(() => referenceModel('missing', archive), /Missing reference model/)
  archive.addFile(
    'assets/minecraft/models/block/invalid.json',
    Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x30, 0x7d])
  )
  assert.throws(() => referenceModel('invalid', archive), /encoded data was not valid/)
})

test('cuboid conversion preserves reflection, default/rotated UVs, aliases and Java rescaling', () => {
  const data = {
    textures: { all: '#material', material: 'minecraft:block/oak_planks' },
    elements: [
      {
        from: [2, 1, 3],
        to: [10, 11, 15],
        rotation: { axis: 'y', angle: 45, origin: [8, 8, 8], rescale: true },
        faces: {
          north: { texture: '#all' },
          up: { texture: '#all', uv: [1, 2, 9, 10], rotation: 90 }
        }
      }
    ]
  }
  const result = convertReferenceModel('fixture', data),
    cube = result.geometry.bones[0].cubes[0]
  assert.deepEqual(result.textures, { all: 'textures/blocks/planks_oak' })
  assert.deepEqual(cube.pivot, [0, 8, 0])
  assert.deepEqual(cube.rotation, [0, -45, 0])
  assert.ok(Math.abs(cube.origin[0] + 2 * Math.SQRT2) < 1e-12)
  assert.ok(Math.abs(cube.size[0] - 8 * Math.SQRT2) < 1e-12)
  assert.equal(cube.size[1], 10)
  assert.deepEqual(cube.uv.north, { uv: [6, 5], uv_size: [8, 10], material_instance: 'all' })
  assert.deepEqual(cube.uv.up, {
    uv: [9, 10],
    uv_size: [-8, -8],
    material_instance: 'all',
    uv_rotation: 90
  })
  assert.deepEqual(data.elements[0].from, [2, 1, 3])
})

test('entity heads keep sheet UV dimensions when geometry is scaled and do not mutate source bones', () => {
  const geometry = {
    bones: [
      { name: 'body' },
      {
        name: 'head',
        parent: 'body',
        pivot: [0, 20, 4],
        cubes: [{ origin: [-4, 16, -4], size: [8, 8, 8], uv: [0, 0], inflate: 1 }]
      },
      { name: 'jaw', parent: 'head', cubes: [] }
    ]
  }
  const bones = entityHead(geometry, ['head', 'jaw'], [0, -16, 8], 0.5)
  assert.equal(bones[0].parent, undefined)
  assert.equal(bones[1].parent, 'head')
  assert.deepEqual(bones[0].pivot, [0, 2, 6])
  assert.deepEqual(bones[0].cubes[0].origin, [-2, 0, 2])
  assert.deepEqual(bones[0].cubes[0].size, [4, 4, 4])
  assert.deepEqual(bones[0].cubes[0].uv.north, {
    uv: [8, 8],
    uv_size: [8, 8],
    material_instance: 'skin'
  })
  assert.equal(bones[0].cubes[0].inflate, undefined)
  assert.deepEqual(geometry.bones[1].cubes[0].uv, [0, 0])
  assert.equal(geometry.bones[1].parent, 'body')
})

test('ported authored templates retain the checked-in reference geometry and all canonical materials resolve', () => {
  const directory = mkdtempSync(join(tmpdir(), 'salp-model-import-'))
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }))
  const modelRoot = join(directory, 'resource_pack/models/entity')
  mkdirSync(modelRoot, { recursive: true })
  const entity = { description: { texture_width: 64, texture_height: 64 }, bones: [] }
  for (const name of ['ender_dragon', 'piglin', 'copper_golem'])
    writeFileSync(
      join(modelRoot, `${name}.geo.json`),
      JSON.stringify({ 'minecraft:geometry': [entity] })
    )
  const archive = { getEntry: () => ({ getData: () => Buffer.from('{}') }) }
  const result = importModels(archive, archive, directory)
  const catalog = JSON.parse(
    readFileSync(join(dataDirectory(), 'bedrock/studio/voxel/specialModels.json'), 'utf8')
  )
  assert.deepEqual(Object.keys(result), Object.keys(catalog))
  for (const name of [
    'standing_sign',
    'wall_sign',
    'hanging_sign',
    'wall_hanging_sign',
    'conduit',
    'decorated_pot',
    'skull',
    'head',
    'shulker',
    'standing_banner',
    'wall_banner',
    'surface',
    'portal'
  ]) {
    assert.deepEqual(result[name], catalog[name], name)
  }
  for (const name of ['bell_floor', 'bell_wall', 'bell_ceiling', 'bell_between_walls'])
    assert.deepEqual(
      result[name].geometry.bones[0].cubes,
      catalog[name].geometry.bones[0].cubes.slice(-2),
      name
    )
  const textures = [
    ...new Set(Object.values(catalog).flatMap(entry => Object.values(entry.textures)))
  ]
  for (const [index, texture] of textures.entries()) {
    const file = join(directory, 'resource_pack', `${texture}${index % 2 ? '.tga' : '.png'}`)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, '')
  }
  validateMaterials(catalog, directory)
  assert.throws(
    () =>
      validateMaterials({ missing: { textures: { all: 'textures/entity/absent' } } }, directory),
    /Missing reference pack textures/
  )
  writeFileSync(
    join(modelRoot, 'ender_dragon.geo.json'),
    Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x30, 0x7d])
  )
  assert.throws(() => importModels(archive, archive, directory), /encoded data was not valid/)
})

test('model import verifies official client hashes before decoding archives', () => {
  const directory = mkdtempSync(join(tmpdir(), 'salp-model-import-hash-'))
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }))
  const archive = join(directory, 'wrong.jar')
  writeFileSync(archive, 'incorrect source archive')
  assert.throws(
    () => main([archive, directory, archive]),
    /Expected the official 1.21.4 client archive/
  )
})
