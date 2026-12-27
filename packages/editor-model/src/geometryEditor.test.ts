import { describe, expect, it } from 'vite-plus/test'
import {
  boxUvSpan,
  cloneGeometryDocument,
  createDefaultBone,
  isFaceUv,
  parseGeometryDocument,
  promoteCubeField,
  promoteLocatorField,
  serializeGeometryDocument
} from './geometryEditor'

describe('geometry editor document model', () => {
  it('normalizes modern documents and preserves unrelated top-level data', () => {
    const document = parseGeometryDocument({
      format_version: '1.20.0',
      notes: { owner: 'salp' },
      'minecraft:geometry': [
        {
          description: {
            identifier: 'geometry.demo',
            texture_width: 32,
            texture_height: 32,
            visible_bounds_width: 4
          },
          bones: [
            {
              name: 'root',
              locators: { hand: [0, 1, 0] },
              cubes: [{ origin: [0, 0, 0], size: [2, 3, 4], uv: [0, 0], material_instance: 'body' }]
            }
          ]
        }
      ]
    })!
    expect(document.geometries[0]?.bones[0]?.name).toBe('root')
    expect(document.extras.notes).toEqual({ owner: 'salp' })
    const serialized = serializeGeometryDocument(document)
    expect(serialized).toContain('"notes"')
    expect(serialized).toContain('"visible_bounds_width"')
    expect(serialized).toContain('"locators"')
    expect(serialized).toContain('"material_instance"')
  })

  it('normalizes a single modern geometry object and preserves its format version', () => {
    const document = parseGeometryDocument({
      format_version: '1.16.0',
      metadata: { owner: 'salp' },
      'minecraft:geometry': {
        description: { identifier: 'geometry.single' },
        bones: [{ name: 'root', cubes: [] }]
      }
    })!
    expect(document.legacy).toBe(false)
    expect(document.formatVersion).toBe('1.16.0')
    expect(document.geometries).toHaveLength(1)
    expect(document.geometries[0]?.description.identifier).toBe('geometry.single')
    expect(document.extras.metadata).toEqual({ owner: 'salp' })

    const serialized = JSON.parse(serializeGeometryDocument(document)) as Record<string, any>
    expect(Array.isArray(serialized['minecraft:geometry'])).toBe(true)
    expect(serialized['minecraft:geometry']).toHaveLength(1)
    expect(serialized['minecraft:geometry'][0].description.identifier).toBe('geometry.single')
  })

  it('converts legacy geometry keys to a modern document on serialization', () => {
    const document = parseGeometryDocument({
      format_version: '1.10.0',
      'geometry.legacy': {
        texturewidth: 16,
        textureheight: 16,
        bones: [{ name: 'root', cubes: [] }]
      }
    })!
    expect(document.legacy).toBe(true)
    expect(document.formatVersion).toBe('1.12.0')
    expect(document.geometries[0]?.description.identifier).toBe('geometry.legacy')
    expect(serializeGeometryDocument(document)).toContain('"minecraft:geometry"')
  })

  it('keeps invalid nested legacy bounds without coercing objects to numbers', () => {
    const visible_bounds_offset = [1, 2, { toString: 42 }]
    const document = parseGeometryDocument({
      'geometry.raw': { description: { visible_bounds_offset }, bones: [] }
    })!
    const [saved] = JSON.parse(serializeGeometryDocument(document))['minecraft:geometry']
    expect(saved.description.visible_bounds_offset).toEqual(visible_bounds_offset)
  })

  it('keeps overlong legacy bounds with the raw geometry fields', () => {
    const offset = [1, 2, 3, 4]
    const document = parseGeometryDocument({
      'geometry.raw': { visible_bounds_offset: offset, bones: [] }
    })!
    const [saved] = JSON.parse(serializeGeometryDocument(document))['minecraft:geometry']
    expect(saved.visible_bounds_offset).toEqual(offset)
  })

  it('preserves nested legacy dimensions and bounds unless the root supplies them', () => {
    const description = {
      texture_width: 64,
      texture_height: 32,
      visible_bounds_width: 5,
      visible_bounds_height: 4,
      visible_bounds_offset: [1, 2, 3]
    }
    const document = parseGeometryDocument({
      'geometry.nested': { description, bones: [] },
      'geometry.root': { description, texturewidth: 128, bones: [] }
    })!
    const [nested, root] = JSON.parse(serializeGeometryDocument(document))['minecraft:geometry']
    expect(nested.description).toMatchObject(description)
    expect(root.description).toMatchObject({ ...description, texture_width: 128 })
  })

  it.each([
    { origin: null, size: null, uv: null, locator: { offset: null } },
    { origin: [1, 2, 3, 4], size: [4, 5, 6, 7], uv: [8, 9, 10], locator: [11, 12, 13, 14] }
  ])(
    'preserves unsupported cube and locator fields on unrelated edits: %j',
    ({ locator, ...cube }) => {
      const bone = { name: 'body', cubes: [cube], locators: { hand: locator } }
      const document = parseGeometryDocument({
        'minecraft:geometry': [{ description: { identifier: 'geometry.demo' }, bones: [bone] }]
      })!
      document.geometries[0]!.bones.push(createDefaultBone(1))
      const saved = JSON.parse(serializeGeometryDocument(document))['minecraft:geometry'][0]
      expect(saved.bones[0]).toEqual(bone)
      expect(document.diagnostics?.length).toBeGreaterThan(0)
    }
  )

  it('recognizes face UV maps and supports cloning for undo', () => {
    const document = parseGeometryDocument({
      'minecraft:geometry': [
        {
          description: { identifier: 'geometry.uv' },
          bones: [
            {
              name: 'root',
              cubes: [
                {
                  size: [1, 1, 1],
                  uv: { north: { uv: [1, 2], uv_size: [3, 4] } }
                }
              ]
            }
          ]
        }
      ]
    })!
    const cube = document.geometries[0]!.bones[0]!.cubes[0]!
    expect(isFaceUv(cube.uv)).toBe(true)
    const copy = cloneGeometryDocument(document)
    copy.geometries[0]!.bones.push(createDefaultBone(1))
    expect(document.geometries[0]!.bones).toHaveLength(1)
  })

  it('round-trips partial face UV maps and face metadata without inventing faces', () => {
    const document = parseGeometryDocument({
      format_version: '1.21.20',
      'minecraft:geometry': [
        {
          description: { identifier: 'geometry.partial_uv' },
          bones: [
            {
              name: 'root',
              cubes: [
                {
                  origin: [0, 0, 0],
                  size: [4, 4, 4],
                  uv: {
                    north: {
                      uv: [2, 3],
                      uv_size: [4, 4],
                      uv_rotation: 90,
                      material_instance: 'body',
                      custom_face_flag: true
                    },
                    east: { uv: [10, 3] }
                  }
                }
              ]
            }
          ]
        }
      ]
    })!
    const serialized = JSON.parse(serializeGeometryDocument(document)) as Record<string, any>
    const uv = serialized['minecraft:geometry'][0].bones[0].cubes[0].uv
    expect(Object.keys(uv)).toEqual(['north', 'east'])
    expect(uv.north).toMatchObject({
      uv: [2, 3],
      uv_size: [4, 4],
      uv_rotation: 90,
      material_instance: 'body',
      custom_face_flag: true
    })
    expect(uv.east).toEqual({ uv: [10, 3] })
  })

  it('keeps legacy geometry-level fields while modernizing the document', () => {
    const document = parseGeometryDocument({
      format_version: '1.8.0',
      'geometry.legacy': {
        visible_bounds_width: 2,
        visible_bounds_height: 3,
        visible_bounds_offset: [0, 1, 0],
        texturewidth: 16,
        textureheight: 32,
        bones: [{ name: 'root', locators: { hand: [0, 1, 0] }, cubes: [] }]
      }
    })!
    const serialized = JSON.parse(serializeGeometryDocument(document)) as Record<string, any>
    const geometry = serialized['minecraft:geometry'][0]
    expect(geometry.description.identifier).toBe('geometry.legacy')
    expect(geometry.description.texture_width).toBe(16)
    expect(geometry.description.texture_height).toBe(32)
    expect(geometry.description.visible_bounds_width).toBe(2)
    expect(geometry.description.visible_bounds_offset).toEqual([0, 1, 0])
    expect(geometry.visible_bounds_width).toBeUndefined()
    expect(geometry.bones[0].locators.hand).toEqual([0, 1, 0])
  })

  it('keeps unrelated legacy top-level data outside geometry entries', () => {
    const document = parseGeometryDocument({
      format_version: '1.8.0',
      metadata: { author: 'salp' },
      'geometry.legacy': { bones: [] }
    })!
    expect(document.extras.metadata).toEqual({ author: 'salp' })
    const value = JSON.parse(serializeGeometryDocument(document)) as Record<string, any>
    expect(value.metadata).toEqual({ author: 'salp' })
    expect(value['minecraft:geometry']).toHaveLength(1)
  })

  it('keeps the other rotation axes when editing an overlong locator rotation', () => {
    const doc = parseGeometryDocument({
      'minecraft:geometry': [
        {
          bones: [
            { name: 'root', locators: { hand: { offset: [0, 0, 0], rotation: [10, 20, 30, 99] } } }
          ]
        }
      ]
    })!
    const hand = doc.geometries[0]!.bones[0]!.locators!.hand!
    promoteLocatorField(hand, 'rotation')
    hand.rotation ??= [0, 0, 0]
    hand.rotation[0] = 15
    const saved = JSON.parse(serializeGeometryDocument(doc))['minecraft:geometry'][0]
    expect(saved.bones[0].locators.hand.rotation).toEqual([15, 20, 30])
  })

  it('keeps an unsupported array offset when enabling a locator flag', () => {
    const offset = [1, 2, 3, 99]
    const doc = parseGeometryDocument({
      'minecraft:geometry': [{ bones: [{ name: 'root', locators: { hand: offset } }] }]
    })!
    const hand = doc.geometries[0]!.bones[0]!.locators!.hand!
    promoteLocatorField(hand, 'ignore_inherited_scale')
    hand.ignore_inherited_scale = true
    hand.sourceShape = 'object'
    const saved = JSON.parse(serializeGeometryDocument(doc))['minecraft:geometry'][0]
    expect(saved.bones[0].locators.hand).toEqual({ offset, ignore_inherited_scale: true })
  })

  it.each([
    {
      cubes: [
        { origin: [0, 0, 0], size: [1, 1, 1], uv: { north: { uv_rotation: { toString: 42 } } } }
      ]
    },
    { locators: { hand: { offset: [0, 0, 0], rotation: [1, 2, { toString: 42 }, 4] } } }
  ])('does not coerce unsupported rotations to numbers: %j', fields => {
    const bone = { name: 'body', cubes: [], ...fields }
    const doc = parseGeometryDocument({ 'minecraft:geometry': [{ bones: [bone] }] })!
    expect(JSON.parse(serializeGeometryDocument(doc))['minecraft:geometry'][0].bones[0]).toEqual(
      bone
    )
  })

  it('round-trips array and object locator forms', () => {
    const document = parseGeometryDocument({
      'minecraft:geometry': [
        {
          description: { identifier: 'geometry.locators' },
          bones: [
            {
              name: 'root',
              locators: {
                hand: [1, 2, 3],
                muzzle: {
                  offset: [4, 5, 6],
                  rotation: [0, 90, 0],
                  ignore_inherited_scale: true,
                  custom: 'keep'
                }
              },
              cubes: []
            }
          ]
        }
      ]
    })!
    const serialized = JSON.parse(serializeGeometryDocument(document)) as Record<string, any>
    const locators = serialized['minecraft:geometry'][0].bones[0].locators
    expect(locators.hand).toEqual([1, 2, 3])
    expect(locators.muzzle).toEqual({
      offset: [4, 5, 6],
      rotation: [0, 90, 0],
      ignore_inherited_scale: true,
      custom: 'keep'
    })
  })

  it('preserves malformed fields until the corresponding editor field is promoted', () => {
    const document = parseGeometryDocument({
      'minecraft:geometry': [
        {
          description: { identifier: 'geometry.repair' },
          bones: [
            {
              name: 'root',
              locators: {
                effect: {
                  offset: 'bad-offset',
                  rotation: { x: 1 },
                  ignore_inherited_scale: 'bad-flag',
                  custom: 'keep'
                }
              },
              cubes: [{ origin: 'bad-origin', size: [2, 2, 2], uv: [0, 0], custom: 'keep' }]
            }
          ]
        }
      ]
    })!
    const bone = document.geometries[0]!.bones[0]!
    const cube = bone.cubes[0]!
    const locator = bone.locators!.effect!

    const untouched = JSON.parse(serializeGeometryDocument(document)) as Record<string, any>
    expect(untouched['minecraft:geometry'][0].bones[0].cubes[0].origin).toBe('bad-origin')
    expect(untouched['minecraft:geometry'][0].bones[0].locators.effect).toMatchObject({
      offset: 'bad-offset',
      rotation: { x: 1 },
      ignore_inherited_scale: 'bad-flag',
      custom: 'keep'
    })

    cube.origin = [1, 2, 3]
    promoteCubeField(cube, 'origin')
    locator.offset = [4, 5, 6]
    promoteLocatorField(locator, 'offset')
    const repaired = JSON.parse(serializeGeometryDocument(document)) as Record<string, any>
    expect(repaired['minecraft:geometry'][0].bones[0].cubes[0].origin).toEqual([1, 2, 3])
    expect(repaired['minecraft:geometry'][0].bones[0].cubes[0].custom).toBe('keep')
    expect(repaired['minecraft:geometry'][0].bones[0].locators.effect).toMatchObject({
      offset: [4, 5, 6],
      rotation: { x: 1 },
      ignore_inherited_scale: 'bad-flag',
      custom: 'keep'
    })
  })

  it('keeps Bedrock transform, legacy binding, mesh, and texture metadata fields', () => {
    const document = parseGeometryDocument({
      format_version: '1.21.20',
      'minecraft:geometry': [
        {
          description: {
            identifier: 'geometry.fixture_matrix',
            texture_width: 64,
            texture_height: 32,
            visible_bounds_width: 3,
            visible_bounds_height: 4,
            visible_bounds_offset: [0, 1, 0],
            texture_metadata: { atlas: 'entity' }
          },
          bones: [
            {
              name: 'root',
              pivot: [1, 2, 3],
              rotation: [10, 20, 30],
              bind_pose_rotation: [90, 0, 0],
              mirror: true,
              inflate: 0.25,
              texture_meshes: { legacy: true },
              poly_mesh: { polys: 'tri_list', positions: [[0, 0, 0]] },
              cubes: [
                {
                  origin: [-1, 0, -2],
                  size: [2, 3, 4],
                  rotation: [0, 45, 0],
                  pivot: [0, 1, 0],
                  inflate: 0.5,
                  mirror: true,
                  uv: {
                    north: {
                      uv: [1, 2],
                      uv_size: [-3, 4],
                      uv_rotation: 270,
                      material_instance: 'body'
                    }
                  }
                }
              ]
            }
          ]
        }
      ]
    })!
    const value = JSON.parse(serializeGeometryDocument(document)) as Record<string, any>
    const geometry = value['minecraft:geometry'][0]
    const bone = geometry.bones[0]
    expect(geometry.description.texture_metadata).toEqual({ atlas: 'entity' })
    expect(bone).toMatchObject({
      pivot: [1, 2, 3],
      rotation: [10, 20, 30],
      bind_pose_rotation: [90, 0, 0],
      mirror: true,
      inflate: 0.25,
      texture_meshes: { legacy: true },
      poly_mesh: { polys: 'tri_list', positions: [[0, 0, 0]] }
    })
    expect(bone.cubes[0].uv.north).toEqual({
      uv: [1, 2],
      uv_size: [-3, 4],
      uv_rotation: 270,
      material_instance: 'body'
    })
  })

  it('computes the box-UV unwrap span', () => {
    // size [w,h,d] = [4, 6, 2] → span [2*4+2*2, 2+6] = [12, 8]
    expect(boxUvSpan([4, 6, 2])).toEqual([12, 8])
    expect(boxUvSpan([4.9, 6.1, 2.2])).toEqual([12, 8])
  })

  it('reports malformed and deprecated geometry values without rejecting the editable document', () => {
    const document = parseGeometryDocument({
      'minecraft:geometry': [
        {
          description: { identifier: 'geometry.diagnostic', texture_width: '64' },
          bones: [
            {
              name: 'root',
              texture_meshes: { legacy: true },
              poly_mesh: { polys: 'tri_list' },
              cubes: [{ origin: 'not-a-vector', uv: { north: 'not-a-face' } }]
            }
          ]
        }
      ]
    })!
    expect(document.diagnostics).toEqual(
      expect.arrayContaining([
        'minecraft:geometry[0].description.texture_width must be a finite number.',
        'minecraft:geometry[0].bones[0].texture_meshes is a deprecated mesh field; it is preserved and previewed read-only.',
        'minecraft:geometry[0].bones[0].poly_mesh uses the legacy tri_list encoding; it is preserved but previewed read-only.',
        'minecraft:geometry[0].bones[0].cubes[0].origin must be a numeric [x, y, z] tuple.',
        'minecraft:geometry[0].bones[0].cubes[0].uv must be a numeric [u, v] tuple or per-face UV object.'
      ])
    )
  })

  it('preserves malformed fields and hierarchy diagnostics during serialization', () => {
    const source = {
      'minecraft:geometry': [
        {
          description: { identifier: 'geometry.malformed', texture_width: '64' },
          bones: [
            {
              name: 'child',
              parent: 'missing',
              cubes: [{ origin: 'bad', size: [1, 1, 1], uv: [0, 0] }]
            },
            { name: 'loop', parent: 'loop', cubes: [] },
            'opaque-bone'
          ]
        }
      ]
    }
    const document = parseGeometryDocument(source)!
    const serialized = JSON.parse(serializeGeometryDocument(document)) as Record<string, any>
    const geometry = serialized['minecraft:geometry'][0]
    expect(geometry.description.texture_width).toBe('64')
    expect(geometry.bones[0].cubes[0].origin).toBe('bad')
    expect(geometry.bones[2]).toBe('opaque-bone')
    expect(document.diagnostics).toEqual(
      expect.arrayContaining([
        'minecraft:geometry[0].bones.child.parent references missing bone "missing".',
        'minecraft:geometry[0].bones.loop participates in a parent cycle.'
      ])
    )
  })
})
