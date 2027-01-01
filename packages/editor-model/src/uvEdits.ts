import { FACE_NAMES, type FaceName } from './geometrySchema'
import {
  blockFaceUvRects,
  boxUvFaceRects,
  boxUvFromFaces,
  cubeFaceUvRects,
  perFaceUvRect,
  faceUvRegion,
  faceUvSize,
  type FaceUvRect
} from '@salplabs/model-viewer/core'
import { previewFace } from './editableGeometryPreview'
import {
  isFaceUv,
  promoteCubeField,
  promoteFaceField,
  type EditableBone,
  type EditableCube,
  type FaceUv,
  type FaceUvMap,
  type GeometryDocument,
  type Vec2
} from './geometryEditor'

/**
 * UV edits on the studio's editable geometry. Each works on some faces of a
 * cube and reads every face in per-face terms (see `cubeFaceUvRects`), so a
 * box-UV cube turns per-face, drawing the same texels, the moment an edit
 * needs a face of its own. Moving a box-UV cube moves its whole unwrap.
 */
export type UvFaces = { cube: EditableCube; bone: EditableBone; faces: readonly FaceName[] }

/** The geometry format that reads `uv_rotation`. */
const UV_ROTATION_FORMAT = '1.21.0'

/** The mirror a cube's box UV uses: its own, else its bone's. */
export const cubeMirror = (cube: EditableCube, bone: EditableBone) =>
  cube.mirror ?? bone.mirror ?? false

/** Every face a cube draws, in per-face terms. */
export function cubeUvRects(
  cube: EditableCube,
  bone: EditableBone
): Partial<Record<FaceName, FaceUvRect>> {
  const rects = cubeFaceUvRects(cube, bone.mirror ?? false)
  if (isFaceUv(cube.uv)) {
    for (const face of FACE_NAMES) {
      const entry = cube.uv[face]
      if (entry?.rawFields) rects[face] = perFaceUvRect(previewFace(entry), cube.size, face)
    }
  }
  return rects
}

function compareVersions(a: string, b: string) {
  const left = a.split('.').map(Number)
  const right = b.split('.').map(Number)
  for (let index = 0; index < Math.max(left.length, right.length); index++) {
    const difference = (left[index] || 0) - (right[index] || 0)
    if (difference) return Math.sign(difference)
  }
  return 0
}

/** Raise a geometry file's format to `version` when it is older; whether it changed. */
function raiseFormatVersion(document: GeometryDocument, version: string): boolean {
  if (compareVersions(document.formatVersion || '1.12.0', version) >= 0) return false
  document.formatVersion = version
  return true
}

function sameCoordinates(a: Vec2, b: Vec2 | undefined) {
  return b && a[0] === b[0] && a[1] === b[1]
}

/** Write a face mapping into a face, keeping its other keys. */
function writeFace(face: FaceUv, rect: Partial<FaceUvRect>, previous?: FaceUvRect) {
  const { uv = previous?.uv, size = previous?.size } = rect
  // Resize gestures also send copies of coordinates that have not changed.
  if (uv && (face.rawFields?.uv === undefined || !sameCoordinates(uv, previous?.uv))) {
    promoteFaceField(face, 'uv')
    face.uv = [...uv]
  }
  if (size && (face.rawFields?.uv_size === undefined || !sameCoordinates(size, previous?.size))) {
    promoteFaceField(face, 'uv_size')
    face.uv_size = [...size]
  }
  if (rect.rotation !== undefined) {
    promoteFaceField(face, 'uv_rotation')
    if (rect.rotation) face.uv_rotation = rect.rotation * 90
    else delete face.uv_rotation
  }
  if (rect.material !== undefined) {
    promoteFaceField(face, 'material_instance')
    if (rect.material) face.material_instance = rect.material
    else delete face.material_instance
  }
}

