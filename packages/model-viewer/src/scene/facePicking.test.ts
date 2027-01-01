import { describe, expect, it } from 'vite-plus/test'
import { MeshBasicMaterial, Ray, Vector2, Vector3 } from '@salplabs/scene'
import { BedrockModelInstance } from './bedrockModelInstance'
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
    const result = { distance: Infinity, texel: new Vector2() }
    expect(instance.nearestFace(ray, 0, Infinity, result)).toBe(0)
    expect(result.distance).toBeCloseTo(10)
    expect(result.texel.toArray()).toEqual(instance.faceTexel(0, ray))
    expect(instance.nearestFace(ray, 0, 9)).toBeNull()
    expect(instance.nearestFace(ray, 11)).toBeNull()
    expect(instance.nearestFace(new Ray(new Vector3(-1, 1, 1), new Vector3(0, 0, -1)))).toBe(0)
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
