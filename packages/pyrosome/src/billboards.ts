import { wg } from './shader'
import { tryGpu } from './fallback'
import type { Primitive, PrimitiveDraw } from './primitive'
/** Float offsets in the shared vertex stream. Keep HDR color, signed UVs and arbitrary rotations. */
export const BILLBOARD_FIELDS = [
  ['center', 3, 0],
  ['q', 4, 3],
  ['extent', 2, 7],
  ['color', 4, 9],
  ['rect', 4, 13]
] as const
export const BILLBOARD_STRIDE = 17
export type BillboardMode = 'opaque' | 'alpha' | 'blend' | 'add'
export function billboardMode(name: string): BillboardMode {
  const lower = name.toLowerCase()
  return lower.includes('add')
    ? 'add'
    : lower.includes('blend')
      ? 'blend'
      : lower.includes('opaque')
        ? 'opaque'
        : 'alpha'
}

// Keep the arithmetic in one place. Only declarations, builtins and the
// output convention differ between these shader languages.
export function spriteShader(gpu: boolean) {
  const vertex = `
 vec3 v=vec3((uv*2.-1.)*vec2(1.,-1.)*extent,0.);
 vec3 r=v+2.*cross(q.xyz,cross(q.xyz,v)+q.w*v);
 vec4 p=transform*vec4(center+r,1.);`
  const emit = gpu ? 'return ' : 'result='
  const fragment = `
 if(mode==3){
 float a=0.36*pow(max(0.,1.-length(uv-0.5)*(64./31.)),2.);
 float g=fract(sin(dot(${gpu ? 'input.clip' : 'gl_FragCoord'}.xy,vec2(12.9898,78.233)))*43758.5453)-0.5;
 ${emit}vec4(tint.rgb,max(0.,a+g*min(a,0.012)));
 }else{
 vec4 t=${gpu ? 'textureSample(sprite,pixels,uv)' : 'texture(sprite,uv)'};
 if(mode==1 && t.a<0.5){discard;}
 if(mode!=0){${emit}vec4(t.rgb*tint.rgb,1.);}else{${emit}t*tint;}
 }`
  return gpu ? { vertex: wg(vertex), fragment: wg(fragment) } : { vertex, fragment }
}

export type SpriteImage = HTMLImageElement | { width: number; height: number; data: Uint8Array }
export interface BillboardDraw {
  draw(
    matrix: Float32Array<ArrayBuffer>,
    stream: Float32Array<ArrayBuffer>,
    count: number,
    centersOnly?: boolean
  ): void
  dispose(): void
}
export interface BillboardSurface {
  canvas: HTMLCanvasElement
  batch(image: SpriteImage, capacity: number, mode: BillboardMode | 'glow'): BillboardDraw
  primitive(input: Primitive): PrimitiveDraw
  ground(matrix: Float32Array, params: Float32Array): void
  begin(): void
  end(): void
  dispose(): void
}

export type Background = [number, number, number, number]

export async function openBillboardSurface(
  width: number,
  height: number,
  onLost: () => void,
  background?: Background,
  glOnly = false,
  canvas?: HTMLCanvasElement
) {
  const surface =
    !glOnly &&
    (await tryGpu(async () =>
      (await import('./gpu')).createBillboardSurface(width, height, onLost, background, canvas)
    ))
  if (surface) return surface
  const gl = await import('./gl')
  return gl.createGlSurface(width, height, onLost, background, canvas)
}

// Negative offsets address the constant prefix. Both devices consume the
// same exact float lanes. No quantization of HDR tints or signed extents.
export const spriteLayouts = [
  [17, 0, 3, 7, 9, 13],
  [9, 0, -8, 3, 5, -4],
  [3, 0, -14, -10, -8, -4]
] as const

export class SpriteStream {
  data = new Float32Array(0)
  layout = 0

  pack(src: Float32Array, count: number, centersOnly = false) {
    if (centersOnly) {
      this.layout = 2
      return false
    }
    this.layout = 0
    if (count < 32) return false
    const last = (count - 1) * 17
    for (let k = 0; k < 4; k++)
      if (src[last + 3 + k] !== src[3 + k] || src[last + 13 + k] !== src[13 + k]) return false

    // A uniform burst needs only the new sorted centres. A single different
    // extent or tint retries with the general camera-facing layout.
    for (let mode = 2; mode; mode--) {
      const stride = spriteLayouts[mode]![0]
      const prefix = 17 - stride
      if (this.data.length < stride * count + prefix)
        this.data = new Float32Array(stride * (src.length / 17) + prefix)
      const out = this.data
      for (let k = 0; k < prefix; k++) out[k] = src[k < 4 ? k + 3 : k + stride]!
      let i = 0
      for (let j = prefix; i < count * 17; i += 17, j += stride) {
        if (
          src[i + 3] !== src[3] ||
          src[i + 4] !== src[4] ||
          src[i + 5] !== src[5] ||
          src[i + 6] !== src[6] ||
          src[i + 13] !== src[13] ||
          src[i + 14] !== src[14] ||
          src[i + 15] !== src[15] ||
          src[i + 16] !== src[16]
        )
          return false
        if (mode === 2) {
          if (
            src[i + 7] !== src[7] ||
            src[i + 8] !== src[8] ||
            src[i + 9] !== src[9] ||
            src[i + 10] !== src[10] ||
            src[i + 11] !== src[11] ||
            src[i + 12] !== src[12]
          )
            break
        } else {
          out[j + 3] = src[i + 7]!
          out[j + 4] = src[i + 8]!
          out[j + 5] = src[i + 9]!
          out[j + 6] = src[i + 10]!
          out[j + 7] = src[i + 11]!
          out[j + 8] = src[i + 12]!
        }
        out[j] = src[i]!
        out[j + 1] = src[i + 1]!
        out[j + 2] = src[i + 2]!
      }
      if (i === count * 17) {
        this.layout = mode
        return true
      }
    }
    return false
  }
}