/** Turn a box-UV cube per-face, drawing the same texels; its per-face map. */
export function makePerFace(cube: EditableCube, bone: EditableBone): FaceUvMap {
  if (isFaceUv(cube.uv)) return cube.uv
  const rects = boxUvFaceRects(cube.uv, cube.size, cubeMirror(cube, bone))
  promoteCubeField(cube, 'uv')
  promoteCubeField(cube, 'mirror')
  const map: FaceUvMap = {}
  for (const face of FACE_NAMES) writeFace((map[face] = {}), rects[face])
  cube.uv = map
  // Mirror only flips box UVs; per-face mappings carry their own flips.
  delete cube.mirror
  return map
}

/**
 * Turn a per-face cube into box UV. Exact when its faces are a box unwrap
 * (whether it changed what is drawn is returned); otherwise the unwrap starts
 * at the top-left texel its faces used.
 */
export function makeBoxUv(cube: EditableCube, bone: EditableBone): { exact: boolean } {
  if (!isFaceUv(cube.uv)) return { exact: true }
  const rects = cubeUvRects(cube, bone)
  const inherited = bone.mirror ?? false
  const found = boxUvFromFaces(rects, cube.size, inherited)
  const regions = Object.entries(rects).map(([face, rect]) => faceUvRegion(rect!, face as FaceName))
  const start: Vec2 = found
    ? found.uv
    : regions.length
      ? [Math.min(...regions.map(r => r.x)), Math.min(...regions.map(r => r.y))]
      : [0, 0]
  promoteCubeField(cube, 'uv')
  promoteCubeField(cube, 'mirror')
  delete cube.uvExtras
  cube.uv = start
  if (found && found.mirror !== inherited) cube.mirror = found.mirror
  else delete cube.mirror
  return { exact: !!found }
}

/** Change some faces' mappings; a box-UV cube turns per-face first. */
function changeFaces(
  target: UvFaces,
  change: (rect: FaceUvRect, face: FaceName) => Partial<FaceUvRect>
) {
  const before = cubeUvRects(target.cube, target.bone)
  const map = makePerFace(target.cube, target.bone)
  for (const face of target.faces) {
    const rect = before[face]
    if (!rect) continue
    writeFace((map[face] ??= {}), change(rect, face), rect)
  }
}

/** Move faces by whole or part texels. A box-UV cube moves its whole unwrap. */
export function moveUv(target: UvFaces, delta: Vec2) {
  if (!isFaceUv(target.cube.uv)) {
    promoteCubeField(target.cube, 'uv')
    target.cube.uv = [target.cube.uv[0] + delta[0], target.cube.uv[1] + delta[1]]
    return
  }
  changeFaces(target, rect => ({ uv: [rect.uv[0] + delta[0], rect.uv[1] + delta[1]] }))
}

/** Set one face's mapping outright (a drag, a typed value). */
export function setFaceUv(
  target: Omit<UvFaces, 'faces'> & { face: FaceName },
  next: Partial<Pick<FaceUvRect, 'uv' | 'size'>>
) {
  changeFaces({ ...target, faces: [target.face] }, rect => ({
    uv: next.uv ? [...next.uv] : rect.uv,
    size: next.size ? [...next.size] : rect.size
  }))
}

/** Size faces to their cube faces, keeping any flip. */
export function fitUv(target: UvFaces) {
  changeFaces(target, (rect, face) => {
    const size = faceUvSize(target.cube.size, face)
    return {
      size: [Math.sign(rect.size[0] || 1) * size[0], Math.sign(rect.size[1] || 1) * size[1]]
    }
  })
}

/** Stretch faces over the whole texture. */
export function maximizeUv(target: UvFaces, texture: Vec2) {
  changeFaces(target, () => ({ uv: [0, 0], size: [...texture] }))
}

/** Flip faces along U (0) or V (1), over the same texels. */
export function mirrorUv(target: UvFaces, axis: 0 | 1) {
  changeFaces(target, rect => {
    const uv: Vec2 = [...rect.uv]
    const size: Vec2 = [...rect.size]
    uv[axis] += size[axis]
    size[axis] = -size[axis]
    return { uv, size }
  })
}

