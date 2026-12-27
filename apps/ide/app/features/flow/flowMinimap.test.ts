import { describe, expect, it } from 'vitest'
import {
  flowMinimapGeometry,
  flowMinimapPoint,
  flowViewportWorldRect,
  flowWorldPoint
} from './flowMinimap'

describe('Flow minimap geometry', () => {
  it('converts the screen viewport into world coordinates', () => {
    expect(
      flowViewportWorldRect({ x: -100, y: 40, scale: 2 }, { width: 800, height: 600 })
    ).toEqual({
      left: 50,
      top: -20,
      right: 450,
      bottom: 280
    })
  })

  it('round-trips overview pointer coordinates', () => {
    const geometry = flowMinimapGeometry(
      [{ id: 'a', x: -50, y: 20, width: 150, height: 74, color: '#fff', kind: 'node' }],
      { x: 0, y: 0, scale: 1 },
      { width: 800, height: 600 },
      { width: 208, height: 132 }
    )
    const world = { x: 75, y: 42 }
    const overview = flowMinimapPoint(world, geometry)

    expect(flowWorldPoint(overview, geometry)).toEqual(world)
    expect(geometry.scale).toBeGreaterThan(0)
  })

  it('keeps both distant graph content and the current viewport in bounds', () => {
    const geometry = flowMinimapGeometry(
      [{ id: 'far', x: 2000, y: 1500, width: 150, height: 74, color: '#fff', kind: 'node' }],
      { x: 0, y: 0, scale: 1 },
      { width: 800, height: 600 },
      { width: 208, height: 132 }
    )

    expect(geometry.bounds).toMatchObject({ left: 0, top: 0, right: 2150, bottom: 1574 })
  })
})
