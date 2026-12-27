import {
  AdditiveBlending,
  DoubleSide,
  DynamicDrawUsage,
  InstancedBufferAttribute,
  InstancedMesh,
  NormalBlending,
  PlaneGeometry,
  ShaderMaterial,
  Texture
} from 'three'
import type { Blending } from 'three'

const vertexShader = /* glsl */ `
  attribute vec4 instanceColor;
  attribute vec4 instanceUv;
  varying vec2 particleUv;
  varying vec4 particleColor;

  void main() {
    vec2 localUv = vec2(uv.x, 1.0 - uv.y);
    particleUv = vec2(
      instanceUv.x + localUv.x * instanceUv.z,
      instanceUv.y + localUv.y * instanceUv.w
    );
    particleColor = instanceColor;
    gl_Position = projectionMatrix * modelViewMatrix * instanceMatrix * vec4(position, 1.0);
  }
`

const fragmentShader = /* glsl */ `
  uniform sampler2D map;
  uniform float alphaCutoff;
  uniform int materialMode;
  varying vec2 particleUv;
  varying vec4 particleColor;

  void main() {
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

export type RendererBundle = {
  texture: Texture
  material: ShaderMaterial
  geometry: PlaneGeometry
  mesh: InstancedMesh<PlaneGeometry, ShaderMaterial>
  instanceColor: InstancedBufferAttribute
  instanceUv: InstancedBufferAttribute
}

function materialSettings(materialName: string): {
  blending: Blending
  transparent: boolean
  depthWrite: boolean
  alphaCutoff: number
  renderOrder: number
  mode: number
} {
  const name = materialName.toLowerCase()
  if (name.includes('add'))
    return {
      blending: AdditiveBlending,
      transparent: true,
      depthWrite: false,
      alphaCutoff: 0,
      renderOrder: 20,
      mode: 0
    }
  if (name.includes('blend'))
    return {
      blending: NormalBlending,
      transparent: true,
      depthWrite: false,
      alphaCutoff: 0,
      renderOrder: 10,
      mode: 0
    }
  if (name.includes('opaque'))
    return {
      blending: NormalBlending,
      transparent: false,
      depthWrite: true,
      alphaCutoff: 0.001,
      renderOrder: 5,
      mode: 2
    }
  if (name.includes('alpha'))
    return {
      blending: NormalBlending,
      transparent: false,
      depthWrite: true,
      alphaCutoff: 0.5,
      renderOrder: 5,
      mode: 1
    }
  return {
    blending: NormalBlending,
    transparent: false,
    depthWrite: true,
    alphaCutoff: 0.5,
    renderOrder: 5,
    mode: 1
  }
}

export function createRenderer(
  texture: Texture,
  capacity: number,
  materialName: string
): RendererBundle {
  const settings = materialSettings(materialName)
  // Bedrock billboard size is applied as the half-extents of the standard
  // two-unit particle quad. Keeping the quad at 2×2 also matches the authored
  // size convention used by the original renderer while the instance scale
  // remains in the model's pixel space.
  const geometry = new PlaneGeometry(2, 2)
  const colors = new Float32Array(capacity * 4)
  const uvs = new Float32Array(capacity * 4)
  const instanceColor = new InstancedBufferAttribute(colors, 4)
  const instanceUv = new InstancedBufferAttribute(uvs, 4)
  instanceColor.setUsage(DynamicDrawUsage)
  instanceUv.setUsage(DynamicDrawUsage)
  geometry.setAttribute('instanceColor', instanceColor)
  geometry.setAttribute('instanceUv', instanceUv)
  const material = new ShaderMaterial({
    uniforms: {
      map: { value: texture },
      alphaCutoff: { value: settings.alphaCutoff },
      materialMode: { value: settings.mode }
    },
    vertexShader,
    fragmentShader,
    blending: settings.blending,
    transparent: settings.transparent,
    depthWrite: settings.depthWrite,
    depthTest: true,
    side: DoubleSide,
    toneMapped: false
  })
  const mesh = new InstancedMesh(geometry, material, capacity)
  mesh.count = 0
  // Do not expose the fallback while the resolver/decoder is still pending.
  // A failed load is made visible only after loadTexture has produced its
  // explicit fallback status.
  mesh.visible = false
  mesh.frustumCulled = false
  mesh.renderOrder = settings.renderOrder
  return { texture, material, geometry, mesh, instanceColor, instanceUv }
}

export function disposeRendererBundle(bundle: RendererBundle) {
  bundle.mesh.parent?.remove(bundle.mesh)
  bundle.mesh.dispose()
  bundle.material.dispose()
  bundle.geometry.dispose()
  bundle.texture.dispose()
}
