import { Euler, MeshBasicMaterial, Vector3 } from '@salpland/scene'
import { compiledFaces } from './compiledRecords'
import { describe, expect, it } from 'vite-plus/test'
import type { IGeoSchema, IUVObj } from '../Schema/Model'
import { BedrockModelInstance } from '../scene/BedrockModelInstance'
import { compileBedrockGeometry } from './geometryCompiler'
import type { BedrockFace, Vec2, Vec3 } from './types'

// Goldens verified against Blockbench c9ace42ef1b770bdadfe656729c7833b8feb37d2:
// js/util/three_custom.js (setShape), js/formats/bedrock/bedrock.js (parseCube),
// js/outliner/types/cube.js (updateUV). Its custom face corners matter here;
// plain Three BoxGeometry uses a different up/down corner convention.
// A non-cubic, off-center cube makes axis swaps distinguishable. These goldens
// associate authored texture corners (TL, TR, BL, BR) with physical viewer-space
// corners, rather than checking UV and position buffers independently.
// Viewer X is reflected: Bedrock [10, 20, 30] + [2, 3, 4] spans X [-12, -10].
const textureCorners: Record<BedrockFace, Vec3[]> = {
  west: [
    [-12, 23, 30],
    [-12, 23, 34],
    [-12, 20, 30],
    [-12, 20, 34]
  ],
  east: [
    [-10, 23, 34],
    [-10, 23, 30],
    [-10, 20, 34],
    [-10, 20, 30]
  ],
  north: [
    [-10, 23, 30],
    [-12, 23, 30],
    [-10, 20, 30],
    [-12, 20, 30]
  ],
  south: [
    [-12, 23, 34],
    [-10, 23, 34],
    [-12, 20, 34],
    [-10, 20, 34]
  ],
  up: [
    [-10, 23, 34],
    [-12, 23, 34],
    [-10, 23, 30],
    [-12, 23, 30]
  ],
  down: [
    [-10, 20, 30],
    [-12, 20, 30],
    [-10, 20, 34],
    [-12, 20, 34]
  ]
}
const directions = Object.keys(textureCorners) as BedrockFace[]
const textureSize: Vec2 = [64, 128]

function source(uv: IUVObj | Vec2, mirror?: boolean, boneMirror = false): IGeoSchema {
  return {
    description: { texture_width: textureSize[0], texture_height: textureSize[1] },
    bones: [
      {
        name: 'body',
        mirror: boneMirror,
        cubes: [{ origin: [10, 20, 30], size: [2, 3, 4], uv, mirror }]
      }
    ]
  }
}

function endpoints([u, v]: Vec2, [w, h]: Vec2): Vec2[] {
  return [
    [u, v],
    [u + w, v],
    [u, v + h],
    [u + w, v + h]
  ]
}

function expectTextureCorners(
  geometry: IGeoSchema,
  faceName: BedrockFace,
  positions: Vec3[],
  uvs: Vec2[]
) {
  const compiled = compileBedrockGeometry(geometry)
  const face = compiledFaces(compiled).find(face => face.direction === faceName)!
  const material = new MeshBasicMaterial()
  const instance = new BedrockModelInstance(geometry, () => ({ material }))
  try {
    // Exercise the editor's dirty-cube UV path as well as initial mesh creation.
    for (const liveUpdate of [false, true]) {
      const offset = liveUpdate ? 3 : 0
      if (liveUpdate) {
        const next = structuredClone(geometry)
        const uv = next.bones![0]!.cubes![0]!.uv!
        if (Array.isArray(uv)) uv[0] += offset
        else for (const entry of Object.values(uv)) entry!.uv![0] += offset
        expect(
          instance.updateGeometry(next, [{ kind: 'cube-uv', bone: 'body', cube: 0 }]).rebuilt
        ).toBe(false)
      }
      const mesh = instance.renderMeshes[0]!
      const gpuPositions = mesh.geometry.getAttribute('position')
      const gpuUvs = mesh.geometry.getAttribute('uv')
      for (let corner = 0; corner < 4; corner++) {
        // Find by physical position, independent of compiler vertex order.
        const vertex = Array.from({ length: 4 }, (_, i) => face.vertexStart + i).find(i =>
          positions[corner]!.every(
            (coordinate, axis) => Math.abs(compiled.positions[i * 3 + axis]! - coordinate) < 1e-5
          )
        )!
        expect(vertex, `${faceName} texture corner ${corner}`).toBeDefined()
        if (!liveUpdate) {
          expect(Array.from(compiled.uvs.slice(vertex * 2, vertex * 2 + 2))).toEqual(uvs[corner])
        }
        for (const [axis, coordinate] of [
          gpuPositions.getX(vertex),
          gpuPositions.getY(vertex),
          gpuPositions.getZ(vertex)
        ].entries()) {
          expect(coordinate).toBeCloseTo(positions[corner]![axis]!, 5)
        }
        expect(gpuUvs.getX(vertex)).toBeCloseTo((uvs[corner]![0] + offset) / textureSize[0], 7)
        expect(gpuUvs.getY(vertex)).toBeCloseTo(1 - uvs[corner]![1] / textureSize[1], 7)
      }
    }
  } finally {
    instance.dispose()
    material.dispose()
  }
}

