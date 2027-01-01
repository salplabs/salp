import { tryGpu } from './fallback'
import type { BillboardSurface } from './billboards'
export type EntityImage =
  | HTMLImageElement
  | {
      width: number
      height: number
      data: Uint8Array
    }
interface EditStream {
  readonly version: number
  readonly rangeBase?: number
  readonly updateRanges: readonly { start: number; count: number }[]
}
export interface EntityMesh {
  /** Single draw of axis-aligned compiler boxes. Each UV revision also
   * covers every position edit. Use a new mesh when this proof expires. */
  boxes?: Float32Array<ArrayBuffer>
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
  readonly webgpu?: true
  /** Discard frame attachments and report the retained uniform storage. */
  rest(): number
  /** Keep live storage across ordering, visibility and texture changes. */
  releaseModels(meshes?: readonly EntityMesh[], images?: readonly EntityImage[]): void
  repaint?(image: EntityImage, rect?: PixelRect): void
  /** `sprites` is how many `after` draws. */
  draw(
    list: readonly EntityDraw[],
    ground?: Float32Array,
    matrix?: Float32Array,
    after?: (surface: BillboardSurface) => void,
    sprites?: number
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
  const pass = await tryGpu(async () =>
    (await import('./entityGpu')).gpuEntity(canvas, transparent, lost, antialias, withSprites)
  )
  if (pass) return pass
  const { glEntity } = await import('./entityGl')
  return glEntity(fallback?.() ?? canvas, transparent, lost, antialias, withSprites, !!fallback)
}
