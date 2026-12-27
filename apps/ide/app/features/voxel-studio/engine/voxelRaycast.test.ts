import { describe, expect, it } from 'vitest'
import { rayAxisParameter, rayPlaneCell, raycastVoxels } from './voxelRaycast'

describe('voxel raycast', () => {
  it('hits the first solid cell and reports the entered face', () => {
    const solid = (x: number, y: number, z: number) => x === 3 && y === 0 && z === 0
    const hit = raycastVoxels(
      { origin: { x: 0.5, y: 0.5, z: 0.5 }, direction: { x: 1, y: 0, z: 0 } },
      solid
    )
    expect(hit?.cell).toEqual({ x: 3, y: 0, z: 0 })
    expect(hit?.face).toBe('west')
    expect(hit?.adjacent).toEqual({ x: 2, y: 0, z: 0 })
  })

  it('hits the top face when looking down', () => {
    const solid = (_x: number, y: number) => y < 0
    const hit = raycastVoxels(
      { origin: { x: 4.2, y: 10, z: -3.7 }, direction: { x: 0, y: -1, z: 0 } },
      solid
    )
    expect(hit?.cell).toEqual({ x: 4, y: -1, z: -4 })
    expect(hit?.face).toBe('up')
    expect(hit?.adjacent).toEqual({ x: 4, y: 0, z: -4 })
  })

  it('ignores the cell the ray starts in and stops at the distance limit', () => {
    expect(
      raycastVoxels(
        { origin: { x: 0.5, y: 0.5, z: 0.5 }, direction: { x: 1, y: 0, z: 0 } },
        x => x === 0 || x === 11,
        10
      )
    ).toBeNull()
  })

  it('returns the layer on the camera side of a plane', () => {
    const fromAbove = rayPlaneCell(
      { origin: { x: 2.5, y: 10, z: 2.5 }, direction: { x: 0, y: -1, z: 0 } },
      'y',
      0
    )
    expect(fromAbove?.cell).toEqual({ x: 2, y: 0, z: 2 })
    const fromBelow = rayPlaneCell(
      { origin: { x: 2.5, y: -10, z: 2.5 }, direction: { x: 0, y: 1, z: 0 } },
      'y',
      0
    )
    expect(fromBelow?.cell.y).toBe(-1)
    expect(
      rayPlaneCell({ origin: { x: 0, y: 10, z: 0 }, direction: { x: 0, y: 1, z: 0 } }, 'y', 0)
    ).toBeNull()
  })

  it('projects a ray onto an axis for handle drags', () => {
    const parameter = rayAxisParameter(
      { origin: { x: 10, y: 5, z: 0 }, direction: { x: -1, y: 0, z: 0 } },
      { x: 0, y: 0, z: 0 },
      'y'
    )
    expect(parameter).toBeCloseTo(5)
  })
})
