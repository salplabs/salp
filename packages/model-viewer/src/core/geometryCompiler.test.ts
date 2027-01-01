import { describe, expect, it } from 'vite-plus/test'
import { boxUvFaceRects, faceUvRegion } from './cubeUv'
import type { IGeoSchema } from '../schema/model'
import { compileBedrockGeometry, patchCubeUvs } from './geometryCompiler'
import { compiledElements, compiledFaces } from './compiledRecords'
import {
  bedrockToViewerCubeOrigin,
  bedrockToViewerPosition,
  bedrockToViewerRotation,
  multiplyMat4,
  pivotRotationMat4,
  rotationMat4,
  transformPoint,
  translationMat4
} from './math'
import type { BedrockFace, CompiledBedrockGeometry, Mat4, Vec3 } from './types'

function referencePivotRotationMat4([x, y, z]: Vec3): Mat4 {
  const [rx, ry, rz] = [x, y, z].map(v => (v * Math.PI) / 180)
  const [sx, cx] = [Math.sin(rx!), Math.cos(rx!)]
  const [sy, cy] = [Math.sin(ry!), Math.cos(ry!)]
  const [sz, cz] = [Math.sin(rz!), Math.cos(rz!)]
  const mx: Mat4 = [1, 0, 0, 0, 0, cx!, sx!, 0, 0, -sx!, cx!, 0, 0, 0, 0, 1]
  const my: Mat4 = [cy!, 0, -sy!, 0, 0, 1, 0, 0, sy!, 0, cy!, 0, 0, 0, 0, 1]
  const mz: Mat4 = [cz!, sz!, 0, 0, -sz!, cz!, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]
  return multiplyMat4(mz, multiplyMat4(my, mx))
}

function referencePivot(pivot: Vec3, rotation: Vec3): Mat4 {
  return multiplyMat4(
    translationMat4(pivot),
    multiplyMat4(
      referencePivotRotationMat4(rotation),
      translationMat4([-pivot[0], -pivot[1], -pivot[2]])
    )
  )
}

function faceUvs(model: CompiledBedrockGeometry, direction: BedrockFace) {
  const face = compiledFaces(model).find(entry => entry.direction === direction)!
  return Array.from(model.uvs.slice(face.vertexStart * 2, face.vertexStart * 2 + 8))
}

