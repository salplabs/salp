import { reportFallback } from './fallback'
import type { BillboardSurface } from './billboards'
export type EntityImage =
  | HTMLImageElement
  | {
      width: number
      height: number
      data: Uint8Array
    }
export interface EditStream {
  readonly version: number
  readonly rangeBase?: number
  readonly updateRanges: readonly { start: number; count: number }[]
}
export interface EntityMesh {
  shared?: boolean
  /** Negative w selects a translated cube pose. Positive w is a one-based joint base with matrix offset in x. */
  instances?: Float32Array
  edits?: readonly EditStream[]

  positions: Float32Array
  normals: Float32Array
  uvs: Float32Array
  bones: Uint16Array
  indices: Uint32Array
  /** Float lanes changed in this revision. Consumers skipping a revision
   * must replace the entire stream. */
  poseStart?: number
  poseEnd?: number
  stateSlot?: number
  poseVersion?: number
  stateVersion?: number
  pose: Float32Array
  visibility: Uint8Array
}
export interface EntityDraw {
  startInstance?: number
  instanceCount?: number
  mesh: EntityMesh
  images: readonly EntityImage[]
  params: Float32Array<ArrayBuffer>
  first: number
  count: number
  blend: boolean
  cull: boolean
  mirrored: boolean
}
/** Top-left origin and exclusive right and bottom edges, in source pixels. */
export type PixelRect = { left: number; top: number; right: number; bottom: number }
export interface EntityPass {
  /** Keep live storage across ordering, visibility and texture changes. */
  releaseModels(meshes?: readonly EntityMesh[], images?: readonly EntityImage[]): void
  repaint?(image: EntityImage, rect?: PixelRect): void
  draw(
    list: readonly EntityDraw[],
    ground?: Float32Array,
    matrix?: Float32Array,
    after?: (surface: BillboardSurface) => void
  ): void
  dispose(): void
}

export async function openEntity(
  canvas: HTMLCanvasElement,
  transparent: boolean,
  lost: () => void,
  antialias = false,
  withSprites = false,
  fallback?: () => HTMLCanvasElement
) {
  if (navigator.gpu) {
    try {
      const { gpuEntity } = await import('./entityGpu')
      const pass = await gpuEntity(canvas, transparent, lost, antialias, withSprites)
      if (pass) return pass
    } catch (error) {
      reportFallback(error)
    }
  }
  const { glEntity } = await import('./entityGl')
  return glEntity(fallback?.() ?? canvas, transparent, lost, antialias, withSprites, !!fallback)
}
