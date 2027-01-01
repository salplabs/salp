import type { GeometryEntry } from './parseGeometry'
import { describe, expect, it } from 'vite-plus/test'
import {
  hasPreviewableGeometry,
  hasRenderableGeometry,
  locatorOnlyWarning
} from './modelPreviewGeometry'

describe('model preview geometry validation', () => {
  it('accepts locator-only Bedrock geometry as a valid preview target', () => {
    const geometry: GeometryEntry = {
      description: { identifier: 'geometry.cast_portal' },
      bones: [
        {
          name: 'bone',
          pivot: [0, 0, 0],
          locators: { effect_locator: { offset: [0, 18, 0], rotation: [0, 0, -180] } }
        }
      ]
    }

    expect(hasRenderableGeometry(geometry)).toBe(false)
    expect(hasPreviewableGeometry(geometry)).toBe(true)
    expect(locatorOnlyWarning(geometry)).toBe(
      'No renderable cubes or meshes; showing locator-only geometry.'
    )
  })

  it('still rejects an empty geometry with no drawable content or locators', () => {
    const geometry: GeometryEntry = {
      description: { identifier: 'geometry.empty' },
      bones: [{ name: 'bone' }]
    }

    expect(hasRenderableGeometry(geometry)).toBe(false)
    expect(hasPreviewableGeometry(geometry)).toBe(false)
  })

  it('does not warn for renderable cubes', () => {
    const geometry: GeometryEntry = {
      bones: [{ name: 'body', cubes: [{ origin: [0, 0, 0], size: [1, 2, 1] }] }]
    }

    expect(hasRenderableGeometry(geometry)).toBe(true)
    expect(hasPreviewableGeometry(geometry)).toBe(true)
    expect(locatorOnlyWarning(geometry)).toBeNull()
  })

  it('treats zero-thickness cross planes as renderable', () => {
    const geometry: GeometryEntry = {
      bones: [
        {
          name: 'root',
          cubes: [
            { origin: [-8, 0, 0], size: [16, 16, 0], rotation: [0, 45, 0] },
            { origin: [-8, 0, 0], size: [16, 16, 0], rotation: [0, -45, 0] }
          ]
        }
      ]
    }

    expect(hasRenderableGeometry(geometry)).toBe(true)
    expect(hasPreviewableGeometry(geometry)).toBe(true)
    expect(locatorOnlyWarning(geometry)).toBeNull()
  })
})
