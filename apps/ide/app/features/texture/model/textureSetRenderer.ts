import * as THREE from 'three'
import { parseBedrockHexColorOrDefault } from '@salpland/particle-renderer/core'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'

type TextureImageData = {
  width: number
  height: number
  data: Uint8Array | Uint8ClampedArray
}

export type TextureUniform =
  | number
  | [number, number, number]
  | [number, number, number, number]
  | string

type TextureLayer = {
  imageData?: TextureImageData | null
  uniform?: TextureUniform | null
}

type TextureSetLayerName =
  | 'color'
  | 'color_unlit'
  | 'normal'
  | 'heightmap'
  | 'metalness'
  | 'emissive'
  | 'roughness'
  | 'mer'
  | 'mers'

export type TextureSetInput = {
  color?: TextureLayer | null
  color_unlit?: TextureLayer | null
  normal?: TextureLayer | null
  heightmap?: TextureLayer | null
  metalness?: TextureLayer | null
  emissive?: TextureLayer | null
  roughness?: TextureLayer | null
  mer?: TextureLayer | null
  mers?: TextureLayer | null
}

type TextureSetRendererOptions = {
  maxSegments?: number
  maxPixelRatio?: number
  heightScale?: number
  boxThickness?: number
  lightIntensity?: number
  /** Disable height relief for texture-backed objects where Bedrock disallows it. */
  heightmapEnabled?: boolean
}

export type TextureSetRenderer = {
  update(input: TextureSetInput): void
  setLighting(intensity: number): void
  resize(): void
  render(): void
  dispose(): void
  readonly renderer: THREE.WebGLRenderer
  readonly camera: THREE.PerspectiveCamera
  readonly controls: OrbitControls
}

function clampByte(value: number): number {
  return Math.max(0, Math.min(255, Number.isFinite(value) ? value : 0))
}

function normalizeBedrockByte(value: number): number {
  return clampByte(value) / 255
}

type DecodeUniformOptions = {
  /** Decode a two-digit Bedrock hex value used by a single-channel layer. */
  singleChannel?: boolean
}

/** Decode Bedrock uniforms into normalized shader values. Numeric values are bytes. */
export function decodeUniform(
  value: TextureUniform | null | undefined,
  fallback: [number, number, number, number],
  options: DecodeUniformOptions = {}
): [number, number, number, number] {
  if (typeof value === 'number') {
    const channel = normalizeBedrockByte(value)
    return [channel, channel, channel, 1]
  }
  if (Array.isArray(value)) {
    return [
      normalizeBedrockByte(value[0] ?? fallback[0] * 255),
      normalizeBedrockByte(value[1] ?? fallback[1] * 255),
      normalizeBedrockByte(value[2] ?? fallback[2] * 255),
      normalizeBedrockByte(value[3] ?? fallback[3] * 255)
    ]
  }
  if (typeof value !== 'string') return fallback
  const text = value.trim()
  if (!text.startsWith('#')) return fallback
  const hex = text.slice(1)
  if (options.singleChannel && hex.length === 2 && /^[0-9a-f]+$/i.test(hex)) {
    const channel = normalizeBedrockByte(Number.parseInt(hex, 16))
    return [channel, channel, channel, 1]
  }
  return parseBedrockHexColorOrDefault(text, fallback)
}

export function displacementSegments(
  width: number,
  height: number,
  maxSegments = 128
): { x: number; y: number } {
  const longest = Math.max(1, Math.max(width, height))
  const scale = Math.min(1, maxSegments / longest)
  return {
    x: Math.max(1, Math.min(maxSegments, Math.round(width * scale))),
    y: Math.max(1, Math.min(maxSegments, Math.round(height * scale)))
  }
}

function imageTexture(image: TextureImageData, color = false): THREE.DataTexture {
  const texture = new THREE.DataTexture(
    image.data,
    image.width,
    image.height,
    THREE.RGBAFormat,
    THREE.UnsignedByteType
  )
  texture.needsUpdate = true
  // TextureImageData follows the browser/ImageData convention: row zero is
  // the top row. WebGL's texture upload origin is the bottom row, so let
  // Three.js flip the source once at upload time. Keeping this in the shared
  // texture constructor also keeps color, linked maps, uniforms, and animated
  // frame crops in the same coordinate system.
  texture.flipY = true
  texture.magFilter = THREE.NearestFilter
  texture.minFilter = THREE.LinearFilter
  texture.colorSpace = color ? THREE.SRGBColorSpace : THREE.NoColorSpace
  return texture
}