describe('compileBedrockGeometry', () => {
  it('emits exact face-specific Bedrock UV winding in logical texels', () => {
    const model = compileBedrockGeometry({
      description: { texture_width: 64, texture_height: 64 },
      bones: [
        {
          name: 'body',
          cubes: [
            {
              origin: [0, 0, 0],
              size: [2, 3, 4],
              uv: {
                west: { uv: [1, 2], uv_size: [4, 3] },
                east: { uv: [7, 8], uv_size: [4, 3] },
                down: { uv: [13, 14], uv_size: [2, 4] },
                up: { uv: [17, 18], uv_size: [2, 4] },
                north: { uv: [23, 24], uv_size: [2, 3] },
                south: { uv: [29, 30], uv_size: [2, 3] }
              }
            }
          ]
        }
      ]
    })

    // The viewer convention retains authored face names and side UV winding.
    // Up/down reverse both Bedrock endpoints.
    expect(faceUvs(model, 'west')).toEqual([1, 2, 5, 2, 1, 5, 5, 5])
    expect(faceUvs(model, 'east')).toEqual([7, 8, 11, 8, 7, 11, 11, 11])
    expect(faceUvs(model, 'down')).toEqual([15, 18, 13, 18, 15, 14, 13, 14])
    expect(faceUvs(model, 'up')).toEqual([19, 22, 17, 22, 19, 18, 17, 18])
    expect(faceUvs(model, 'north')).toEqual([23, 24, 25, 24, 23, 27, 25, 27])
    expect(faceUvs(model, 'south')).toEqual([29, 30, 31, 30, 29, 33, 31, 33])
  })

  it('uses cube dimensions for missing per-face sizes and omits absent faces', () => {
    const model = compileBedrockGeometry({
      description: { texture_width: 16, texture_height: 16 },
      bones: [{ name: 'body', cubes: [{ size: [2, 3, 4], uv: { north: { uv: [1, 2] }, up: {} } }] }]
    })
    expect(compiledFaces(model).map(face => face.direction)).toEqual(['up', 'north'])
    expect(faceUvs(model, 'north')).toEqual([1, 2, 3, 2, 1, 5, 3, 5])
    expect(faceUvs(model, 'up')).toEqual([2, 4, 0, 4, 2, 0, 0, 0])
  })

  it('permutes signed UV rectangles in clockwise 90-degree steps', () => {
    const rotations = [0, 90, 180, 270] as const
    const models = rotations.map(uv_rotation =>
      compileBedrockGeometry({
        description: { texture_width: 16, texture_height: 16 },
        bones: [
          {
            name: 'body',
            cubes: [
              { size: [2, 2, 2], uv: { north: { uv: [1, 2], uv_size: [-2, 3], uv_rotation } } }
            ]
          }
        ]
      })
    )
    expect(faceUvs(models[0]!, 'north')).toEqual([1, 2, -1, 2, 1, 5, -1, 5])
    expect(faceUvs(models[1]!, 'north')).toEqual([1, 5, 1, 2, -1, 5, -1, 2])
    expect(faceUvs(models[2]!, 'north')).toEqual([-1, 5, 1, 5, -1, 2, 1, 2])
    expect(faceUvs(models[3]!, 'north')).toEqual([-1, 2, -1, 5, 1, 2, 1, 5])
  })

  it('uses canonical box UV rectangles and mirrors the east/west regions', () => {
    const source: IGeoSchema = {
      description: { texture_width: 32, texture_height: 32 },
      bones: [{ name: 'body', cubes: [{ size: [2, 3, 4], uv: [5, 7] as [number, number] }] }]
    }
    const normal = compileBedrockGeometry(source)
    const mirrored = compileBedrockGeometry({
      ...source,
      bones: [{ name: 'body', cubes: [{ size: [2, 3, 4], uv: [5, 7], mirror: true }] }]
    })
    expect(faceUvs(normal, 'east')).toEqual([5, 11, 9, 11, 5, 14, 9, 14])
    expect(faceUvs(normal, 'west')).toEqual([11, 11, 15, 11, 11, 14, 15, 14])
    expect(faceUvs(normal, 'up')).toEqual([11, 11, 9, 11, 11, 7, 9, 7])
    expect(faceUvs(normal, 'down')).toEqual([13, 7, 11, 7, 13, 11, 11, 11])
    expect(faceUvs(normal, 'north')).toEqual([9, 11, 11, 11, 9, 14, 11, 14])
    expect(faceUvs(normal, 'south')).toEqual([15, 11, 17, 11, 15, 14, 17, 14])
    expect(faceUvs(mirrored, 'east')).toEqual([15, 11, 11, 11, 15, 14, 11, 14])
    expect(faceUvs(mirrored, 'west')).toEqual([9, 11, 5, 11, 9, 14, 5, 14])
    expect(faceUvs(mirrored, 'north')).toEqual([11, 11, 9, 11, 11, 14, 9, 14])
    expect(faceUvs(mirrored, 'south')).toEqual([17, 11, 15, 11, 17, 14, 15, 14])
    const boneMirrored = compileBedrockGeometry({
      ...source,
      bones: [{ name: 'body', mirror: true, cubes: [{ size: [2, 3, 4], uv: [5, 7] }] }]
    })
    expect(faceUvs(boneMirrored, 'east')).toEqual(faceUvs(mirrored, 'east'))
    expect(
      faceUvs(
        compileBedrockGeometry({
          ...source,
          bones: [
            { name: 'body', mirror: true, cubes: [{ size: [2, 3, 4], uv: [5, 7], mirror: false }] }
          ]
        }),
        'east'
      )
    ).toEqual(faceUvs(normal, 'east'))
  })

  it('exposes box UV panels under their authored face names', () => {
    const expected = {
      east: { origin: [5, 11], size: [4, 3] },
      west: { origin: [11, 11], size: [4, 3] },
      north: { origin: [9, 11], size: [2, 3] },
      south: { origin: [15, 11], size: [2, 3] },
      up: { origin: [11, 11], size: [-2, -4] },
      down: { origin: [13, 7], size: [-2, 4] }
    }
    const faces = boxUvFaceRects([5, 7], [2, 3, 4])
    for (const face of Object.keys(expected) as BedrockFace[]) {
      const { x, y, width, height, flipX, flipY } = faceUvRegion(faces[face], face)
      expect({
        origin: [flipX ? x + width : x, flipY ? y + height : y],
        size: [flipX ? -width : width, flipY ? -height : height]
      }).toEqual(expected[face])
    }
  })

  it('reports malformed face rotations in north, east, south, west, up, down order', () => {
    const bad = { uv: [0, 0] as [number, number], uv_rotation: 45 }
    const model = compileBedrockGeometry({
      bones: [
        {
          name: 'body',
          cubes: [
            {
              size: [1, 1, 1],
              uv: { down: bad, west: bad, up: bad, east: bad, north: bad, south: bad }
            }
          ]
        }
      ]
    })
    expect(
      model.diagnostics
        .filter(entry => entry.code === 'invalid-uv-rotation')
        .map(entry => entry.face)
    ).toEqual(['north', 'east', 'south', 'west', 'up', 'down'])
  })

  it('diagnoses malformed rotations and normalizes signed 90-degree steps', () => {
    const invalid = compileBedrockGeometry({
      bones: [
        {
          name: 'body',
          cubes: [{ size: [1, 1, 1], uv: { north: { uv: [0, 0], uv_rotation: 45 } } }]
        }
      ]
    })
    expect(compiledFaces(invalid)[0]?.uvRotation).toBe(0)
    expect(invalid.diagnostics.some(entry => entry.code === 'invalid-uv-rotation')).toBe(true)
    const normalized = compileBedrockGeometry({
      bones: [
        {
          name: 'body',
          cubes: [{ size: [1, 1, 1], uv: { north: { uv: [0, 0], uv_rotation: -90 } } }]
        }
      ]
    })
    expect(compiledFaces(normalized)[0]?.uvRotation).toBe(270)
  })

  it('keeps every triangle outward-facing in Bedrock model space', () => {
    const model = compileBedrockGeometry({
      description: { texture_width: 16, texture_height: 16 },
      bones: [{ name: 'body', cubes: [{ origin: [1, 2, 3], size: [2, 3, 4], uv: [0, 0] }] }]
    })
    for (const face of compiledFaces(model)) {
      const [ia, ib, ic] = model.indices.slice(face.indexStart, face.indexStart + 3)
      const point = (index: number) => model.positions.slice(index * 3, index * 3 + 3)
      const a = point(ia!),
        b = point(ib!),
        c = point(ic!)
      const ab = [b[0]! - a[0]!, b[1]! - a[1]!, b[2]! - a[2]!]
      const ac = [c[0]! - a[0]!, c[1]! - a[1]!, c[2]! - a[2]!]
      const cross = [
        ab[1]! * ac[2]! - ab[2]! * ac[1]!,
        ab[2]! * ac[0]! - ab[0]! * ac[2]!,
        ab[0]! * ac[1]! - ab[1]! * ac[0]!
      ]
      const normal = model.normals.slice(face.vertexStart * 3, face.vertexStart * 3 + 3)
      expect(
        cross[0]! * normal[0]! + cross[1]! * normal[1]! + cross[2]! * normal[2]!
      ).toBeGreaterThan(0)
    }
  })

  it('places all six faces in the Blockbench viewer basis (X reflected)', () => {
    const model = compileBedrockGeometry({
      description: { texture_width: 32, texture_height: 32 },
      bones: [{ name: 'body', cubes: [{ origin: [10, 20, 30], size: [2, 3, 4], uv: [0, 0] }] }]
    })
    // Bedrock origin 10 size 2 → viewer origin -(10+2) = -12, span [-12, -10].
    const expected = {
      west: {
        normal: [-1, 0, 0],
        corners: [
          [-12, 23, 30],
          [-12, 23, 34],
          [-12, 20, 30],
          [-12, 20, 34]
        ]
      },
      east: {
        normal: [1, 0, 0],
        corners: [
          [-10, 23, 34],
          [-10, 23, 30],
          [-10, 20, 34],
          [-10, 20, 30]
        ]
      },
      down: {
        normal: [0, -1, 0],
        corners: [
          [-12, 20, 34],
          [-10, 20, 34],
          [-12, 20, 30],
          [-10, 20, 30]
        ]
      },
      up: {
        normal: [0, 1, 0],
        corners: [
          [-12, 23, 30],
          [-10, 23, 30],
          [-12, 23, 34],
          [-10, 23, 34]
        ]
      },
      north: {
        normal: [0, 0, -1],
        corners: [
          [-10, 23, 30],
          [-12, 23, 30],
          [-10, 20, 30],
          [-12, 20, 30]
        ]
      },
      south: {
        normal: [0, 0, 1],
        corners: [
          [-12, 23, 34],
          [-10, 23, 34],
          [-12, 20, 34],
          [-10, 20, 34]
        ]
      }
    } as const
    for (const face of compiledFaces(model)) {
      if (!face.direction) throw new Error('Expected a cube face')
      const golden = expected[face.direction]
      const corners = Array.from({ length: 4 }, (_, corner) =>
        Array.from(
          model.positions.slice(
            (face.vertexStart + corner) * 3,
            (face.vertexStart + corner + 1) * 3
          )
        )
      )
      expect(corners, face.direction).toEqual(golden.corners)
      expect(
        Array.from(model.normals.slice(face.vertexStart * 3, face.vertexStart * 3 + 3)),
        face.direction
      ).toEqual(golden.normal)
    }
  })

  it('returns bind hierarchy, metadata, diagnostics, and transferable buffers', () => {
    const model = compileBedrockGeometry({
      description: { texture_width: 32, texture_height: 16 },
      bones: [
        { name: 'root', pivot: [1, 2, 3], rotation: [0, 90, 0], render_group_id: 2 },
        {
          name: 'child',
          parent: 'root',
          pivot: [4, 5, 6],
          cubes: [
            { origin: [0, 0, 0], size: [1, 1, 1], uv: { north: { material_instance: 'front' } } }
          ],
          locators: {
            hand: { offset: [1, 2, 3], rotation: [4, 5, 6], ignore_inherited_scale: true }
          }
        },
        { name: 'orphan', parent: 'missing' }
      ]
    })
    expect(model.bones[1]?.parentIndex).toBe(0)
    expect(model.bones[0]?.renderGroupId).toBe(2)
    expect(compiledFaces(model)[0]?.materialInstance).toBe('front')
    expect(model.locators[0]).toMatchObject({
      name: 'hand',
      boneIndex: 1,
      ignoreInheritedScale: true
    })
    // Joints sit at viewer-space pivots; geometry matrices keep the T*R*T(-pivot) bind bake.
    expect(model.bones[0]?.restMatrix.slice(12, 15)).toEqual([-1, 2, 3])
    expect(model.bones[1]?.restMatrix.slice(12, 15)).not.toEqual(
      model.bones[1]?.geometryMatrix.slice(12, 15)
    )
    expect(model.diagnostics.some(entry => entry.code === 'missing-parent')).toBe(true)
    expect(structuredClone(model).positions).toEqual(model.positions)
    expect(
      [
        model.positions.buffer,
        model.normals.buffer,
        model.uvs.buffer,
        model.indices.buffer,
        model.boneIndices.buffer
      ].every(buffer => buffer instanceof ArrayBuffer)
    ).toBe(true)
    const transferable = structuredClone(model)
    const buffers = [
      transferable.positions.buffer,
      transferable.normals.buffer,
      transferable.uvs.buffer,
      transferable.indices.buffer,
      transferable.boneIndices.buffer
    ]
    const transferred = structuredClone(transferable, { transfer: buffers })
    expect(transferred.positions.length).toBe(model.positions.length)
    expect(buffers.every(buffer => buffer.byteLength === 0)).toBe(true)
  })

  it('reports hierarchy cycles and keeps inflated zero-sized cubes renderable', () => {
    const model = compileBedrockGeometry({
      bones: [
        {
          name: 'a',
          parent: 'b',
          cubes: [{ origin: [2, 3, 4], size: [0, 0, 0], inflate: 1, uv: [0, 0] }]
        },
        { name: 'b', parent: 'a' }
      ]
    })
    expect(model.diagnostics.some(entry => entry.code === 'bone-cycle')).toBe(true)
    expect(compiledElements(model)[0]?.bounds).toEqual({ min: [-3, 2, 3], max: [-1, 4, 5] })
  })

  it('lays a legacy (1.8.0) body down through its bone rotation, which cubes cannot carry', () => {
    // geometry.pig in 1.8.0, as modernized for the compiler: legacy cubes
    // have no rotation or pivot, so the cube-pivot rule never applies.
    const model = compileBedrockGeometry({
      description: { identifier: 'geometry.pig', texture_width: 64, texture_height: 32 },
      bones: [
        {
          name: 'body',
          pivot: [0, 13, 2],
          rotation: [90, 0, 0],
          cubes: [{ origin: [-5, 7, -5], size: [10, 16, 8], uv: [28, 8] }]
        }
      ]
    })
    const bounds = compiledElements(model)[0]!.bounds
    expect(bounds.min[1]).toBeCloseTo(6)
    expect(bounds.max[1]).toBeCloseTo(14)
  })

  // Cube rotation and pivot exist from format 1.12.0 on; the compiler sees
  // every 1.12+ document the same way.
  it('turns a 1.12+ cube around its explicit pivot when it has one', () => {
    const model = compileBedrockGeometry({
      bones: [
        {
          name: 'body',
          pivot: [0, 0, 0],
          cubes: [
            {
              origin: [-5, 2, -5],
              size: [10, 16, 8],
              pivot: [0, 13, 2],
              rotation: [90, 0, 0],
              uv: [0, 0]
            }
          ]
        }
      ]
    })
    const bounds = compiledElements(model)[0]!.bounds
    expect(bounds.min[1]).toBeCloseTo(6)
    expect(bounds.max[1]).toBeCloseTo(14)
  })

  it('rotates a cube without its own pivot around its center, not its bone pivot', () => {
    // The pig's body: a standing box laid down onto its legs (y 6 to 14).
    const model = compileBedrockGeometry({
      bones: [
        {
          name: 'body',
          pivot: [0, 0, 0],
          cubes: [{ origin: [-5, 2, -5], size: [10, 16, 8], rotation: [90, 0, 0], uv: [0, 0] }]
        }
      ]
    })
    const bounds = compiledElements(model)[0]!.bounds
    expect(bounds.min[1]).toBeCloseTo(6)
    expect(bounds.max[1]).toBeCloseTo(14)
  })

  it('diagnoses a null polygon corner without dropping the next valid triangle', () => {
    const model = compileBedrockGeometry({
      bones: [
        {
          name: 'mesh',
          poly_mesh: {
            positions: [
              [0, 0, 0],
              [1, 0, 0],
              [0, 1, 0]
            ],
            normals: [[0, 0, 1]],
            uvs: [[0, 0]],
            polys: [
              [null as never, [1, 0, 0], [2, 0, 0]],
              [
                [0, 0, 0],
                [1, 0, 0],
                [2, 0, 0]
              ]
            ]
          }
        }
      ]
    })
    expect(model.diagnostics).toContainEqual(
      expect.objectContaining({ code: 'invalid-index', bone: 'mesh' })
    )
    expect(Array.from(model.indices)).toEqual([0, 1, 2])
  })

  it('compiles indexed poly meshes and diagnoses deprecated encodings', () => {
    const indexed = compileBedrockGeometry({
      description: { texture_width: 16, texture_height: 16 },
      bones: [
        {
          name: 'mesh',
          poly_mesh: {
            positions: [
              [0, 0, 0],
              [1, 0, 0],
              [0, 1, 0]
            ],
            normals: [[0, 0, 1]],
            uvs: [
              [0, 0],
              [1, 0],
              [0, 1]
            ],
            polys: [
              [
                [0, 0, 0],
                [1, 0, 1],
                [2, 0, 2]
              ]
            ]
          }
        }
      ]
    })
    expect(compiledElements(indexed)[0]?.kind).toBe('poly-mesh')
    expect(Array.from(indexed.indices)).toEqual([0, 1, 2])
    const legacy = compileBedrockGeometry({
      bones: [{ name: 'mesh', poly_mesh: { polys: 'tri_list' } }]
    })
    expect(legacy.diagnostics.some(entry => entry.code === 'invalid-poly-mesh')).toBe(true)
    const textureMesh = compileBedrockGeometry({
      bones: [{ name: 'mesh', texture_meshes: [{ texture: 'default' }] }]
    })
    expect(textureMesh.diagnostics.some(entry => entry.code === 'unsupported-texture-mesh')).toBe(
      true
    )
  })
})

