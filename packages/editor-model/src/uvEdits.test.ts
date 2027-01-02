import { type FaceName } from './geometrySchema'
import { describe, expect, it } from 'vite-plus/test'
import { createEditableGeometryPreview } from './editableGeometryPreview'
import { layoutUvTemplate, scaleGeometryUvs } from './uvLayout'
import { compileBedrockGeometry } from '@salplabs/model-viewer/core'
import {
  setGeometryField,
  parseGeometryDocument,
  serializeGeometryDocument,
  type EditableBone,
  type EditableCube,
  type GeometryDocument
} from './geometryEditor'
import {
  cubeUvRects,
  fitUv,
  followCubeSize,
  hideUv,
  makeBoxUv,
  makePerFace,
  maximizeUv,
  mirrorUv,
  moveUv,
  pasteUv,
  projectBlockUv,
  resetUv,
  rotateUv,
  setFaceUv,
  setUvMaterial,
  showUv,
  snapUv
} from './uvEdits'

function geometry(cube: Record<string, unknown>, bone: Record<string, unknown> = {}) {
  const document = parseGeometryDocument({
    format_version: '1.12.0',
    'minecraft:geometry': [
      {
        description: { identifier: 'geometry.uv', texture_width: 64, texture_height: 64 },
        bones: [{ name: 'body', ...bone, cubes: [{ origin: [0, 0, 0], ...cube }] }]
      }
    ]
  })!
  const owner = document.geometries[0]!.bones[0]!
  return { document, bone: owner, cube: owner.cubes[0]! }
}

/** What the game draws: the compiled UVs of the geometry as saved. */
const drawn = (document: GeometryDocument) =>
  Array.from(
    compileBedrockGeometry(JSON.parse(serializeGeometryDocument(document))['minecraft:geometry'][0])
      .uvs
  )
const saved = (document: GeometryDocument) =>
  JSON.parse(serializeGeometryDocument(document))['minecraft:geometry'][0].bones[0].cubes[0]

const target = (cube: EditableCube, bone: EditableBone, ...faces: FaceName[]) => ({
  cube,
  bone,
  faces
})

