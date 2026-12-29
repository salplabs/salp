import { describe, expect, it } from 'vitest'
import fixture from '../../../../../crates/bedrock_formats/tests/fixtures/project_uv.json'
import {
  UV_AXES,
  UV_FACES,
  boxFaceUv,
  glslFaceUv,
  projectUv,
  textureFrame
} from '@salpland/pyrosome/blockUv'

describe('block UV projection', () => {
  it('matches the native mesher’s project_uv fixture', () => {
    expect(UV_AXES).toEqual(fixture)
    expect(Object.keys(fixture)).toEqual(UV_FACES)
    expect(projectUv('north', [3, 5, 7])).toEqual([-3, 5])
    expect(Object.is(projectUv('north', [0, 0, 0])[0], 0)).toBe(true)
  })

  it('generates the terrain shader from the same table', () => {
    expect(glslFaceUv()).toContain('if (face == 1) return vec2(-p.z, p.y);')
    expect(glslFaceUv()).toContain('if (face == 3) return vec2(p.x, -p.z);')
  })

  it('derives texture frames and box rectangles from it', () => {
    expect(textureFrame('up')).toEqual({ up: 'north', right: 'east' })
    expect(textureFrame('east')).toEqual({ up: 'up', right: 'north' })
    const slab = [0, 0, 0, 16, 8, 16] as const
    expect(boxFaceUv('north', slab)).toEqual({ uv: [0, 8], uv_size: [16, 8] })
    const post = [6, 0, 4, 10, 16, 12] as const
    expect(boxFaceUv('up', post)).toEqual({ uv: [10, 12], uv_size: [-4, -8] })
    expect(boxFaceUv('down', post)).toEqual({ uv: [10, 12], uv_size: [-4, -8] })
    expect(boxFaceUv('north', post)).toEqual({ uv: [6, 0], uv_size: [4, 16] })
    expect(boxFaceUv('east', post)).toEqual({ uv: [4, 0], uv_size: [8, 16] })
    expect(boxFaceUv('west', post)).toEqual({ uv: [4, 0], uv_size: [8, 16] })
  })
})
