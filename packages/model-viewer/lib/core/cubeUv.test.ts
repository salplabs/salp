import { describe, expect, it } from 'vite-plus/test'
import type { ICubeSchema, IUVObj } from '../Schema/Model'
import {
  boxUvFaceRects,
  boxUvFromFaces,
  cubeFaceUvRects,
  faceUvRegion,
  getBedrockBoxUvFaceRect,
  uvQuarterTurns,
  type FaceUvRect
} from './cubeUv'
import { compileBedrockGeometry } from './geometryCompiler'
import type { Vec3 } from './types'

const perFace = (faces: Partial<Record<string, FaceUvRect>>): IUVObj =>
  Object.fromEntries(
    Object.entries(faces).map(([face, rect]) => [
      face,
      {
        uv: rect!.uv,
        uv_size: rect!.size,
        ...(rect!.rotation ? { uv_rotation: rect!.rotation * 90 } : {})
      }
    ])
  )

const uvsOf = (cube: ICubeSchema, mirror = false) =>
  Array.from(
    compileBedrockGeometry({
      description: { texture_width: 64, texture_height: 64 },
      bones: [{ name: 'body', mirror, cubes: [cube] }]
    }).uvs
  )

describe('cube UVs', () => {
  it.each([
    [[4, 6, 2], false],
    [[4, 6, 2], true],
    [[3.5, 1, 0.5], false],
    [[0, 4, 4], true]
  ] as [Vec3, boolean][])(
    'draws a %j box-UV cube (mirror %s) the same as its per-face mapping',
    (size, mirror) => {
      const box: ICubeSchema = { origin: [0, 0, 0], size, uv: [5, 7] }
      const faces = boxUvFaceRects([5, 7], size, mirror)
      expect(uvsOf({ ...box, uv: perFace(faces) }, mirror)).toEqual(uvsOf(box, mirror))
    }
  )

  it('finds the box origin and mirror that draw a set of faces', () => {
    const size: Vec3 = [4, 6, 2]
    expect(boxUvFromFaces(boxUvFaceRects([5, 7], size), size)).toEqual({
      uv: [5, 7],
      mirror: false
    })
    // A mirrored unwrap under an unmirrored bone needs the cube's own mirror.
    expect(boxUvFromFaces(boxUvFaceRects([5, 7], size, true), size, false)).toEqual({
      uv: [5, 7],
      mirror: true
    })
    const moved = boxUvFaceRects([5, 7], size)
    moved.up = { ...moved.up, uv: [0, 0] }
    expect(boxUvFromFaces(moved, size)).toBeNull()
    const { down: _, ...missing } = boxUvFaceRects([5, 7], size)
    expect(boxUvFromFaces(missing, size)).toBeNull()
  })

  it('reads per-face cubes, with default sizes, and only the faces they name', () => {
    const faces = cubeFaceUvRects({
      size: [4, 6, 2],
      uv: {
        north: { uv: [1, 2] },
        up: { uv: [0, 0], uv_size: [4, -2], uv_rotation: -90 },
        // A null face is not drawn, as one left out.
        down: null
      } as unknown as IUVObj
    })
    expect(Object.keys(faces)).toEqual(['north', 'up'])
    expect(faces.north).toEqual({ uv: [1, 2], size: [4, 6], rotation: 0, material: null })
    expect(faces.up?.rotation).toBe(3)
  })

  it('names the texels a face covers and how they are flipped', () => {
    const box = boxUvFaceRects([0, 0], [4, 6, 2])
    // The region is the box unwrap's rectangle whatever the face's mapping.
    const raw = getBedrockBoxUvFaceRect([0, 0], [4, 6, 2], 'up')
    expect(faceUvRegion(box.up, 'up')).toEqual({
      x: raw.origin[0] + raw.size[0],
      y: raw.origin[1] + raw.size[1],
      width: 4,
      height: 2,
      flipX: true,
      flipY: true
    })
    expect(
      faceUvRegion({ uv: [8, 0], size: [-4, 4], rotation: 0, material: null }, 'north')
    ).toEqual({ x: 4, y: 0, width: 4, height: 4, flipX: true, flipY: false })
  })

  it('accepts only quarter turns', () => {
    expect([0, 90, 180, 270, 360, -90, 45].map(uvQuarterTurns)).toEqual([0, 1, 2, 3, 0, 3, null])
  })
})
