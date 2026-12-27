import {
  cubeUvRects,
  FACE_NAMES,
  type EditableGeometry,
  type FaceName
} from '@salpland/editor-model'
import { faceUvRegion, type FaceUvRegion } from '@salpland/model-viewer/core'

/** One textured face, in the texels its geometry's UVs measure. */
export type GeometryFace = FaceUvRegion & {
  bone: string
  cube: number
  face: FaceName
  materialInstance: string | null
}

/**
 * Every textured face of a geometry, on the box-UV and per-face mapping the
 * model draws with. Zero-area faces are omitted.
 */
export function geometryFaceTexels(geometry: EditableGeometry): GeometryFace[] {
  const faces: GeometryFace[] = []
  for (const bone of geometry.bones) {
    bone.cubes.forEach((cube, index) => {
      const rects = cubeUvRects(cube, bone)
      for (const face of FACE_NAMES) {
        const rect = rects[face]
        if (!rect) continue
        const region = faceUvRegion(rect, face)
        if (region.width === 0 || region.height === 0) continue
        const mapped = Array.isArray(cube.uv) ? undefined : cube.uv[face]
        faces.push({
          ...region,
          bone: bone.name,
          cube: index,
          face,
          materialInstance: mapped?.material_instance ?? null
        })
      }
    })
  }
  return faces
}
