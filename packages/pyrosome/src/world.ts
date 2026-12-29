import { reportFallback } from './fallback'
import { glslFaceUv } from './blockUv'
import type { Primitive, PrimitiveDraw } from './primitive'
export const PAGE_WIDTH = 2048
export const FADE_MS = 320
export const CLOCK_MASK = 0x1fffffff
export interface WorldAtlas {
  pixels: Uint8Array<ArrayBuffer>
  layers: number
  size: number
  uploaded: number
  table: Uint8Array<ArrayBuffer>
  colors: Uint8Array<ArrayBuffer>
  version: number
}
export interface DrawBucket {
  firsts: Int32Array
  counts: Int32Array
  length: number
}
export interface BlockShape {
  update(vertices: Float32Array<ArrayBuffer>, indices: Uint32Array<ArrayBuffer>): void
  instances(x: number, y: number, z: number, capacity: number): BlockBatch
  dispose(): void
}
export interface BlockBatch {
  update(cells: Int16Array<ArrayBuffer>, start: number, end: number): void
  draw(first: number, count: number, instances: number, blend: boolean): void
  dispose(): void
}
export interface WorldPass {
  maxLayers: number
  primitive(input: Primitive): PrimitiveDraw
  page(id: number, rows: number): void
  upload(page: number, start: number, data: Uint32Array): void
  origins(data: Int32Array<ArrayBuffer>, slot: number): void
  shape(): BlockShape
  begin(frame: WorldFrame, atlas: WorldAtlas): void
  draw(page: number, bucket: DrawBucket, mode: number): number
  end(): void
  dispose(): void
}
/** Rotation-only view, projection, integer camera + clock, fractional camera
 * + fog start, fog RGB + end and the six biome colors as padded vec4s. */
export class WorldFrame {
  readonly data = new Float32Array(68)
  readonly words = new Int32Array(this.data.buffer)
}
export async function openWorld(
  canvas: HTMLCanvasElement,
  lost?: (event?: Event) => void
): Promise<WorldPass> {
  if (navigator.gpu) {
    try {
      const { gpuWorld } = await import('./worldGpu')
      const pass = await gpuWorld(canvas, glslFaceUv(true), lost)
      if (pass) return pass
    } catch (error) {
      reportFallback(error)
    }
  }
  const { glWorld } = await import('./worldGl')
  return glWorld(canvas, glslFaceUv(false), lost)
}