describe('UV edits', () => {
  it.each(['edit', 'scale'])('preserves mixed face maps during a UV %s', operation => {
    const north = { uv: [1, 2, 3], uv_size: [2, 2, 7], material_instance: 'front' }
    const south = { uv: [4, 5], uv_size: [2, 2], material_instance: 'back' }
    const { document, bone, cube } = geometry({ size: [2, 2, 2], uv: { north, south } })
    if (operation === 'scale') scaleGeometryUvs(document.geometries[0]!, [2, 2])
    else setFaceUv({ cube, bone, face: 'south' }, { uv: [8, 10] })
    expect(saved(document).uv).toEqual({
      north,
      south: { ...south, uv: [8, 10], uv_size: operation === 'scale' ? [4, 4] : [2, 2] }
    })
  })

  it.each([
    { uv: [24, 24, 7] },
    { uv: { north: { uv: [1, 2, 3] }, south: { uv: [4, 5] } } },
    { uv: { north: { uv: [1, 2], uv_size: [3, 4, 5] } } }
  ])('declines a layout that cannot carry every painted region: %j', ({ uv }) => {
    const { document } = geometry({ size: [2, 2, 2], uv })
    expect(layoutUvTemplate(document.geometries[0]!)).toBeNull()
    expect(saved(document).uv).toEqual(uv)
  })

  it('edits a material without rewriting unsupported UV coordinates or sizes', () => {
    const north = { uv: [8, 9, 7], uv_size: [5, 6, 7] }
    const { document, bone, cube } = geometry({ size: [2, 2, 2], uv: { north } })
    setUvMaterial(target(cube, bone, 'north'), 'side')
    expect(saved(document).uv.north).toEqual({ ...north, material_instance: 'side' })
  })

  it('uses the renderer fallback on just the invalid axis when moving paint', () => {
    const { cube, bone } = geometry({
      size: [4, 4, 4],
      uv: { north: { uv: [8, 8], uv_size: [2, null, 7] } }
    })
    expect(cubeUvRects(cube, bone).north?.size).toEqual([2, 4])
  })

  it('keeps a null face hidden during a shared move', () => {
    const uv = { north: null, south: { uv: [0, 0] } }
    const { document, cube, bone } = geometry({ size: [4, 4, 4], uv })
    expect.soft(cubeUvRects(cube, bone).north).toBeUndefined()
    moveUv(target(cube, bone, 'north'), [-6, -6])
    expect(saved(document).uv).toEqual(uv)
  })

  it('keeps unsupported rotations and material instances when editing the other field', () => {
    const { document, cube, bone } = geometry({
      size: [4, 4, 4],
      uv: { north: { uv_rotation: '90' }, south: { material_instance: { id: 123 } } }
    })
    setUvMaterial(target(cube, bone, 'north'), 'front')
    rotateUv(target(cube, bone, 'south'), 1)
    expect(saved(document).uv).toMatchObject({
      north: { uv_rotation: '90', material_instance: 'front' },
      south: { material_instance: { id: 123 }, uv_rotation: 90 }
    })
  })

  it('uses the resized face for the fallback axis of a partial UV size', () => {
    const { cube, bone } = geometry({
      size: [4, 4, 4],
      uv: { north: { uv: [8, 8], uv_size: [4, null, 7] } }
    })
    setGeometryField(cube, 'size', [4, 2, 4])
    followCubeSize(cube, [4, 4, 4])
    expect(cubeUvRects(cube, bone).north?.size).toEqual([4, 2])
  })

  it.each([
    { uv: [8, 8, 7] },
    { uv_size: [2, 2, 7] },
    { uv_size: [2, null, 7] },
    { uv_rotation: [90] }
  ])('previews the same texels as the saved face for %j', north => {
    const { document } = geometry({ size: [4, 4, 4], uv: { north } })
    const preview = createEditableGeometryPreview().build(document.geometries[0]!)
    expect(
      Array.from(
        compileBedrockGeometry(preview as Parameters<typeof compileBedrockGeometry>[0]).uvs
      )
    ).toEqual(drawn(document))
  })

  it('keeps the preview warning for an invalid UV rotation', () => {
    const { document } = geometry({ size: [4, 4, 4], uv: { north: { uv_rotation: 'bad' } } })
    const preview = createEditableGeometryPreview().build(document.geometries[0]!)
    const { diagnostics } = compileBedrockGeometry(
      preview as Parameters<typeof compileBedrockGeometry>[0]
    )
    expect(diagnostics).toContainEqual(expect.objectContaining({ code: 'invalid-uv-rotation' }))
    expect(saved(document).uv.north.uv_rotation).toBe('bad')
  })

  it('rotates a face from its rendered quarter turn', () => {
    const { document, cube, bone } = geometry({
      size: [4, 4, 4],
      uv: { north: { uv_rotation: [90] } }
    })
    const before = drawn(document)
    rotateUv(target(cube, bone, 'north'), 1)
    expect(saved(document).uv.north.uv_rotation).toBe(180)
    expect(drawn(document)).not.toEqual(before)
  })

  it.each([
    { uv: [{ toString: 42 }, 7], expected: [0, 7] },
    { uv: ['5', 7], expected: [0, 7] },
    { uv: [5], expected: [5, 0] }
  ])('uses the rendered box UV axes for $uv and retains the source', ({ uv, expected }) => {
    const { document, cube } = geometry({ size: [2, 2, 2], uv })
    const preview = createEditableGeometryPreview().build(document.geometries[0]!)
    expect(
      Array.from(
        compileBedrockGeometry(preview as Parameters<typeof compileBedrockGeometry>[0]).uvs
      )
    ).toEqual(drawn(document))
    expect(cube.uv).toEqual(expected)
    expect(saved(document).uv).toEqual(uv)
  })

  it('clears an unsupported material explicitly', () => {
    const { cube, bone, document } = geometry({
      size: [4, 4, 4],
      uv: { north: { material_instance: { id: 123 } } }
    })
    setUvMaterial(target(cube, bone, 'north'), null)
    expect(saved(document).uv.north.material_instance).toBeUndefined()
  })

  it.each(
    ['paste', 'reset'].flatMap(operation =>
      ['90', 45, [90]].map(rotation => ({ operation, rotation }))
    )
  )('clears an authored rotation on $operation for $rotation', ({ operation, rotation }) => {
    const { cube, bone, document } = geometry({
      size: [4, 4, 4],
      uv: { north: { uv_rotation: rotation } }
    })
    const north = target(cube, bone, 'north')
    if (operation === 'reset') resetUv(north)
    else pasteUv(north, { uv: [0, 0], size: [4, 4], rotation: 0, material: null })
    expect(saved(document).uv.north.uv_rotation).toBeUndefined()
  })

  it('turns a box-UV cube per-face and back without changing a texel', () => {
    const { document, bone, cube } = geometry({ size: [4, 6, 2], uv: [5, 7] }, { mirror: true })
    const before = drawn(document)
    makePerFace(cube, bone)
    expect(Object.keys(saved(document).uv)).toHaveLength(6)
    expect(drawn(document)).toEqual(before)
    expect(makeBoxUv(cube, bone)).toEqual({ exact: true })
    expect(saved(document).uv).toEqual([5, 7])
    expect(saved(document).mirror).toBeUndefined()
    expect(drawn(document)).toEqual(before)
  })

  it('starts a box unwrap at the top-left texel when faces are not one', () => {
    const { document, bone, cube } = geometry({
      size: [2, 2, 2],
      uv: { north: { uv: [9, 3], uv_size: [2, 2] }, up: { uv: [4, 8], uv_size: [2, 2] } }
    })
    expect(makeBoxUv(cube, bone)).toEqual({ exact: false })
    // Up is drawn from its far corner, so its texels start at [4, 8].
    expect(saved(document).uv).toEqual([4, 3])
  })

  it('moves a box-UV unwrap whole and per-face faces on their own', () => {
    const box = geometry({ size: [4, 6, 2], uv: [5, 7] })
    moveUv(target(box.cube, box.bone, 'north'), [2, -1])
    expect(saved(box.document).uv).toEqual([7, 6])

    const faces = geometry({
      size: [4, 6, 2],
      uv: { north: { uv: [1, 1] }, south: { uv: [9, 9] } }
    })
    moveUv(target(faces.cube, faces.bone, 'north'), [0.5, 2])
    expect(saved(faces.document).uv.north.uv).toEqual([1.5, 3])
    expect(saved(faces.document).uv.south.uv).toEqual([9, 9])
  })

  it('edits one face of a box-UV cube by turning it per-face', () => {
    const { document, bone, cube } = geometry({ size: [4, 6, 2], uv: [0, 0] })
    setFaceUv({ cube, bone, face: 'north' }, { size: [-4, 6] })
    const uv = saved(document).uv
    expect(uv.north).toEqual({ uv: [2, 2], uv_size: [-4, 6] })
    expect(Object.keys(uv)).toHaveLength(6)
  })

  it('fits, maximizes, mirrors, resets and snaps faces', () => {
    const { document, bone, cube } = geometry({
      size: [4, 6, 2],
      uv: { north: { uv: [1.4, 2.6], uv_size: [-1, 1] } }
    })
    const north = target(cube, bone, 'north')
    fitUv(north)
    expect(saved(document).uv.north.uv_size).toEqual([-4, 6])
    mirrorUv(north, 0)
    expect(saved(document).uv.north).toEqual({ uv: [-2.6, 2.6], uv_size: [4, 6] })
    snapUv(north)
    expect(saved(document).uv.north.uv).toEqual([-3, 3])
    setFaceUv({ cube, bone, face: 'north' }, { size: [-0.25, 6] })
    snapUv(north)
    expect(saved(document).uv.north.uv_size).toEqual([-1, 6])
    maximizeUv(north, [64, 32])
    expect(saved(document).uv.north).toEqual({ uv: [0, 0], uv_size: [64, 32] })
    resetUv(north)
    expect(saved(document).uv.north).toEqual({ uv: [0, 0], uv_size: [4, 6] })
  })

  it('turns faces in quarter turns and raises the format that reads them', () => {
    const { document, bone, cube } = geometry({ size: [4, 6, 2], uv: { up: { uv: [0, 0] } } })
    rotateUv(target(cube, bone, 'up'), -1, document)
    expect(saved(document).uv.up.uv_rotation).toBe(270)
    expect(document.formatVersion).toBe('1.21.0')
    rotateUv(target(cube, bone, 'up'), 1, document)
    expect(saved(document).uv.up.uv_rotation).toBeUndefined()
  })

  it('hides the last face without turning the cube into box UV', () => {
    const { document, bone, cube } = geometry({ size: [1, 1, 1], uv: { north: { uv: [0, 0] } } })
    hideUv(target(cube, bone, 'north'))
    expect(saved(document).uv).toEqual({})
    expect(drawn(document)).toEqual([])
    showUv(target(cube, bone, 'east'))
    expect(saved(document).uv).toEqual({ east: { uv: [0, 0], uv_size: [1, 1] } })
  })

  it('names material instances and pastes a copied face, turn and all', () => {
    const { document, bone, cube } = geometry({
      size: [4, 6, 2],
      uv: { north: { uv: [3, 3], uv_rotation: 90, material_instance: 'glow' }, south: {} }
    })
    setUvMaterial(target(cube, bone, 'south'), ' side ')
    expect(saved(document).uv.south.material_instance).toBe('side')
    pasteUv(target(cube, bone, 'south'), cubeUvRects(cube, bone).north!, document)
    expect(saved(document).uv.south).toEqual({ ...saved(document).uv.north, uv_size: [4, 6] })
    expect(document.formatVersion).toBe('1.21.0')
  })

  it('keeps unknown keys of a face it edits', () => {
    const { document, bone, cube } = geometry({
      size: [1, 1, 1],
      uv: { north: { uv: [0, 0], note: 'keep' } }
    })
    moveUv(target(cube, bone, 'north'), [1, 0])
    expect(saved(document).uv.north).toEqual({ note: 'keep', uv: [1, 0], uv_size: [1, 1] })
  })
})