/**
 * Turn faces by quarter turns (clockwise when positive). Raises the file to
 * the format that reads `uv_rotation` when a face ends up turned.
 */
export function rotateUv(target: UvFaces, turns: number, document?: GeometryDocument) {
  let turned = false
  changeFaces(target, rect => {
    const rotation = (((rect.rotation + turns) % 4) + 4) % 4
    turned ||= rotation !== 0
    return { rotation }
  })
  if (turned && document) raiseFormatVersion(document, UV_ROTATION_FORMAT)
}

/** Start faces over: at the texture's corner, the size of their cube faces, unturned. */
export function resetUv(target: UvFaces) {
  changeFaces(target, (_, face) => ({
    uv: [0, 0],
    size: faceUvSize(target.cube.size, face),
    rotation: 0
  }))
}

/** Round faces to a texel step. A box-UV cube rounds its origin. */
export function snapUv(target: UvFaces, step = 1) {
  const round = (value: number) => Math.round(value / step) * step
  if (!isFaceUv(target.cube.uv)) {
    promoteCubeField(target.cube, 'uv')
    target.cube.uv = [round(target.cube.uv[0]), round(target.cube.uv[1])]
    return
  }
  // A face never snaps to nothing: it keeps at least one step, and its flip.
  const span = (value: number) => round(value) || Math.sign(value || 1) * step
  changeFaces(target, rect => ({
    uv: [round(rect.uv[0]), round(rect.uv[1])],
    size: [span(rect.size[0]), span(rect.size[1])]
  }))
}

/** Name faces' material instance, or clear it with null. */
export function setUvMaterial(target: UvFaces, material: string | null) {
  changeFaces(target, () => ({ material: material?.trim() || null }))
}

/** Stop drawing faces. A cube with no faces left stays per-face and draws nothing. */
export function hideUv(target: UvFaces) {
  const map = makePerFace(target.cube, target.bone)
  for (const face of target.faces) delete map[face]
}

/** Draw faces a per-face cube does not, the size of their cube faces at the texture's corner. */
export function showUv(target: UvFaces) {
  const map = makePerFace(target.cube, target.bone)
  for (const face of target.faces)
    if (!map[face])
      writeFace((map[face] = {}), {
        uv: [0, 0],
        size: faceUvSize(target.cube.size, face),
        rotation: 0,
        material: null
      })
}

/** Paste a copied face mapping onto faces; rotation follows, so a pasted turn raises the format. */
export function pasteUv(target: UvFaces, copied: FaceUvRect, document?: GeometryDocument) {
  changeFaces(target, () => ({ ...copied, uv: [...copied.uv], size: [...copied.size] }))
  if (copied.rotation && document) raiseFormatVersion(document, UV_ROTATION_FORMAT)
}

/**
 * After a cube is resized from `before`, size each per-face mapping that
 * fitted its old face to the new face, keeping its flip. Box UV follows the
 * cube by itself; mappings sized on purpose are left alone.
 */
export function followCubeSize(cube: EditableCube, before: readonly number[]) {
  if (!isFaceUv(cube.uv)) return
  for (const face of FACE_NAMES) {
    const entry = cube.uv[face]
    if (!entry?.uv_size) continue
    const old = faceUvSize(before as [number, number, number], face)
    const next = faceUvSize(cube.size, face)
    const [width, height] = entry.uv_size
    if (Math.abs(width) !== old[0] || Math.abs(height) !== old[1]) continue
    promoteFaceField(entry, 'uv_size')
    entry.uv_size = [Math.sign(width || 1) * next[0], Math.sign(height || 1) * next[1]]
  }
}

/**
 * Cut faces from a 16×16 block texture where they sit in the block, as
 * vanilla blocks map (`relative auto UV`). Turns, material instances and
 * hidden faces stay.
 */
export function projectBlockUv(target: UvFaces) {
  const rects = blockFaceUvRects(target.cube.origin, target.cube.size)
  changeFaces(target, (_, face) => ({ uv: rects[face].uv, size: rects[face].size }))
}
