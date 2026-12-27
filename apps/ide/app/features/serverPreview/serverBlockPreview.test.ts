import { describe, expect, it } from 'vitest'
import { extractServerBlockOverlays } from './serverBlockPreview'

describe('extractServerBlockOverlays', () => {
  it('renders default collision and selection boxes in shared block coordinates', () => {
    const data = extractServerBlockOverlays({
      'minecraft:block': {
        description: { identifier: 'demo:block' },
        components: {}
      }
    })
    expect(
      data.overlays
        .filter(overlay => overlay.kind === 'box')
        .map(overlay => [overlay.category, overlay.position, overlay.size])
    ).toEqual([
      ['selection', [0, 0.5, 0], [1, 1, 1]],
      ['collision', [0, 0.5, 0], [1, 1, 1]]
    ])
    expect(data.overlays.map(overlay => overlay.sourcePointer)).toEqual([
      '/minecraft:block/components/minecraft:selection_box',
      '/minecraft:block/components/minecraft:collision_box'
    ])
  })

  it('converts custom origin and size from block pixels', () => {
    const data = extractServerBlockOverlays({
      'minecraft:block': {
        components: {
          'minecraft:collision_box': {
            origin: [-4, 2, -8],
            size: [8, 4, 12]
          },
          'minecraft:selection_box': {
            origin: [-8, 0, -4],
            size: [16, 8, 8]
          }
        }
      }
    })
    expect(data.overlays.find(overlay => overlay.category === 'collision')).toMatchObject({
      position: [0, 0.25, -0.125],
      size: [0.5, 0.25, 0.75]
    })
    expect(data.overlays.find(overlay => overlay.category === 'selection')).toMatchObject({
      position: [0, 0.25, 0],
      size: [1, 0.5, 0.5]
    })
  })

  it('supports booleans, arrays, permutations, and escaped pointers', () => {
    const data = extractServerBlockOverlays({
      'minecraft:block': {
        components: {
          'minecraft:collision_box': false,
          'minecraft:selection_box': true
        },
        permutations: [
          {
            components: {
              'minecraft:collision_box': [
                { origin: [0, 0, 0], size: [4, 4, 4] },
                { origin: [4, 0, 4], size: [4, 4, 4] }
              ],
              'minecraft:selection_box': { origin: [0, 0, 0], size: [8, 8, 8] }
            }
          }
        ]
      }
    })
    expect(data.overlays).toHaveLength(4)
    expect(
      data.overlays
        .filter(overlay => overlay.category === 'collision')
        .map(overlay => overlay.sourcePointer)
    ).toEqual([
      '/minecraft:block/permutations/0/components/minecraft:collision_box/0',
      '/minecraft:block/permutations/0/components/minecraft:collision_box/1'
    ])
    expect(
      data.overlays.find(overlay => overlay.sourcePointer.endsWith('selection_box'))?.sourcePointer
    ).toBe('/minecraft:block/components/minecraft:selection_box')
  })

  it('keeps valid array entries and ignores malformed declarations', () => {
    const data = extractServerBlockOverlays({
      'minecraft:block': {
        components: {
          'minecraft:collision_box': [
            { origin: [0, 0, 0], size: [2, 2, 2] },
            { origin: ['bad', 0, 0], size: [2, 2, 2] }
          ],
          'minecraft:selection_box': { origin: [0, 0], size: [16, 16, 16] }
        }
      }
    })
    expect(data.overlays.filter(overlay => overlay.category === 'collision')).toHaveLength(1)
    expect(data.overlays.filter(overlay => overlay.category === 'selection')).toHaveLength(0)
  })

  it('handles direct block roots and explicit false without fabricating boxes', () => {
    const data = extractServerBlockOverlays({
      components: {
        'minecraft:collision_box': false,
        'minecraft:selection_box': false
      }
    })
    expect(data.overlays).toEqual([])
  })
})
