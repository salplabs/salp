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
 float g=fract(sin(dot(${gpu ? 'in.clip' : 'gl_FragCoord'}.xy,vec2(12.9898,78.233)))*43758.5453)-0.5;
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

// The complete 280-byte module is inline, including standalone reports.
// Source and reproduction command in ../bench/pack.rs. Memory never grows,
// so a client can retain its writable 17-float view between frames.
let kernel: WebAssembly.Module | undefined
const streams = new WeakMap<
  Float32Array,
  { data: Float32Array<ArrayBuffer>; pack: (n: number) => number }
>()
export function interleaved(capacity: number) {
  const length = capacity * 17
  if (capacity >= 2048)
    try {
      kernel ??= new WebAssembly.Module(
        Uint8Array.from(
          atob(
            'AGFzbQEAAAABCAFgA39/fwF/Ag8BA2VudgZtZW1vcnkCAAADAgEABwgBBHBhY2sAAArkAQHhAQEKeyAA/QAANCEDIAD9AAAkIQQgAP0AABwhBSAA/QAADCEGIAEgAEEMakE4/AoAACABQThqIQH9DAAAAAAAAAAAAAAAAAAAAAAiByEIAkADQCACRQ0BIABBHGr9AAAAIQkgAEEkav0AAAAhCiAAQTRq/QAAACELIABBDGr9AAAAIQwgASAA/QAAAP0LAAAgCCALIAP9USAMIAb9Uf1Q/VAhCCAHIAkgBf1RIAogBP1R/VD9UCEHIAJBf2ohAiABQQxqIQEgAEHEAGohAAwACwtBAEEBQQIgB/1TGyAI/VMbCw=='
          ),
          c => c.charCodeAt(0)
        )
      )
      const memory = new WebAssembly.Memory({ initial: Math.ceil((capacity * 80 + 76) / 65536) })
      const src = new Float32Array(memory.buffer, 16, length)
      const data = new Float32Array(memory.buffer, 16 + src.byteLength, 14 + capacity * 3)
      const { pack } = new WebAssembly.Instance(kernel, { env: { memory } }).exports
      streams.set(src, {
        data,
        pack: (pack as (src: number, out: number, n: number) => number).bind(
          null,
          16,
          data.byteOffset
        )
      })
      return src
    } catch {
      /* SIMD unavailable or blocked by policy. */
    }
  return new Float32Array(length)
}

export class SpriteStream {
  #scratch = new Float32Array(0)
  data = this.#scratch
  layout = 0

  pack(src: Float32Array, count: number, centersOnly = false) {
    // A borrowed view keeps the previous producer’s entire Wasm memory alive.
    this.data = this.#scratch
    if (centersOnly) {
      this.layout = 2
      return false
    }
    this.layout = 0
    if (count < 32) return false
    if (count * 17 > src.length) return false
    const fast = streams.get(src)
    if (fast) {
      this.layout = fast.pack(count)
      if (!this.layout) return false
      if (this.layout === 2) {
        this.data = fast.data
        return true
      }
    } else {
      const last = (count - 1) * 17
      for (let k = 3; k < 17; k++)
        if ((k < 7 || k >= 13) && !Object.is(src[last + k], src[k])) return false
      this.layout = 2
      for (let i = 17; i < count * 17; i += 17)
        for (let k = 3; k < 17; k++) {
          if (!Object.is(src[i + k], src[k]) || Number.isNaN(src[i + k])) {
            if (k < 7 || k >= 13) {
              this.layout = 0
              return false
            }
            this.layout = 1
          }
        }
    }
    const stride = spriteLayouts[this.layout]![0],
      prefix = 17 - stride
    if (this.#scratch.length < stride * count + prefix)
      this.#scratch = new Float32Array(stride * (src.length / 17) + prefix)
    const out = (this.data = this.#scratch)
    for (let k = 0; k < prefix; k++) out[k] = src[k < 4 ? k + 3 : k + stride]!
    for (let i = 0, j = prefix; i < count * 17; i += 17, j += stride)
      for (let k = 0; k < stride; k++) out[j + k] = src[i + (k < 3 ? k : k + 4)]!
    return true
  }
}
