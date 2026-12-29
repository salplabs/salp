import { reportFallback } from './fallback'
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
  const f = gpu ? 'f' : '',
    v2 = 'vec2' + f,
    v3 = 'vec3' + f,
    v4 = 'vec4' + f
  const vertex = `
 ${gpu ? 'let' : 'vec3'} v=${v3}((uv*2.-1.)*${v2}(1.,-1.)*extent,0.);
 ${gpu ? 'let' : 'vec3'} r=v+2.*cross(q.xyz,cross(q.xyz,v)+q.w*v);
 ${gpu ? 'var' : 'vec4'} p=transform*${v4}(center+r,1.);`
  const emit = gpu ? 'return ' : 'result='
  const fragment = `
 if(mode==3){
 ${gpu ? 'let' : 'float'} a=0.36*pow(max(0.,1.-length(uv-0.5)*(64./31.)),2.);
 ${gpu ? 'let' : 'float'} g=fract(sin(dot(${gpu ? 'input.clip' : 'gl_FragCoord'}.xy,${v2}(12.9898,78.233)))*43758.5453)-0.5;
 ${emit}${v4}(tint.rgb,max(0.,a+g*min(a,0.012)));
 }else{
 ${gpu ? 'let t=textureSample(sprite,pixels,uv)' : 'vec4 t=texture(sprite,uv)'};
 if(mode==1 && t.a<0.5){discard;}
 if(mode!=0){${emit}${v4}(t.rgb*tint.rgb,1.);}else{${emit}t*tint;}
 }`
  return { vertex, fragment }
}

export type SpriteImage = HTMLImageElement | { width: number; height: number; data: Uint8Array }
export interface BillboardDraw {
  draw(matrix: Float32Array<ArrayBuffer>, stream: Float32Array<ArrayBuffer>, count: number): void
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
  if (!glOnly && navigator.gpu) {
    try {
      const gpu = await import('./gpu')
      const surface = await gpu.createBillboardSurface(width, height, onLost, background, canvas)
      if (surface) return surface
    } catch (error) {
      reportFallback(error)
    }
  }
  const gl = await import('./gl')
  return gl.createGlSurface(width, height, onLost, background, canvas)
}

// Camera-facing, single-frame effects often share orientation and UVs.
// Never quantize HDR tint, size or position. A varying lane cancels packing.
export class SpriteStream {
  data = new Float32Array(0)
  pack(src: Float32Array, count: number) {
    if (count < 32) return false
    // Reject rotating and flipbook batches before reserving staging memory.
    const last = (count - 1) * 17
    for (let k = 0; k < 4; k++)
      if (src[last + 3 + k] !== src[3 + k] || src[last + 13 + k] !== src[13 + k]) return false
    if (this.data.length < 9 * count + 8) this.data = new Float32Array(9 * (src.length / 17) + 8)
    const out = this.data
    for (let k = 0; k < 4; k++) {
      out[k] = src[k + 3]!
      out[k + 4] = src[k + 13]!
    }
    for (let i = 0, j = 8; i < count * 17; i += 17, j += 9) {
      if (
        src[i + 3] !== out[0] ||
        src[i + 4] !== out[1] ||
        src[i + 5] !== out[2] ||
        src[i + 6] !== out[3] ||
        src[i + 13] !== out[4] ||
        src[i + 14] !== out[5] ||
        src[i + 15] !== out[6] ||
        src[i + 16] !== out[7]
      )
        return false
      out[j] = src[i]!
      out[j + 1] = src[i + 1]!
      out[j + 2] = src[i + 2]!
      out[j + 3] = src[i + 7]!
      out[j + 4] = src[i + 8]!
      out[j + 5] = src[i + 9]!
      out[j + 6] = src[i + 10]!
      out[j + 7] = src[i + 11]!
      out[j + 8] = src[i + 12]!
    }
    return true
  }
}
