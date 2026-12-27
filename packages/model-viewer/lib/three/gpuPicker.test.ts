import { describe, expect, it } from 'vite-plus/test'
import { MeshBasicMaterial, Ray, Vector3 } from 'three'
import { BedrockModelInstance } from './BedrockModelInstance'
import { decodePickPixel } from './gpuPicker'

describe('decodePickPixel', () => {
  it('reads face indices offset by one, and nothing where alpha is cleared', () => {
    expect(decodePickPixel([1, 0, 0, 255])).toBe(0)
    expect(decodePickPixel([0x34, 0x12, 0x01, 255])).toBe(0x011234 - 1)
    expect(decodePickPixel([0, 0, 0, 255])).toBeNull()
    expect(decodePickPixel([5, 0, 0, 0])).toBeNull()
  })
})

describe('faceRayDistance', () => {
  it('places a picked face along the ray in the current pose', () => {
    const material = new MeshBasicMaterial()
    const instance = new BedrockModelInstance(
      {
        description: { identifier: 'geometry.pick', texture_width: 16, texture_height: 16 },
        bones: [
          {
            name: 'body',
            pivot: [0, 0, 0],
            cubes: [{ origin: [0, 0, 0], size: [2, 2, 2], uv: { north: { uv: [0, 0] } } }]
          }
        ]
      },
      () => ({ material })
    )
    instance.root.updateMatrixWorld(true)
    // The north face sits at z = 0, facing -Z; a ray from z = -10 meets it at 10.
    const ray = new Ray(new Vector3(-1, 1, -10), new Vector3(0, 0, 1))
    expect(instance.faceRayDistance(0, ray)).toBeCloseTo(10)
    instance.root.position.z = 3
    instance.root.updateMatrixWorld(true)
    expect(instance.faceRayDistance(0, ray)).toBeCloseTo(13)
    expect(
      instance.faceRayDistance(0, new Ray(new Vector3(9, 9, -10), new Vector3(0, 0, 1)))
    ).toBeNull()
    instance.dispose()
    material.dispose()
  })
})
