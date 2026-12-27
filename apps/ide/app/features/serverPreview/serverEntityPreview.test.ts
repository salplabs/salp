import { describe, expect, it } from 'vitest'
import { extractServerEntityOverlays } from './serverEntityPreview'

function positionOf(
  overlays: ReturnType<typeof extractServerEntityOverlays>['overlays'],
  category: string
) {
  const overlay = overlays.find(entry => entry.category === category)
  return overlay && 'position' in overlay ? overlay.position : null
}

describe('server entity preview overlays', () => {
  it('extracts root, component-group, and direct permutation declarations with pointers', () => {
    const result = extractServerEntityOverlays({
      'minecraft:entity': {
        components: {
          'minecraft:collision_box': { width: 2, height: 3 },
          'minecraft:rideable': { seats: [{ position: [1, 2, 3] }, { position: [-1, 1, 0] }] },
          'minecraft:projectile': { anchor: 2, offset: [0.1, 0.2, 0.3] },
          'minecraft:trail': { spawn_offset: [0, -1, 0] },
          'minecraft:custom_hit_test': { hitboxes: [{ width: 4, height: 2, pivot: [0, 1, 0] }] }
        },
        component_groups: {
          'demo/group': {
            'minecraft:collision_box': { width: 4, height: 5 },
            'minecraft:projectile': { anchor: 2, offset: [0, 0, 0] }
          }
        },
        permutations: [
          {
            components: {
              'minecraft:rideable': { seats: { position: [0, 5, 0] } }
            }
          }
        ]
      }
    })

    expect(result.overlays.filter(overlay => overlay.category === 'collision')).toHaveLength(2)
    expect(
      result.overlays.find(
        overlay =>
          overlay.sourcePointer === '/minecraft:entity/components/minecraft:rideable/seats/0'
      )?.kind
    ).toBe('point')
    expect(
      result.overlays.find(
        overlay =>
          overlay.sourcePointer === '/minecraft:entity/components/minecraft:rideable/seats/position'
      )?.kind
    ).toBeUndefined()
    expect(
      result.overlays.find(
        overlay =>
          overlay.sourcePointer ===
          '/minecraft:entity/permutations/0/components/minecraft:rideable/seats/position'
      )?.kind
    ).toBe('point')
    expect(positionOf(result.overlays, 'projectile')).toEqual([0.1, 1.7, 0.3])
    expect(positionOf(result.overlays, 'trail')).toEqual([0, -1, 0])
    expect(positionOf(result.overlays, 'hit-test')).toEqual([0, 1, 0])
    expect(
      result.overlays.find(
        overlay =>
          overlay.label.includes('Component group demo/group') && overlay.category === 'projectile'
      )
    ).toMatchObject({
      position: [0, 2.5, 0]
    })
    expect(
      result.overlays.find(overlay =>
        overlay.sourcePointer.includes('component_groups/demo~1group')
      )
    ).toBeTruthy()
  })

  it('adds the default collision box when no declaration exists', () => {
    const result = extractServerEntityOverlays({ 'minecraft:entity': { components: {} } })
    expect(result.overlays).toHaveLength(1)
    expect(result.overlays[0]).toMatchObject({
      category: 'collision',
      sourcePointer: '/minecraft:entity/components/minecraft:collision_box',
      position: [0, 0.5, 0],
      size: [1, 1, 1]
    })

    const directRoot = extractServerEntityOverlays({ components: {} })
    expect(directRoot.overlays[0]?.sourcePointer).toBe('/components/minecraft:collision_box')
  })

  it('honors boolean collision declarations and static entity-relative offsets', () => {
    const disabled = extractServerEntityOverlays({
      'minecraft:entity': {
        components: { 'minecraft:collision_box': false }
      }
    })
    expect(disabled.overlays).toHaveLength(0)

    const declared = extractServerEntityOverlays({
      'minecraft:entity': {
        components: {
          'minecraft:collision_box': true,
          'minecraft:ground_offset': { value: 0.25 },
          'minecraft:interact': {
            interactions: [
              { drop_item_slot: 'slot.weapon.mainhand', drop_item_y_offset: 0.5 },
              { drop_item_slot: 'slot.weapon.offhand', drop_item_y_offset: -0.25 }
            ]
          }
        }
      }
    })
    expect(
      declared.overlays.find(overlay => overlay.sourcePointer.endsWith('/minecraft:collision_box'))
    ).toMatchObject({
      size: [1, 1, 1]
    })
    expect(positionOf(declared.overlays, 'anchor')).toEqual([0, 0.25, 0])
    expect(positionOf(declared.overlays, 'interaction')).toEqual([0, 0.5, 0])
    expect(declared.overlays.filter(overlay => overlay.category === 'interaction')).toHaveLength(2)
    expect(
      declared.overlays.some(overlay =>
        overlay.sourcePointer.endsWith('/interactions/1/drop_item_y_offset')
      )
    ).toBe(true)
  })

  it('converts projectile and owner anchors while excluding dynamic/UI-only vectors', () => {
    const result = extractServerEntityOverlays({
      'minecraft:entity': {
        components: {
          'minecraft:collision_box': { width: 1, height: 4 },
          'minecraft:projectile': { anchor: 0, offset: [0, 1, 0] }
        },
        component_groups: {
          shooter: {
            'minecraft:behavior.fire_at_target': {
              owner_anchor: 2,
              owner_offset: [1, 2, 3],
              target_anchor: 1,
              target_offset: [8, 9, 10]
            },
            'minecraft:leashable': { soft_distance: 4 }
          }
        }
      }
    })

    expect(positionOf(result.overlays, 'projectile')).toEqual([0, 1, 0])
    expect(positionOf(result.overlays, 'anchor')).toEqual([1, 4, 3])
    expect(result.overlays.some(overlay => overlay.label.includes('target'))).toBe(false)
    expect(result.overlays.some(overlay => overlay.sourcePointer.includes('leashable'))).toBe(false)
  })

  it('ignores malformed coordinate values without throwing', () => {
    const result = extractServerEntityOverlays({
      'minecraft:entity': {
        components: {
          'minecraft:collision_box': { width: 'wide', height: null },
          'minecraft:custom_hit_test': { hitboxes: [{ width: 'bad', height: 2 }, null] },
          'minecraft:rideable': { seats: [{ position: [0, 'bad', 0] }] },
          'minecraft:projectile': { offset: ['bad', 1, 0] },
          'minecraft:trail': { spawn_offset: ['bad', 0, 0] }
        }
      }
    })

    expect(result.overlays.filter(overlay => overlay.category === 'collision')).toHaveLength(1)
    expect(result.overlays.some(overlay => overlay.category === 'hit-test')).toBe(false)
    expect(result.overlays.some(overlay => overlay.category === 'seat')).toBe(false)
    expect(result.overlays.some(overlay => overlay.category === 'projectile')).toBe(true)
    expect(positionOf(result.overlays, 'projectile')).toEqual([0, 0, 0])
    expect(positionOf(result.overlays, 'trail')).toEqual([0, 0, 0])
  })
})
