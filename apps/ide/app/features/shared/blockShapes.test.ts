import { describe, expect, it } from 'vitest'
import { readBlockModels } from './blockShapes'

const STONE = { '*': 'textures/blocks/stone' }

function model(shapes: Record<string, unknown>, name = 'block') {
  return readBlockModels(shapes).templates[name]!
}

function cubes(shapes: Record<string, unknown>, name?: string) {
  return model(shapes, name).geometry.bones![0]!.cubes!
}

describe('block shapes', () => {
  it('places boxes in geometry coordinates, with each face showing what it covers', () => {
    const [cube] = cubes({
      block: { textures: STONE, boxes: [{ box: [0, 0, 0, 4, 8, 2], faces: { south: null } }] }
    })
    expect(cube).toMatchObject({ origin: [4, 0, -8], size: [4, 8, 2] })
    expect(cube!.uv).not.toHaveProperty('south')
    // Seen from the north, west is on the right.
    expect(cube!.uv).toMatchObject({
      north: { uv: [12, 8], uv_size: [4, 8], material_instance: '*' }
    })
  })

  it('reads the slot, rectangle and turn of a face', () => {
    const [cube] = cubes({
      block: {
        textures: { side: 'a', top: 'b' },
        boxes: [
          {
            box: [0, 0, 0, 16, 16, 16],
            texture: 'side',
            faces: {
              sides: [0, 0, 8, 8],
              east: [8, 0, 0, 8],
              up: 'top',
              down: { texture: 'top', uv: [0, 0, 4, 4], turn: 90 }
            }
          }
        ]
      }
    })
    expect(cube!.uv).toMatchObject({
      north: { uv: [0, 0], uv_size: [8, 8], material_instance: 'side' },
      east: { uv: [8, 0], uv_size: [-8, 8] },
      up: { material_instance: 'top' },
      down: { uv: [4, 4], uv_size: [-4, -4], uv_rotation: 90 }
    })
  })

  it('gives a flat box its two big faces only', () => {
    const [cube] = cubes({ block: { textures: STONE, boxes: [{ box: [0, 0, 8, 16, 16, 8] }] } })
    expect(Object.keys(cube!.uv!)).toEqual(['north', 'south'])
  })

  it('takes the faces of an entity texture from the unfolded box', () => {
    const [cube] = cubes({
      block: { textures: STONE, boxes: [{ box: [4, 0, 4, 12, 8, 12], unfold: [0, 0] }] }
    })
    expect(cube!.uv).toMatchObject({ north: { uv: [8, 8], uv_size: [8, 8] } })
  })

  it('shows only the inside of an `inside` box', () => {
    const walls = cubes({
      block: { textures: STONE, boxes: [{ box: [4, 0, 4, 12, 8, 12], inside: true }] }
    })
    expect(walls).toHaveLength(6)
    // The wall in the north shows the face that looks south, into the box.
    expect(walls[0]).toMatchObject({ origin: [-4, 0, -4], size: [8, 8, 0] })
    expect(Object.keys(walls[0]!.uv!)).toEqual(['south'])
  })

  it('builds a shape on another one', () => {
    const shapes = {
      base: { textures: STONE, boxes: [{ box: [0, 0, 0, 16, 2, 16], rotation: [0, 45, 0] }] },
      block: {
        like: 'base',
        move: [0, 4, 0],
        textures: { extra: 'textures/blocks/dirt' },
        boxes: [{ box: [0, 0, 0, 1, 1, 1], texture: 'extra' }]
      }
    }
    expect(model(shapes).textures).toEqual({ ...STONE, extra: 'textures/blocks/dirt' })
    expect(cubes(shapes)).toMatchObject([
      { origin: [-8, 4, -8], pivot: [0, 5, 0] },
      { origin: [7, 0, -8] }
    ])
    expect(cubes(shapes, 'base')).toMatchObject([{ origin: [-8, 0, -8] }])
  })

  it('keeps Bedrock geometry as it is', () => {
    const geometry = { bones: [{ name: 'root' }] }
    expect(readBlockModels({ geometry })).toEqual({ geometries: { geometry }, templates: {} })
  })

  it('gives a shape without textures a geometry too', () => {
    const { geometries, templates } = readBlockModels({
      door: { boxes: [{ box: [0, 0, 0, 3, 16, 16], texture: 'bottom' }] }
    })
    expect(geometries.door).toBe(templates.door!.geometry)
    expect(geometries.door!.bones![0]!.cubes).toMatchObject([{ size: [3, 16, 16] }])
    expect(templates.door!.textures).toEqual({})
  })

  it('names a shape that leads nowhere', () => {
    expect(() => readBlockModels({ a: { like: 'b' } })).toThrow('a is like b, which does not exist')
    expect(() => readBlockModels({ a: { like: 'a' } })).toThrow('which is like itself')
  })
})
