import { describe, expect, it } from 'vite-plus/test'
import { modelPreviewOverlayBounds, type ModelPreviewOverlay } from './main'

describe('model preview overlays', () => {
  it('frames points, boxes, and lines with deterministic overlay bounds', () => {
    const overlays: ModelPreviewOverlay[] = [
      { id: 'box', kind: 'box', position: [0, 2, 0], size: [2, 4, 2], color: 0xff0000 },
      { id: 'point', kind: 'point', position: [4, 5, -2], radius: 0.5, color: 0x00ff00 },
      { id: 'line', kind: 'line', start: [-3, 0, 0], end: [-1, 1, 2], color: 0x0000ff }
    ]
    expect(modelPreviewOverlayBounds(overlays)).toEqual({
      min: [-48, 0, -40],
      max: [72, 88, 32]
    })
  })

  it('supports replacing an empty overlay set without changing the source model contract', () => {
    expect(modelPreviewOverlayBounds([])).toBeNull()
  })
})