describe('Blockbench axis parity', () => {
  it('matches Blockbench for Y-rotated hull cubes', () => {
    const origin: Vec3 = [30, -2, 60]
    const size: Vec3 = [2, 24, 20]
    const pivot: Vec3 = [32, 0, 60]
    const rotation: Vec3 = [0, -22.5, 0]
    const from = bedrockToViewerCubeOrigin(origin, size)
    const piv = bedrockToViewerPosition(pivot)
    const rot = bedrockToViewerRotation(rotation)
    const ours = transformPoint(pivotRotationMat4(piv, rot), from)
    const blockbench = transformPoint(referencePivot(piv, rot), from)
    expect(ours[0]).toBeCloseTo(blockbench[0]!, 8)
    expect(ours[1]).toBeCloseTo(blockbench[1]!, 8)
    expect(ours[2]).toBeCloseTo(blockbench[2]!, 8)
    const far = transformPoint(pivotRotationMat4(piv, rot), [
      from[0] + size[0],
      from[1],
      from[2] + size[2]
    ] as Vec3)
    expect(Math.hypot(far[0]! - -30, far[2]! - 80)).toBeGreaterThan(1)
  })

  it('matches Blockbench for multi-axis propeller plate transforms', () => {
    const bonePivot = bedrockToViewerPosition([-0.5, -12.5, 88.5])
    const boneRot = bedrockToViewerRotation([0, 0, 90])
    const origin = bedrockToViewerCubeOrigin([-5, -12, 70.5], [5, 7, 1])
    const cubePivot = bedrockToViewerPosition([0, -12.5, 71.5])
    const cubeRot = bedrockToViewerRotation([-15, 15, 0])
    const ours = transformPoint(
      multiplyMat4(pivotRotationMat4(bonePivot, boneRot), pivotRotationMat4(cubePivot, cubeRot)),
      origin
    )
    const blockbench = transformPoint(
      multiplyMat4(referencePivot(bonePivot, boneRot), referencePivot(cubePivot, cubeRot)),
      origin
    )
    expect(ours[0]).toBeCloseTo(blockbench[0]!, 8)
    expect(ours[1]).toBeCloseTo(blockbench[1]!, 8)
    expect(ours[2]).toBeCloseTo(blockbench[2]!, 8)
  })

  it('uses the same ZYX Euler basis as rotationMat4', () => {
    const rotation: Vec3 = [12, -34, 56]
    const pivot: Vec3 = [1, 2, 3]
    expect(pivotRotationMat4(pivot, rotation)).toEqual(referencePivot(pivot, rotation))
    expect(rotationMat4(rotation)).toEqual(referencePivotRotationMat4(rotation))
  })
})