function layerSize(layer: TextureLayer | null): { width: number; height: number } {
  return layer?.imageData
    ? { width: layer.imageData.width, height: layer.imageData.height }
    : { width: 1, height: 1 }
}

const vertexShader = /* glsl */ `
  uniform sampler2D heightMap;
  uniform float heightUniform;
  uniform float hasHeightMap;
  uniform vec2 heightTexel;
  uniform float heightScale;
  varying vec2 vUv;
  varying vec3 vWorldPosition;
  varying vec3 vSurfaceNormal;

  float heightAt(vec2 sampleUv) {
    return hasHeightMap > 0.5 ? texture2D(heightMap, clamp(sampleUv, 0.0, 1.0)).r : heightUniform;
  }

  void main() {
    vUv = uv;
    vec3 displaced = position;
    float height = heightAt(uv);
    displaced.z += (height - 0.5) * heightScale;
    vec3 surfaceNormal = normal;
    if (hasHeightMap > 0.5) {
      float dx = heightAt(uv + vec2(heightTexel.x, 0.0)) - heightAt(uv - vec2(heightTexel.x, 0.0));
      float dy = heightAt(uv + vec2(0.0, heightTexel.y)) - heightAt(uv - vec2(0.0, heightTexel.y));
      surfaceNormal = normalize(vec3(-dx * heightScale, -dy * heightScale, 1.0));
    }
    vec4 worldPosition = modelMatrix * vec4(displaced, 1.0);
    vWorldPosition = worldPosition.xyz;
    vSurfaceNormal = normalize(normalMatrix * surfaceNormal);
    gl_Position = projectionMatrix * viewMatrix * worldPosition;
  }
`

