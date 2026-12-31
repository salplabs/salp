import { describe, expect, it } from 'vitest'
import {
  boxUvSpan,
  layoutUvTemplate,
  parseGeometryDocument,
  serializeGeometryDocument,
  inferredAnimationLength,
  keyframeTimesFromClip,
  parseAnimationDocument,
  serializeAnimationDocument
} from '@salplabs/editor-model'

/** Representative Bedrock-first fixtures. Keep these close to the schema so a
 * parser change cannot silently narrow the editor's supported input matrix. */
const MODERN_GEOMETRY_FIXTURE = {
  format_version: '1.12.0',
  'minecraft:geometry': [
    {
      description: {
        identifier: 'geometry.parity',
        texture_width: 64,
        texture_height: 32,
        visible_bounds_width: 4,
        visible_bounds_height: 5,
        visible_bounds_offset: [0, 1, 0],
        future_description_field: { keep: true }
      },
      bones: [
        {
          name: 'root',
          pivot: [1, 2, 3],
          rotation: [10, -20, 30],
          inflate: 0.25,
          mirror: true,
          binding: 'q.item_slot_to_bone_name(context.item_slot)',
          locators: {
            array_locator: [1, 2, 3],
            object_locator: {
              offset: [-1, 0, 2],
              rotation: [0, 45, 0],
              ignore_inherited_scale: true,
              future_locator_field: 'keep'
            }
          },
          poly_mesh: {
            normalized_uvs: true,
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
            polys: [[0, 1, 2]]
          },
          texture_meshes: { legacy: true },
          cubes: [
            {
              origin: [-2, 0, -1],
              size: [4, 8, 2],
              uv: [8, 4],
              rotation: [0, 25, 0],
              pivot: [0, 4, 0],
              inflate: 0.5,
              mirror: true,
              future_cube_field: ['keep']
            },
            {
              origin: [0, 0, 0],
              size: [2, 2, 2],
              uv: {
                north: { uv: [0, 0], uv_size: [2, 2], uv_rotation: 90, material_instance: 'metal' },
                south: { uv: [2, 0], uv_size: [-2, 2] },
                east: { uv: [4, 0], uv_size: [2, 2] },
                future_face: { keep: true }
              }
            }
          ]
        },
        {
          name: 'child',
          parent: 'root',
          cubes: []
        }
      ]
    }
  ],
  future_root_field: { keep: true }
}

const LEGACY_GEOMETRY_FIXTURE = {
  format_version: '1.8.0',
  'geometry.legacy_parity': {
    texturewidth: 32,
    textureheight: 16,
    visible_bounds_width: 3,
    visible_bounds_height: 4,
    visible_bounds_offset: [0, 0.5, 0],
    bones: [
      {
        name: 'root',
        bind_pose_rotation: [0, 15, 0],
        locators: { hand: [0, 1, 0] },
        cubes: [{ origin: [-1, 0, -1], size: [2, 2, 2], uv: [0, 0] }]
      }
    ]
  },
  unrelated_root_field: 'keep'
}

const ANIMATION_FIXTURE = {
  format_version: '1.8.0',
  animations: {
    'animation.parity.once': {
      loop: false,
      override_previous_animation: false,
      animation_length: 2,
      anim_time_update: 'query.anim_time + query.delta_time',
      blend_weight: 'query.foo',
      bones: {
        root: {
          rotation: {
            '0.0': [0, 0, 0],
            '0.5': 'query.anim_time * 10',
            '1.0': { pre: [0, 0, 0], post: [10, 0, 0], lerp_mode: 'catmullrom' }
          },
          scale: { 1.5: 0.5 },
          relative_to: { rotation: 'entity' }
        }
      },
      sound_effects: { 1.75: { effect: 'step' } },
      particle_effects: { 1.8: { effect: 'smoke', locator: 'hand' } },
      timeline: { 2.25: ['q.foo'] },
      future_clip_field: { keep: true }
    },
    'animation.parity.hold': { loop: 'hold_on_last_frame', bones: {} },
    'animation.parity.loop': { loop: true, bones: {} },
    'animation.parity.event_only': {
      timeline: { 3.5: 'marker' },
      bones: {}
    }
  },
  future_animation_root: true
}

describe('Bedrock parity fixture matrix', () => {
  it('round-trips modern geometry fields, unknown properties, and deprecated meshes', () => {
    const document = parseGeometryDocument(MODERN_GEOMETRY_FIXTURE)
    expect(JSON.parse(serializeGeometryDocument(document!))).toEqual(MODERN_GEOMETRY_FIXTURE)
  })

  it('normalizes legacy geometry without dropping legacy transform and locator fields', () => {
    const document = parseGeometryDocument(LEGACY_GEOMETRY_FIXTURE)
    expect(document?.legacy).toBe(true)
    expect(document?.formatVersion).toBe('1.12.0')
    const output = JSON.parse(serializeGeometryDocument(document!)) as Record<string, unknown>
    expect(output['geometry.legacy_parity']).toBeUndefined()
    expect(output.unrelated_root_field).toBe('keep')
    const geometry = (output['minecraft:geometry'] as Array<Record<string, unknown>>)[0]!
    expect(geometry.description).toMatchObject({
      identifier: 'geometry.legacy_parity',
      texture_width: 32,
      texture_height: 16,
      visible_bounds_offset: [0, 0.5, 0]
    })
    expect((geometry.bones as Array<Record<string, unknown>>)[0]).toMatchObject({
      bind_pose_rotation: [0, 15, 0],
      locators: { hand: [0, 1, 0] }
    })
  })

  it('round-trips scalar, Molang, object, relative-to, loop, hold, once, and event tracks', async () => {
    const document = await parseAnimationDocument(JSON.stringify(ANIMATION_FIXTURE))
    expect(JSON.parse(serializeAnimationDocument(document))).toEqual(ANIMATION_FIXTURE)
    const once = document.animations['animation.parity.once']!
    expect(keyframeTimesFromClip(once)).toEqual([0, 0.5, 1, 1.5, 1.75, 1.8, 2.25])
    expect(inferredAnimationLength(once)).toBe(2.25)
    expect(inferredAnimationLength(document.animations['animation.parity.event_only']!)).toBe(3.5)
  })

  it('matches Bedrock box-UV face layout for signed sizes and template generation', () => {
    expect(boxUvSpan([-4, 8, 2])).toEqual([12, 10])
    const geometry = parseGeometryDocument(MODERN_GEOMETRY_FIXTURE)!.geometries[0]!
    const result = layoutUvTemplate(geometry, { padding: 1, textureWidth: 32 })!
    expect(result.textureWidth).toBe(32)
    expect(result.geometry.description.texture_width).toBe(32)
    expect(result.geometry.bones[0]!.cubes[0]!.uv).toEqual([1, 1])
  })
})