describe('cube texture corners in the Bedrock viewer basis', () => {
  const perFaceCases = [2, -2].flatMap(width =>
    [4, -4].flatMap(height => [0, 90, 180, 270].map(rotation => ({ width, height, rotation })))
  )
  for (const face of directions) {
    it.each(perFaceCases)(
      `${face}: size [$width, $height], rotation $rotation`,
      ({ width, height, rotation }) => {
        const uv = Object.fromEntries(
          directions.map((name, i) => [
            name,
            {
              uv: [17 + i * 5, 19],
              uv_size: [width, height],
              uv_rotation: rotation
            }
          ])
        ) as IUVObj
        // Locate original TL, TR, BL, BR texels after authored UV rotation.
        const rotatedCorners = [
          [0, 1, 2, 3],
          [1, 3, 0, 2],
          [3, 2, 1, 0],
          [2, 0, 3, 1]
        ]
        const positions = rotatedCorners[rotation / 90]!.map(i => textureCorners[face][i]!)
        expectTextureCorners(source(uv), face, positions, endpoints(uv[face]!.uv!, [width, height]))
      }
    )
  }

  // Root-like synthetic geometry: rotated cuboids and plates with independent
  // per-face regions, including the signed bottom UV common in Bedrock exports.
  // Match UVs to physical corners, so a face swap cannot hide behind correct
  // atlas bounds. The helper checks initial buffers and dirty-cube UV updates.
  for (const flatAxis of [null, 0, 1, 2]) {
    for (const rotated of [false, true]) {
      for (const face of directions.filter(
        face =>
          flatAxis === null ||
          (flatAxis === 0
            ? ['east', 'west']
            : flatAxis === 1
              ? ['up', 'down']
              : ['north', 'south']
          ).includes(face)
      )) {
        it(`${face}: ${flatAxis === null ? 'cuboid' : `plate axis ${flatAxis}`}, rotated=${rotated}`, () => {
          const uv = Object.fromEntries(
            directions.map((name, i) => [
              name,
              {
                uv: [8 + i * 5, 9],
                uv_size: [2, name === 'down' ? -4 : 4],
                material_instance: name
              }
            ])
          ) as IUVObj
          const geometry = source(uv)
          const cube = geometry.bones![0]!.cubes![0]!
          if (flatAxis !== null) cube.size![flatAxis] = 0
          const positions = textureCorners[face].map(corner => {
            const point = [...corner] as Vec3
            if (flatAxis !== null) point[flatAxis] = [-10, 20, 30][flatAxis]!
            return point
          })
          if (rotated) {
            cube.pivot = [7, 11, 13]
            cube.rotation = [17, 29, 43]
            const pivot = new Vector3(-7, 11, 13)
            const rotation = new Euler(
              (-17 * Math.PI) / 180,
              (-29 * Math.PI) / 180,
              (43 * Math.PI) / 180,
              'ZYX'
            )
            for (const [index, point] of positions.entries()) {
              positions[index] = new Vector3(...point)
                .sub(pivot)
                .applyEuler(rotation)
                .add(pivot)
                .toArray() as Vec3
            }
          }
          expectTextureCorners(
            geometry,
            face,
            positions,
            endpoints(uv[face]!.uv!, uv[face]!.uv_size!)
          )
          const compiled = compileBedrockGeometry(geometry)
          expect(
            compiledFaces(compiled).find(entry => entry.direction === face)?.materialInstance
          ).toBe(face)
        })
      }
    }
  }

  // Exact atlas corners for box UV [5, 7] with size [2, 3, 4]. Bottom box UV
  // has the opposite V direction to a positive per-face rectangle.
  const boxEndpoints: Record<BedrockFace, Vec2[]> = {
    east: [
      [5, 11],
      [9, 11],
      [5, 14],
      [9, 14]
    ],
    west: [
      [11, 11],
      [15, 11],
      [11, 14],
      [15, 14]
    ],
    north: [
      [9, 11],
      [11, 11],
      [9, 14],
      [11, 14]
    ],
    south: [
      [15, 11],
      [17, 11],
      [15, 14],
      [17, 14]
    ],
    up: [
      [9, 7],
      [11, 7],
      [9, 11],
      [11, 11]
    ],
    down: [
      [11, 11],
      [13, 11],
      [11, 7],
      [13, 7]
    ]
  }
  for (const face of directions) {
    it.each([
      { label: 'unmirrored', cubeMirror: false, boneMirror: false, mirror: false },
      { label: 'cube mirror', cubeMirror: true, boneMirror: false, mirror: true },
      { label: 'inherited bone mirror', cubeMirror: undefined, boneMirror: true, mirror: true },
      { label: 'cube disables bone mirror', cubeMirror: false, boneMirror: true, mirror: false },
      { label: 'cube and bone mirror', cubeMirror: true, boneMirror: true, mirror: true }
    ])(`${face}: box UV $label`, ({ cubeMirror, boneMirror, mirror }) => {
      const panel = mirror && face === 'east' ? 'west' : mirror && face === 'west' ? 'east' : face
      const uvs = boxEndpoints[panel]
      const mirroredUvs = mirror ? [uvs[1]!, uvs[0]!, uvs[3]!, uvs[2]!] : uvs
      expectTextureCorners(
        source([5, 7], cubeMirror, boneMirror),
        face,
        textureCorners[face],
        mirroredUvs
      )
    })
  }
})