it('patches mixed mirrored box and rotated face UVs atomically, matching a full compile', () => {
  const source: IGeoSchema = {
    bones: [
      {
        name: 'root',
        mirror: true,
        cubes: [
          { size: [-3, 4, 2.5], uv: [1, 2] },
          {
            size: [2, 4, 6],
            uv: { up: { uv: [0, 0] }, north: { uv: [1, 1], material_instance: 'glass' } }
          }
        ]
      }
    ]
  }
  const data = compileBedrockGeometry(source)
  const cubes = source.bones![0]!.cubes!
  const original = data.uvs.slice()
  cubes[0]!.uv = [10, 4]
  cubes[1]!.uv = { up: { uv: [3, 4], uv_rotation: 90 } }
  expect(patchCubeUvs(source, data, [0, 1])).toBe(false)
  expect(data.uvs).toEqual(original)
  cubes[1]!.uv.north = {
    uv: [5, 6],
    uv_size: [-1, 2],
    uv_rotation: -90,
    material_instance: 'glass'
  }
  expect(patchCubeUvs(source, data, [0, 1])).toBe(true)
  const reference = compileBedrockGeometry(source)
  expect(data.uvs).toEqual(reference.uvs)
  expect(data.faces.uvRotation).toEqual(reference.faces.uvRotation)
})
