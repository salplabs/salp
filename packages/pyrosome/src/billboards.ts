import { reportFallback } from './fallback'
import type { Primitive, PrimitiveDraw } from './primitive'
/** Float offsets in the shared vertex stream. Keep HDR color, signed UVs and arbitrary rotations. */
export const BILLBOARD_FIELDS = [
  ['instanceCenter', 3, 0],
  ['instanceRotation', 4, 3],
  ['instanceSize', 2, 7],
  ['instanceColor', 4, 9],
  ['instanceUv', 4, 13]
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

export const billboardVertex = /* glsl */ `
  attribute vec3 instanceCenter;
  attribute vec4 instanceRotation;
  attribute vec2 instanceSize;
  attribute vec4 instanceColor;
  attribute vec4 instanceUv;
  varying vec2 particleUv;
  varying vec4 particleColor;
  void main() {
    vec2 localUv = vec2(float(gl_VertexID & 1),float(gl_VertexID >> 1));
    particleUv = instanceUv.xy + localUv * instanceUv.zw;
    particleColor = instanceColor;
    vec3 v = vec3((localUv*2.0-1.0)*vec2(1.0,-1.0)*instanceSize, 0.0);
    vec4 q = instanceRotation;
    vec3 rotated = v + 2.0 * cross(q.xyz, cross(q.xyz, v) + q.w * v);
    gl_Position = projectionMatrix * modelViewMatrix * vec4(instanceCenter + rotated, 1.0);
  }
`
export const fragmentShader = /* glsl */ `
  uniform sampler2D map;
  uniform float alphaCutoff;
  uniform int materialMode;
  varying vec2 particleUv;
  varying vec4 particleColor;

  void main() {
    if(materialMode==3){
      float a=0.36*pow(max(0.,1.-length(particleUv-0.5)*(64./31.)),2.);
      float grain=fract(sin(dot(gl_FragCoord.xy,vec2(12.9898,78.233)))*43758.5453)-0.5;
      gl_FragColor=vec4(particleColor.rgb,max(0.,a+grain*min(a,0.012)));
      return;
    }
    vec4 sampled = texture2D(map, particleUv);
    if (materialMode == 1) {
      // Bedrock particles_alpha treats every non-zero texel as opaque. The
      // tint alpha is intentionally ignored; it is a color multiplier only.
      if (sampled.a < alphaCutoff) discard;
      gl_FragColor = vec4(sampled.rgb * particleColor.rgb, 1.0);
      return;
    } else if (materialMode == 2) {
      // particles_opaque writes the texture's RGB regardless of source alpha.
      // It is the material choice, rather than an alpha test, that makes the
      // result opaque.
      gl_FragColor = vec4(sampled.rgb * particleColor.rgb, 1.0);
      return;
    }
    vec4 color = sampled * particleColor;
    if (color.a < alphaCutoff) {
      discard;
    }
    gl_FragColor = color;
  }
`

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