describe('following a cube resize', () => {
  it('resizes the faces that fitted the cube and leaves the rest', () => {
    const { document, cube } = geometry({
      size: [4, 6, 2],
      uv: {
        north: { uv: [0, 0], uv_size: [-4, 6] },
        east: { uv: [0, 0], uv_size: [3, 3] },
        up: { uv: [0, 0] }
      }
    })
    const before = [...cube.size]
    setGeometryField(cube, 'size', [8, 6, 2])
    followCubeSize(cube, before)
    const uv = saved(document).uv
    expect(uv.north.uv_size).toEqual([-8, 6])
    expect(uv.east.uv_size).toEqual([3, 3])
    expect(uv.up).toEqual({ uv: [0, 0] })
  })
})

describe('block UVs', () => {
  it("maps a cube's faces as a block does, keeping material instances and hidden faces", () => {
    const { document, bone, cube } = geometry({
      origin: [-8, 0, -8],
      size: [16, 8, 16],
      uv: { north: { uv: [3, 3], material_instance: 'side' } }
    })
    projectBlockUv({ cube, bone, faces: ['north', 'up'] })
    const uv = saved(document).uv
    expect(uv.north).toEqual({ uv: [0, 8], uv_size: [16, 8], material_instance: 'side' })
    expect(uv.up).toBeUndefined()
    projectBlockUv({ cube, bone, faces: ['up'] })
    expect(saved(document).uv.up).toBeUndefined()

    const box = geometry({ origin: [-8, 0, -8], size: [16, 8, 16], uv: [0, 0] })
    projectBlockUv({ cube: box.cube, bone: box.bone, faces: ['up'] })
    expect(saved(box.document).uv.up).toEqual({ uv: [0, 0], uv_size: [16, 16] })
  })
})
