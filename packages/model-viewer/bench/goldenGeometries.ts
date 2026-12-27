/**
 * Geometries the compiler's golden test pins: every feature the compiler
 * reads, so a rewrite can prove it emits the same vertices, faces and
 * elements as the reference implementation did.
 */
import type { IGeoSchema } from '../lib/Schema/Model'
import { rigFixture } from './fixtures'

const perFace = {
  west: { uv: [1, 2], uv_size: [4, 3], uv_rotation: 90 },
  east: { uv: [7, 8], uv_size: [-4, 3] },
  down: { uv: [13, 14], uv_size: [2, 4], material_instance: 'under' },
  up: { uv: [17, 18], uv_size: [2, -4], uv_rotation: 270 },
  north: { uv: [23, 24] },
  south: { uv: [29, 30], uv_size: [2, 3], uv_rotation: 180, material_instance: 'front' }
}

export const goldenGeometries: Record<string, IGeoSchema> = {
  'per-face uv': {
    description: { identifier: 'geometry.per_face', texture_width: 64, texture_height: 32 },
    bones: [
      {
        name: 'body',
        pivot: [0, 6, 0],
        rotation: [10, 20, 30],
        cubes: [
          { origin: [-2, 0, -2], size: [2, 3, 4], uv: perFace as never },
          { origin: [0, 4, 0], size: [1, 1, 1], uv: { north: { uv: [0, 0] }, up: {} } as never }
        ]
      }
    ]
  },
  'box uv, mirror, inflate, cube pivot': {
    description: { identifier: 'geometry.box', texture_width: 64, texture_height: 64 },
    bones: [
      {
        name: 'root',
        pivot: [0, 0, 0],
        mirror: true,
        inflate: 0.25,
        cubes: [
          { origin: [-4, 0, -4], size: [8, 8, 8], uv: [0, 0] },
          { origin: [4, 0, 0], size: [2, 3, 1], uv: [32, 0], mirror: false, inflate: -0.5 },
          { origin: [0, 8, 0], size: [3, 1, 2], uv: [40, 8], rotation: [0, 45, 22.5] },
          {
            origin: [0, 10, 0],
            size: [1, 2, 1],
            uv: [48, 8],
            pivot: [2, 2, 2],
            rotation: [-30, 0, 15]
          },
          { origin: [0, 0, 0], size: [0, 4, 4], uv: [0, 32], inflate: 0.1 }
        ]
      },
      {
        name: 'head',
        parent: 'root',
        pivot: [0, 8, 0],
        rotation: [0, -15, 5],
        render_group_id: 2,
        cubes: [{ origin: [-3, 8, -3], size: [6, 6, 6], uv: [0, 16] }],
        locators: {
          mouth: [0, 10, -3],
          hat: { offset: [0, 14, 0], rotation: [0, 90, 0], ignore_inherited_scale: true }
        }
      },
      {
        name: 'jaw',
        parent: 'head',
        pivot: [0, 9, -3],
        cubes: [{ origin: [-2, 8, -5], size: [4, 1, 2], uv: [24, 16] }]
      }
    ]
  },
  'poly mesh': {
    description: { identifier: 'geometry.poly', texture_width: 16, texture_height: 16 },
    bones: [
      {
        name: 'mesh',
        pivot: [1, 2, 3],
        rotation: [0, 30, 0],
        poly_mesh: {
          normalized_uvs: true,
          positions: [
            [0, 0, 0],
            [4, 0, 0],
            [4, 4, 0],
            [0, 4, 0],
            [2, 6, 2]
          ],
          normals: [
            [0, 0, -1],
            [0, 1, 0]
          ],
          uvs: [
            [0, 0],
            [1, 0],
            [1, 1],
            [0, 1],
            [0.5, 0.5]
          ],
          polys: [
            [
              [0, 0, 0],
              [1, 0, 1],
              [2, 0, 2],
              [3, 0, 3]
            ],
            [
              [3, 1, 3],
              [2, 1, 2],
              [4, 1, 4]
            ],
            [
              [0, 0, 0],
              [9, 0, 0],
              [1, 0, 1]
            ]
          ]
        } as never,
        cubes: [{ origin: [0, 0, 0], size: [1, 1, 1], uv: [0, 0] }]
      }
    ]
  },
  diagnostics: {
    description: { identifier: 'geometry.broken' },
    bones: [
      { name: 'a', parent: 'b', cubes: [{ origin: [0, 0, 0], size: [1, 1, 1], uv: [0, 0] }] },
      { name: 'b', parent: 'a' },
      { name: 'a' },
      { name: 'orphan', parent: 'missing', texture_meshes: [{}] as never },
      {
        name: 'odd',
        cubes: [
          {
            origin: [0, 0, 0],
            size: [1, 1, 1],
            uv: { north: { uv: [0, 0], uv_rotation: 45 }, south: { uv: [0, 0], uv_rotation: -90 } }
          } as never
        ]
      }
    ]
  },
  'legacy bind pose': {
    description: { identifier: 'geometry.legacy', texture_width: 64, texture_height: 32 },
    bones: [
      {
        name: 'body',
        pivot: [0, 19, 2],
        bind_pose_rotation: [90, 0, 0],
        cubes: [{ origin: [-4, 11, -3], size: [8, 16, 6], uv: [28, 8] }]
      } as never
    ]
  },
  'rig 100 cubes': rigFixture(100).geometry,
  'rig 1000 cubes': rigFixture(1000).geometry
}
