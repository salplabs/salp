import { describe, expect, it } from 'vite-plus/test'
import { panFlowViewport, visibleFlowPosition, zoomFlowViewport } from './flowViewport'

describe('flow viewport interactions', () => {
  it('pans in both axes with regular scroll', () => {
    expect(panFlowViewport({ x: 100, y: 50, scale: 1 }, 12, -20)).toEqual({
      x: 88,
      y: 70,
      scale: 1
    })
  })

  it('zooms around the wheel pointer', () => {
    expect(zoomFlowViewport({ x: 0, y: 0, scale: 1 }, -100, { x: 100, y: 50 }, 0.01)).toEqual({
      x: -100,
      y: -50,
      scale: 2
    })
  })

  it('places newly-created nodes inside the visible area after pan and zoom', () => {
    const position = visibleFlowPosition(
      { x: -320, y: -160, scale: 2 },
      { width: 500, height: 300 },
      { width: 150, height: 58 }
    )
    expect(position).toEqual({ x: 210, y: 126 })
  })
})