const fragmentShader = /* glsl */ `
  uniform sampler2D colorMap;
  uniform sampler2D colorUnlitMap;
  uniform sampler2D normalMap;
  uniform sampler2D merMap;
  uniform sampler2D mersMap;
  uniform sampler2D metalnessMap;
  uniform sampler2D emissiveMap;
  uniform sampler2D roughnessMap;
  uniform vec4 colorUniform;
  uniform vec4 colorUnlitUniform;
  uniform vec4 normalUniform;
  uniform vec4 merUniform;
  uniform vec4 mersUniform;
  uniform vec4 metalnessUniform;
  uniform vec4 emissiveUniform;
  uniform vec4 roughnessUniform;
  uniform float hasColorMap;
  uniform float hasColorUnlitMap;
  uniform float isUnlitColor;
  uniform float hasNormalMap;
  uniform float hasMerMap;
  uniform float hasMersMap;
  uniform float hasMerLayer;
  uniform float hasMersLayer;
  uniform float hasMetalnessMap;
  uniform float hasEmissiveMap;
  uniform float hasRoughnessMap;
  uniform float lightIntensity;
  varying vec2 vUv;
  varying vec3 vWorldPosition;
  varying vec3 vSurfaceNormal;

  void main() {
    vec4 base = hasColorMap > 0.5
      ? texture2D(colorMap, vUv)
      : hasColorUnlitMap > 0.5
        ? texture2D(colorUnlitMap, vUv)
        : isUnlitColor > 0.5
          ? colorUnlitUniform
          : colorUniform;
    if (isUnlitColor > 0.5) {
      gl_FragColor = vec4(base.rgb, base.a);
      return;
    }
    vec3 normal = normalize(vSurfaceNormal);
    if (hasNormalMap > 0.5) {
      vec3 tangentNormal = texture2D(normalMap, vUv).xyz * 2.0 - 1.0;
      normal = normalize(vec3(tangentNormal.xy, max(0.05, tangentNormal.z)));
    } else if (normalUniform.a > 0.0) {
      vec3 tangentNormal = normalUniform.xyz * 2.0 - 1.0;
      normal = normalize(vec3(tangentNormal.xy, max(0.05, tangentNormal.z)));
    }
    vec4 packed = hasMersMap > 0.5 ? texture2D(mersMap, vUv) : hasMerMap > 0.5 ? texture2D(merMap, vUv) : hasMersLayer > 0.5 ? mersUniform : merUniform;
    float metalness = hasMetalnessMap > 0.5 ? texture2D(metalnessMap, vUv).r : metalnessUniform.r;
    float emissive = hasEmissiveMap > 0.5 ? texture2D(emissiveMap, vUv).r : emissiveUniform.r;
    float roughness = hasRoughnessMap > 0.5 ? texture2D(roughnessMap, vUv).r : roughnessUniform.r;
    float subsurface = 0.0;
    if (hasMersLayer > 0.5 || hasMerLayer > 0.5) {
      metalness = packed.r;
      emissive = packed.g;
      roughness = packed.b;
      subsurface = hasMersLayer > 0.5 ? packed.a : 0.0;
      // Bedrock treats metalness and subsurface as mutually exclusive in a
      // MERS layer. Ties favor subsurface.
      if (hasMersLayer > 0.5) {
        if (subsurface >= metalness) metalness = 0.0;
        else subsurface = 0.0;
      }
    }
    vec3 lightDirection = normalize(vec3(-0.45, 0.65, 1.0));
    vec3 fillDirection = normalize(vec3(0.65, -0.35, 0.75));
    float diffuse = max(dot(normal, lightDirection), 0.0);
    float fill = max(dot(normal, fillDirection), 0.0);
    float sky = clamp(normal.y * 0.5 + 0.5, 0.0, 1.0);
    float wrap = max((dot(normal, lightDirection) + 0.45) / 1.45, 0.0);
    vec3 viewDirection = normalize(cameraPosition - vWorldPosition);
    vec3 halfDirection = normalize(lightDirection + viewDirection);
    float specular = pow(max(dot(normal, halfDirection), 0.0), mix(8.0, 128.0, 1.0 - roughness));
    float intensity = max(0.05, lightIntensity);
    // Keep very dark albedo readable in the editor without turning it into an
    // emissive material. The floor is deliberately subtle and only affects
    // the lowest linear-light values.
    vec3 readableBase = max(base.rgb, vec3(0.006));
    vec3 skyColor = mix(vec3(0.28, 0.32, 0.42), vec3(0.92, 0.96, 1.0), sky);
    vec3 groundColor = vec3(0.34, 0.30, 0.27);
    vec3 environmentColor = mix(groundColor, skyColor, sky);
    float fresnel = pow(1.0 - max(dot(normal, viewDirection), 0.0), 5.0);
    float ambient = 0.72 + sky * 0.12 + fill * 0.18;
    vec3 lit = readableBase * (ambient + diffuse * 0.62 + wrap * (0.18 + 0.12 * emissive + 0.2 * subsurface)) * intensity;
    lit += environmentColor * specular * (0.16 + (1.0 - roughness) * 0.18 + metalness * 0.42 + fresnel * 0.12) * intensity;
    lit += base.rgb * emissive * (0.42 + 0.2 * intensity);
    gl_FragColor = vec4(lit, base.a);
  }
`

