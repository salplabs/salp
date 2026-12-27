/**
 * GPU picking: draw the pickable meshes once more into a 1×1 target, through
 * a camera narrowed to the pixel under the cursor, writing each fragment's
 * face index instead of its color. The cost is one tiny draw and one pixel
 * read, whatever the model's size; CPU raycasting skins every vertex.
 */
import {
  DoubleSide,
  NearestFilter,
  OrthographicCamera,
  PerspectiveCamera,
  RGBAFormat,
  ShaderMaterial,
  UnsignedByteType,
  WebGLRenderTarget,
  type Camera,
  type Object3D,
  type WebGLRenderer
} from 'three'
import { RIG_HIDE_VERTEX, RIG_PARS_VERTEX, createRigUniforms } from './rig'

/** The layer only pickable meshes are on; the pick pass renders it alone. */
export const PICK_LAYER = 31

const VERTEX_SHADER = /* glsl */ `
#include <common>
${RIG_PARS_VERTEX}
// Three binds 32-bit integer arrays as integer attributes.
attribute uint rigFace;
flat varying highp uint vFace;

void main() {
	mat4 rigMatrix = rigBoneMatrix(int(rigBone));
	vFace = rigFace + 1u;
	gl_Position = projectionMatrix * modelViewMatrix * (rigMatrix * vec4(position, 1.0));
${RIG_HIDE_VERTEX}
}
`

const FRAGMENT_SHADER = /* glsl */ `
flat varying highp uint vFace;

void main() {
	gl_FragColor = vec4(
		float(vFace & 255u),
		float((vFace >> 8u) & 255u),
		float((vFace >> 16u) & 255u),
		255.0
	) / 255.0;
}
`

/** Decode a pick pixel: the face index it holds, or null where nothing was drawn. */
export function decodePickPixel(pixel: ArrayLike<number>): number | null {
  if (pixel[3] !== 255) return null
  const id = pixel[0]! | (pixel[1]! << 8) | (pixel[2]! << 16)
  return id === 0 ? null : id - 1
}

export class GpuPicker {
  private readonly target = new WebGLRenderTarget(1, 1, {
    format: RGBAFormat,
    type: UnsignedByteType,
    minFilter: NearestFilter,
    magFilter: NearestFilter,
    depthBuffer: true
  })
  private readonly pixel = new Uint8Array(4)
  readonly material = new ShaderMaterial({
    uniforms: createRigUniforms(),
    vertexShader: VERTEX_SHADER,
    fragmentShader: FRAGMENT_SHADER,
    side: DoubleSide
  })

  /**
   * The face drawn at canvas pixel (`x`, `y`) of a `width`×`height` view, or
   * null. Only objects on {@link PICK_LAYER} under `root` are drawn.
   */
  pick(
    renderer: WebGLRenderer,
    root: Object3D,
    camera: Camera,
    x: number,
    y: number,
    width: number,
    height: number
  ): number | null {
    if (!(camera instanceof PerspectiveCamera || camera instanceof OrthographicCamera)) return null
    if (x < 0 || y < 0 || x >= width || y >= height) return null
    const previous = {
      target: renderer.getRenderTarget(),
      layers: camera.layers.mask,
      view: camera.view ? { ...camera.view } : null,
      autoClear: renderer.autoClear,
      clearAlpha: renderer.getClearAlpha(),
      background: (root as { background?: unknown }).background,
      override: (root as { overrideMaterial?: unknown }).overrideMaterial
    }
    try {
      camera.setViewOffset(width, height, Math.floor(x), Math.floor(y), 1, 1)
      camera.layers.set(PICK_LAYER)
      Object.assign(root, { background: null, overrideMaterial: this.material })
      renderer.setRenderTarget(this.target)
      renderer.setClearAlpha(0)
      renderer.autoClear = true
      renderer.clear()
      renderer.render(root, camera)
      renderer.readRenderTargetPixels(this.target, 0, 0, 1, 1, this.pixel)
    } finally {
      renderer.setRenderTarget(previous.target)
      renderer.setClearAlpha(previous.clearAlpha)
      renderer.autoClear = previous.autoClear
      Object.assign(root, { background: previous.background, overrideMaterial: previous.override })
      camera.layers.mask = previous.layers
      if (previous.view?.enabled)
        camera.setViewOffset(
          previous.view.fullWidth,
          previous.view.fullHeight,
          previous.view.offsetX,
          previous.view.offsetY,
          previous.view.width,
          previous.view.height
        )
      else camera.clearViewOffset()
    }
    return decodePickPixel(this.pixel)
  }

  dispose() {
    this.target.dispose()
    this.material.dispose()
  }
}
