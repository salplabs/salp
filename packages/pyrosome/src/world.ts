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

// Both devices decode the same four words, diagonal, winding and AO.
// The GL fragment interpolates light before applying the face multiplier.
export function terrainVertex(gpu: boolean) {
  const code = `
 int kind=int(f&255u);
 uint lights=(f>>8u)&255u;
 vec3 base=vec3(float(low(a)),float(int(a)>>16u),float(low(b)));
 vec3 p=base;
 int face=kind;
 float shade=1.;
 uint light=3u;
 if(kind>=8){
   vec2 start=${gpu ? 'array<vec2,4>' : 'vec2[4]'}(vec2(0.),vec2(16.),vec2(0.,16.),vec2(16.,0.))[kind-8];
   vec2 corner=select(16.-start,start,k==0u||k==3u);
   p=base+vec3(corner.x,select(0.,16.,k>=2u),corner.y);
   face=4;
 }else{
   uint first=select(0u,1u,(lights&3u)+((lights>>4u)&3u)>((lights>>2u)&3u)+(lights>>6u));
   uint corner=(first+k)&3u;
   bool keep=kind==1||kind==2||kind==5;
   bool side=corner==1u||corner==2u;
   bool far=corner>=2u;
   float x=base.y+select(0.,float(s&65535u),select(far,side,keep));
   float y=base.z+select(0.,float(s>>16u),select(side,far,keep));
   light=(lights>>select((8u-corner*2u)&7u,corner*2u,keep))&3u;
   shade=${gpu ? 'array<float,6>' : 'float[6]'}(.66,.66,.5,1.,.82,.82)[kind];
   if(kind<2){p=vec3(base.x,x,y);}else if(kind<4){p=vec3(x,base.x,y);}else{p=vec3(x,y,base.x);}
 }`
  return gpu
    ? code
        .replace(/\b(float|bool|int|uint|vec[23]) (\w+)=/g, 'var $2:$1=')
        .replace(/\bfloat\b/g, 'f32')
        .replace(/\bint\b/g, 'i32')
        .replace(/\buint\b/g, 'u32')
        .replace(/\b(vec[23])\b/g, '$1f')
    : code
}