export function createTextureSetRenderer(
  canvas: HTMLCanvasElement,
  options: TextureSetRendererOptions = {}
): TextureSetRenderer {
  const maxSegments = options.maxSegments ?? 128
  const maxPixelRatio = options.maxPixelRatio ?? 2
  const heightScale = options.heightScale ?? 0.16
  const boxThickness = options.boxThickness ?? 0.04
  let lightIntensity = Math.max(0.05, options.lightIntensity ?? 1.35)
  const heightmapEnabled = options.heightmapEnabled ?? true
  const renderer = new THREE.WebGLRenderer({
    canvas,
    alpha: true,
    antialias: true,
    premultipliedAlpha: false
  })
  renderer.setClearColor(0x000000, 0)
  renderer.outputColorSpace = THREE.SRGBColorSpace
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, maxPixelRatio))
  const scene = new THREE.Scene()
  const camera = new THREE.PerspectiveCamera(32, 1, 0.01, 100)
  camera.position.set(0, 0, 2.8)
  const controls = new OrbitControls(camera, canvas)
  controls.enableDamping = true
  controls.dampingFactor = 0.08
  controls.target.set(0, 0, 0)

  const textures = new Map<TextureSetLayerName, THREE.DataTexture>()
  /** Bound for layers without an image; the shader reads their uniform instead. */
  const blank = imageTexture({ width: 1, height: 1, data: new Uint8Array(4) })
  let geometry: THREE.BoxGeometry | null = null
  let material: THREE.ShaderMaterial | null = null
  let edgeMaterial: THREE.MeshStandardMaterial | null = null
  let mesh: THREE.Mesh | null = null
  let disposed = false
  let geometryKey = ''

  const disposeTextures = () => {
    for (const texture of textures.values()) texture.dispose()
    textures.clear()
    blank.dispose()
  }

  /**
   * The texture of a layer's image. Images are replaced, never edited in place,
   * so the same pixels mean there is nothing to upload: painting one map of a
   * set leaves the others alone.
   */
  const layerTexture = (
    name: TextureSetLayerName,
    layer: TextureLayer | null,
    color = false
  ): THREE.DataTexture => {
    const image = layer?.imageData
    const previous = textures.get(name)
    if (image && previous?.image.width === image.width && previous.image.height === image.height) {
      if (previous.image.data !== image.data) {
        previous.image.data = image.data
        previous.needsUpdate = true
      }
      return previous
    }
    previous?.dispose()
    if (!image) {
      textures.delete(name)
      return blank
    }
    const texture = imageTexture(image, color)
    textures.set(name, texture)
    return texture
  }

  function update(nextInput: TextureSetInput): void {
    if (disposed) return
    const getLayer = (name: TextureSetLayerName) => nextInput[name] ?? null
    const colorLayer = getLayer('color')
    const colorUnlitLayer = getLayer('color_unlit')
    const baseColorLayer = colorLayer ?? colorUnlitLayer
    const normalLayer = getLayer('normal')
    const heightLayer = heightmapEnabled ? getLayer('heightmap') : null
    const packedLayer = getLayer('mer')
    const packedSubsurfaceLayer = getLayer('mers')
    const dimensions = layerSize(
      baseColorLayer?.imageData
        ? baseColorLayer
        : normalLayer?.imageData
          ? normalLayer
          : heightLayer
    )
    const aspect = dimensions.width / Math.max(1, dimensions.height)
    const segments = displacementSegments(dimensions.width, dimensions.height, maxSegments)
    const nextGeometryKey = `${aspect}:${segments.x}:${segments.y}`
    const hadGeometry = Boolean(geometry)
    if (!geometry || geometryKey !== nextGeometryKey) {
      geometry?.dispose()
      geometry = new THREE.BoxGeometry(aspect, 1, boxThickness, segments.x, segments.y, 1)
      geometryKey = nextGeometryKey
      if (mesh) mesh.geometry = geometry
      if (hadGeometry) {
        controls.update()
      } else {
        camera.position.z = Math.max(camera.position.z, aspect * 0.85 + 1.6)
      }
    }

    const textureUniforms: Record<string, THREE.IUniform> = {
      colorMap: { value: layerTexture('color', colorLayer, true) },
      colorUnlitMap: { value: layerTexture('color_unlit', colorUnlitLayer, true) },
      normalMap: { value: layerTexture('normal', normalLayer) },
      heightMap: { value: layerTexture('heightmap', heightLayer) },
      merMap: { value: layerTexture('mer', packedLayer) },
      mersMap: { value: layerTexture('mers', packedSubsurfaceLayer) },
      metalnessMap: { value: layerTexture('metalness', getLayer('metalness')) },
      emissiveMap: { value: layerTexture('emissive', getLayer('emissive')) },
      roughnessMap: { value: layerTexture('roughness', getLayer('roughness')) },
      colorUniform: {
        value: new THREE.Vector4(...decodeUniform(colorLayer?.uniform, [1, 1, 1, 1]))
      },
      colorUnlitUniform: {
        value: new THREE.Vector4(...decodeUniform(colorUnlitLayer?.uniform, [1, 1, 1, 1]))
      },
      normalUniform: {
        value: new THREE.Vector4(
          ...decodeUniform(normalLayer?.uniform, [
            0.5,
            0.5,
            1,
            normalLayer?.uniform == null ? 0 : 1
          ])
        )
      },
      heightUniform: {
        value: decodeUniform(heightLayer?.uniform, [0.5, 0.5, 0.5, 1], { singleChannel: true })[0]
      },
      heightTexel: {
        value: new THREE.Vector2(
          1 / Math.max(1, dimensions.width),
          1 / Math.max(1, dimensions.height)
        )
      },
      merUniform: {
        value: new THREE.Vector4(...decodeUniform(packedLayer?.uniform, [0, 0, 1, 1]))
      },
      mersUniform: {
        value: new THREE.Vector4(...decodeUniform(packedSubsurfaceLayer?.uniform, [0, 0, 1, 0]))
      },
      metalnessUniform: {
        value: new THREE.Vector4(
          ...decodeUniform(getLayer('metalness')?.uniform, [0, 0, 0, 1], { singleChannel: true })
        )
      },
      emissiveUniform: {
        value: new THREE.Vector4(
          ...decodeUniform(getLayer('emissive')?.uniform, [0, 0, 0, 1], { singleChannel: true })
        )
      },
      roughnessUniform: {
        value: new THREE.Vector4(
          ...decodeUniform(getLayer('roughness')?.uniform, [1, 1, 1, 1], { singleChannel: true })
        )
      },
      hasColorMap: { value: colorLayer?.imageData ? 1 : 0 },
      hasColorUnlitMap: { value: colorUnlitLayer?.imageData ? 1 : 0 },
      isUnlitColor: { value: !colorLayer && colorUnlitLayer ? 1 : 0 },
      hasNormalMap: { value: normalLayer?.imageData ? 1 : 0 },
      hasHeightMap: { value: heightLayer?.imageData ? 1 : 0 },
      hasMerMap: { value: packedLayer?.imageData ? 1 : 0 },
      hasMersMap: { value: packedSubsurfaceLayer?.imageData ? 1 : 0 },
      hasMerLayer: { value: packedLayer ? 1 : 0 },
      hasMersLayer: { value: packedSubsurfaceLayer ? 1 : 0 },
      hasMetalnessMap: { value: getLayer('metalness')?.imageData ? 1 : 0 },
      hasEmissiveMap: { value: getLayer('emissive')?.imageData ? 1 : 0 },
      hasRoughnessMap: { value: getLayer('roughness')?.imageData ? 1 : 0 },
      heightScale: { value: heightScale },
      lightIntensity: { value: lightIntensity }
    }
    if (!material || !mesh || !edgeMaterial) {
      material = new THREE.ShaderMaterial({
        vertexShader,
        fragmentShader,
        uniforms: textureUniforms,
        transparent: true,
        side: THREE.DoubleSide
      })
      edgeMaterial = new THREE.MeshStandardMaterial({
        color: 0x8a8a8a,
        roughness: 0.9,
        metalness: 0.02
      })
      mesh = new THREE.Mesh(geometry, [
        edgeMaterial,
        edgeMaterial,
        edgeMaterial,
        edgeMaterial,
        material,
        edgeMaterial
      ])
      scene.add(mesh)
      scene.add(new THREE.HemisphereLight(0xffffff, 0x505050, 2.2))
      const keyLight = new THREE.DirectionalLight(0xffffff, 1.9)
      keyLight.position.set(-2, 3, 4)
      scene.add(keyLight)
      const fillLight = new THREE.DirectionalLight(0xbfd7ff, 0.7)
      fillLight.position.set(2, 0.5, 2)
      scene.add(fillLight)
    } else {
      for (const [name, uniform] of Object.entries(textureUniforms)) {
        const current = material.uniforms[name]
        if (current?.value instanceof THREE.Vector4 && uniform.value instanceof THREE.Vector4)
          current.value.copy(uniform.value)
        else if (current?.value instanceof THREE.Vector2 && uniform.value instanceof THREE.Vector2)
          current.value.copy(uniform.value)
        else if (current) current.value = uniform.value
        else material.uniforms[name] = uniform
      }
    }
  }

  function resize(): void {
    if (disposed) return
    const width = Math.max(1, canvas.clientWidth || canvas.width || 1)
    const height = Math.max(1, canvas.clientHeight || canvas.height || 1)
    renderer.setSize(width, height, false)
    camera.aspect = width / height
    camera.updateProjectionMatrix()
  }

  function render(): void {
    if (!disposed) renderer.render(scene, camera)
  }

  function setLighting(intensity: number): void {
    lightIntensity = Math.max(0.05, Math.min(3, Number.isFinite(intensity) ? intensity : 1.35))
    if (material?.uniforms.lightIntensity) material.uniforms.lightIntensity.value = lightIntensity
  }

  function dispose(): void {
    if (disposed) return
    disposed = true
    controls.dispose()
    geometry?.dispose()
    material?.dispose()
    edgeMaterial?.dispose()
    disposeTextures()
    scene.clear()
    renderer.dispose()
  }

  resize()
  return {
    update,
    setLighting,
    resize,
    render,
    dispose,
    renderer,
    camera,
    controls
  }
}
