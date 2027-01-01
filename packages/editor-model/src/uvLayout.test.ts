import { FACE_NAMES } from './geometrySchema'
import { describe, expect, it } from 'vite-plus/test'
import { faceUvRegion } from '@salplabs/model-viewer/core'
import { parseGeometryDocument, type EditableGeometry } from './geometryEditor'
import {
  layoutUvTemplate,
  moveUvPixels,
  paintUvTemplate,
  scaleGeometryUvs,
  shiftUvPixels,
  type UvPixels
} from './uvLayout'
import { cubeUvRects } from './uvEdits'

function geometry(cubes: Record<string, unknown>[], mirror = false): EditableGeometry {
  return parseGeometryDocument({
    format_version: '1.12.0',
    'minecraft:geometry': [
      {
        description: { identifier: 'geometry.layout', texture_width: 64, texture_height: 64 },
        bones: [{ name: 'body', mirror, cubes }]
      }
    ]
  })!.geometries[0]!
}

/** Every drawn face's texel region, keyed by cube and face. */
function regions(geometry: EditableGeometry) {
  const out = new Map<string, ReturnType<typeof faceUvRegion>>()
  for (const bone of geometry.bones)
    bone.cubes.forEach((cube, index) => {
      const rects = cubeUvRects(cube, bone)
      for (const face of FACE_NAMES)
        if (rects[face]) out.set(`${index}/${face}`, faceUvRegion(rects[face]!, face))
    })
  return out
}

const overlaps = (a: { x: number; y: number; width: number; height: number }, b: typeof a) =>
  a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height

/** A texture where every texel has its own colour, so moved texels can be traced. */
function uniqueTexels(width: number, height: number): UvPixels {
  const data = new Uint8ClampedArray(width * height * 4)
  for (let index = 0; index < width * height; index++) {
    data[index * 4] = index % 256
    data[index * 4 + 1] = Math.floor(index / 256)
    data[index * 4 + 2] = 7
    data[index * 4 + 3] = 255
  }
  return { width, height, data }
}
const texel = (image: UvPixels, x: number, y: number) =>
  Array.from(image.data.subarray((y * image.width + x) * 4, (y * image.width + x) * 4 + 4))

describe('UV templates', () => {
  // Two box cubes stacked on the same unwrap, and a per-face cube overlapping them.
  const source = () =>
    geometry([
      { origin: [0, 0, 0], size: [4, 4, 4], uv: [0, 0] },
      { origin: [0, 4, 0], size: [4, 4, 4], uv: [0, 0] },
      {
        origin: [0, 8, 0],
        size: [2, 3, 1],
        uv: { north: { uv: [4, 0], uv_size: [-2, 3] }, up: { uv: [6, 6], uv_size: [2, 1] } }
      }
    ])

  it('lays every piece out without overlaps and sizes the texture to fit', () => {
    const result = layoutUvTemplate(source(), { padding: 1, powerOfTwo: true })!
    const placed = [...regions(result.geometry).entries()]
    // No two faces share a texel, not even the faces of one box unwrap.
    for (const [keyA, a] of placed)
      for (const [keyB, b] of placed)
        if (keyA < keyB) expect(overlaps(a, b), `${keyA} overlaps ${keyB}`).toBe(false)
    for (const [, region] of placed) {
      expect(region.x + region.width).toBeLessThanOrEqual(result.textureWidth)
      expect(region.y + region.height).toBeLessThanOrEqual(result.textureHeight)
    }
    expect(
      [result.textureWidth, result.textureHeight].every(side => Math.log2(side) % 1 === 0)
    ).toBe(true)
    expect(result.geometry.description.texture_width).toBe(result.textureWidth)
  })

  it('carries each face its old texels, flips and all', () => {
    const before = source()
    const result = layoutUvTemplate(before, { padding: 1 })!
    const old = uniqueTexels(64, 64)
    const moved = moveUvPixels(old, result.moves, {
      width: result.textureWidth,
      height: result.textureHeight
    })
    const was = regions(before)
    for (const [key, region] of regions(result.geometry)) {
      const from = was.get(key)!
      expect(region.flipX).toBe(from.flipX)
      expect(texel(moved, region.x, region.y), key).toEqual(texel(old, from.x, from.y))
    }
  })

  it('keeps faces that shared texels sharing them when asked', () => {
    const shared = layoutUvTemplate(source(), { shareIdentical: true })!
    const apart = layoutUvTemplate(source(), {})!
    const firstTwo = (layout: typeof shared) => layout.geometry.bones[0]!.cubes.slice(0, 2)
    expect(firstTwo(shared)[0]!.uv).toEqual(firstTwo(shared)[1]!.uv)
    expect(firstTwo(apart)[0]!.uv).not.toEqual(firstTwo(apart)[1]!.uv)
    expect(shared.moves).toHaveLength(apart.moves.length - 1)
  })

  it('scales UVs with the texture', () => {
    const scaled = source()
    scaleGeometryUvs(scaled, [2, 2])
    expect(scaled.bones[0]!.cubes[0]!.uv).toEqual([0, 0])
    const faces = scaled.bones[0]!.cubes[2]!.uv as Record<
      string,
      { uv: number[]; uv_size: number[] }
    >
    expect(faces.north).toMatchObject({ uv: [8, 0], uv_size: [-4, 6] })

    // A face sized by its cube face scales too.
    const implicit = geometry([{ size: [2, 3, 1], uv: { north: { uv: [1, 1] } } }])
    scaleGeometryUvs(implicit, [2, 2])
    expect(implicit.bones[0]!.cubes[0]!.uv).toMatchObject({
      north: { uv: [2, 2], uv_size: [4, 6] }
    })
  })

  it('moves texels inside a texture, clearing where they were', () => {
    const image = uniqueTexels(8, 8)
    const was = texel(image, 1, 1)
    shiftUvPixels(image, [{ from: { x: 1, y: 1, width: 2, height: 2 }, to: [5, 5] }])
    expect(texel(image, 5, 5)).toEqual(was)
    expect(texel(image, 1, 1)[3]).toBe(0)
  })

  it('paints a template with a colour per side', () => {
    const painted = paintUvTemplate(
      geometry([{ origin: [0, 0, 0], size: [2, 2, 2], uv: [0, 0] }]),
      {
        width: 16,
        height: 16
      }
    )
    // North sits at [2, 2] in a 2×2×2 unwrap; its inside is filled, its edge darker.
    expect(texel(painted, 2, 2)[3]).toBe(255)
    expect(texel(painted, 15, 15)[3]).toBe(0)
  })
})
