import type * as Three from 'three'
import {
  BLOCK_TEXTURE_TILE,
  TINT_COLORS,
  TINT_KINDS,
  type BlockTexels,
  type TintKind
} from './blockTextures'

const TILE_SIZE = BLOCK_TEXTURE_TILE
const DEFAULT_LAYERS = 256
const MAX_LAYERS = 2048
/** Layers allocated before the first growth (1 MiB of 64×64 tiles). */
const INITIAL_LAYERS = 64
const TABLE_WIDTH = 256
const TABLE_HEIGHT = 16
const MAX_MATERIALS = TABLE_WIDTH * TABLE_HEIGHT
const TILE_BYTES = TILE_SIZE * TILE_SIZE * 4
const ALPHA_MODES = { opaque: 0, alpha_test: 1, blend: 2 } as const

export type VoxelAtlas = ReturnType<typeof createVoxelAtlas>

/**
 * Texture array plus a material table shared by every region mesh.
 *
 * Geometry stores a stable material id per vertex (`textureSlot`). The table
 * maps that id to an atlas layer and a tint, so textures that finish loading
 * later update every region without touching vertex buffers.
 */
export function createVoxelAtlas(three: typeof import('three'), supportedLayers = DEFAULT_LAYERS) {
  const layers = Math.max(
    1,
    Math.min(
      Number.isFinite(supportedLayers) ? Math.floor(supportedLayers) : DEFAULT_LAYERS,
      MAX_LAYERS
    )
  )
  // The array starts small and doubles as tiles arrive, so a world pays
  // for the textures it uses instead of the GPU's layer limit.
  let capacity = Math.min(layers, INITIAL_LAYERS)
  let pixels = new Uint8Array(TILE_BYTES * capacity)
  /** A full upload is pending; per-layer updates would upload only those layers. */
  let fullUpload = false
  function arrayTexture(data: Uint8Array, depth: number) {
    const created = new three.DataArrayTexture(data, TILE_SIZE, TILE_SIZE, depth)
    created.colorSpace = three.SRGBColorSpace
    created.magFilter = three.NearestFilter
    created.minFilter = three.NearestMipmapLinearFilter
    created.generateMipmaps = true
    created.anisotropy = 4
    created.onUpdate = () => {
      if (created === texture) fullUpload = false
    }
    return created
  }
  let texture = arrayTexture(pixels, capacity)
  const atlasUniform = { value: texture }
  const tableData = new Uint8Array(MAX_MATERIALS * 4)
  const table = new three.DataTexture(
    tableData,
    TABLE_WIDTH,
    TABLE_HEIGHT,
    three.RGBAFormat,
    three.UnsignedByteType
  )
  table.magFilter = three.NearestFilter
  table.minFilter = three.NearestFilter
  table.generateMipmaps = false
  table.needsUpdate = true
  // Untextured fallback RGB per material, read by the terrain shader. Unset
  // entries, including the shared overflow material 0, stay the mesher's
  // neutral gray (`fallback_color` default) instead of black.
  const NEUTRAL_GRAY = 0x80
  const colorData = new Uint8Array(MAX_MATERIALS * 4).fill(NEUTRAL_GRAY)
  const colorTable = new three.DataTexture(
    colorData,
    TABLE_WIDTH,
    TABLE_HEIGHT,
    three.RGBAFormat,
    three.UnsignedByteType
  )
  colorTable.magFilter = three.NearestFilter
  colorTable.minFilter = three.NearestFilter
  colorTable.generateMipmaps = false
  colorTable.needsUpdate = true
  /** GPU inputs the terrain renderer binds itself; `atlas` changes when the array grows. */
  const textures = { atlas: texture, materialTable: table, colorTable }
  let colorsDirty = false
  const slots = new Map<string, number>()
  const materialIds = new Map<string, number>()
  const resolved = new Set<number>()
  let nextSlot = 0
  let nextMaterial = 1
  let tableDirty = false
  let atlasDirty = false
  let pendingAtlasLayers = 0
  let lastAtlasUpload = 0
  /** Layers below this index are uploaded; table entries wait for theirs. */
  let uploadedLayers = 0
  /** `[material id, slot]` entries whose atlas layer has not been uploaded yet. */
  let heldEntries: Array<[id: number, slot: number]> = []
  const ATLAS_MIPMAP_THROTTLE_MS = 250

  const fog = {
    fogColor: { value: new three.Color(0x9fb6d0) },
    fogNear: { value: 200 },
    fogFar: { value: 600 }
  }
  const tints = TINT_KINDS.map(kind => new three.Vector3(...TINT_COLORS[kind]))

  // Model geometry (special blocks); terrain draws through `voxelTerrain.ts`
  // with the same table, atlas and lighting.
  const vertexShader = /* glsl */ `
    attribute float textureSlot;
    attribute float modelUv;
    varying vec2 vVoxelUv;
    varying float vMaterial;
    varying vec4 vColor;
    varying vec3 vNormal;
    varying float vFogDepth;
    varying float vModelUv;
    void main() {
      vMaterial = textureSlot;
      vVoxelUv = uv / 16.0;
      vModelUv = modelUv;
      vColor = color;
      vNormal = normal;
      vec4 localPosition = vec4(position, 1.0);
      #ifdef USE_INSTANCING
        // Model orientation and scale are baked once; instances only translate.
        localPosition = instanceMatrix * localPosition;
      #endif
      vec4 mvPosition = modelViewMatrix * localPosition;
      vFogDepth = -mvPosition.z;
      gl_Position = projectionMatrix * mvPosition;
    }
  `
  const fragmentShader = /* glsl */ `
    precision highp sampler2DArray;
    uniform sampler2DArray atlas;
    uniform sampler2D materialTable;
    uniform float translucent;
    uniform vec3 tints[${TINT_KINDS.length}];
    uniform vec3 fogColor;
    uniform float fogNear;
    uniform float fogFar;
    varying vec2 vVoxelUv;
    varying float vMaterial;
    varying vec4 vColor;
    varying vec3 vNormal;
    varying float vFogDepth;
    varying float vModelUv;
    void main() {
      vec4 surface = vec4(vColor.rgb, 1.0);
      int alphaMode = 1;
      int material = int(vMaterial + 0.5);
      if (material > 0) {
        vec4 entry = texelFetch(materialTable, ivec2(material % ${TABLE_WIDTH}, material / ${TABLE_WIDTH}), 0);
        float slot = floor(entry.r * 255.0 + 0.5) + floor(entry.g * 255.0 + 0.5) * 256.0;
        if (slot > 0.5) {
          // Repeat each block texture across merged quads. Gradients come from
          // the unwrapped coordinates so tile seams keep the right mip level.
          vec2 tiled = vModelUv > 0.5
            ? clamp(vVoxelUv, vec2(0.00001), vec2(0.99999))
            : fract(vVoxelUv + vec2(0.00001));
          surface = textureGrad(atlas, vec3(tiled.x, 1.0 - tiled.y, slot - 1.0), dFdx(vVoxelUv) * vec2(1.0, -1.0), dFdy(vVoxelUv) * vec2(1.0, -1.0));
          int tint = int(floor(entry.b * 255.0 + 0.5));
          if (tint > 0) surface.rgb *= tints[tint];
          alphaMode = int(floor(entry.a * 255.0 + 0.5));
        }
      }
      if (alphaMode == 0) surface.a = 1.0;
      if (surface.a < (alphaMode == 2 ? 0.001 : 0.3)) discard;
      vec3 n = normalize(vNormal);
      // Minecraft-style directional shading: top, sides, bottom.
      float shade = n.y > 0.5 ? 1.0 : n.y < -0.5 ? 0.5 : abs(n.z) > 0.5 ? 0.82 : 0.66;
      float ambient = 0.42 + 0.58 * vColor.a;
      vec3 lit = surface.rgb * shade * ambient;
      float fogAmount = smoothstep(fogNear, fogFar, vFogDepth);
      float alpha = translucent > 0.5 ? (vModelUv > 0.5 ? surface.a : max(surface.a, 0.55) * 0.78) : 1.0;
      gl_FragColor = vec4(mix(lit, fogColor, fogAmount), alpha);
      #include <colorspace_fragment>
    }
  `
  function makeMaterial(isTranslucent: boolean) {
    return new three.ShaderMaterial({
      uniforms: {
        atlas: atlasUniform,
        materialTable: { value: table },
        translucent: { value: isTranslucent ? 1 : 0 },
        tints: { value: tints },
        ...fog
      },
      vertexShader,
      fragmentShader,
      transparent: isTranslucent,
      depthWrite: !isTranslucent,
      vertexColors: true,
      side: three.FrontSide
    })
  }
  const materials: [Three.ShaderMaterial, Three.ShaderMaterial] = [
    makeMaterial(false),
    makeMaterial(true)
  ]

  /** Copy decoded texels into the next layer; tiles of another size resample nearest. */
  function addImage(key: string, texels: BlockTexels): number {
    const existing = slots.get(key)
    if (existing !== undefined) return existing
    if (nextSlot >= capacity && !grow()) return -1
    const offset = nextSlot * TILE_BYTES
    if (texels.size === TILE_SIZE) pixels.set(texels.pixels, offset)
    else resample(texels, offset)
    const slot = nextSlot++
    slots.set(key, slot)
    if (!fullUpload) texture.addLayerUpdate(slot)
    atlasDirty = true
    pendingAtlasLayers++
    return slot
  }

  function resample({ pixels: source, size }: BlockTexels, offset: number) {
    let target = offset
    for (let y = 0; y < TILE_SIZE; y++) {
      const row = (((2 * y + 1) * size) / (2 * TILE_SIZE)) | 0
      for (let x = 0; x < TILE_SIZE; x++, target += 4) {
        const at = (row * size + ((((2 * x + 1) * size) / (2 * TILE_SIZE)) | 0)) * 4
        pixels[target] = source[at]!
        pixels[target + 1] = source[at + 1]!
        pixels[target + 2] = source[at + 2]!
        pixels[target + 3] = source[at + 3]!
      }
    }
  }

  /** Double the layer count (up to the GPU limit), keeping every tile. */
  function grow(): boolean {
    if (capacity >= layers) return false
    capacity = Math.min(layers, capacity * 2)
    const grown = new Uint8Array(TILE_BYTES * capacity)
    grown.set(pixels)
    pixels = grown
    const previous = texture
    texture = arrayTexture(pixels, capacity)
    atlasUniform.value = texture
    textures.atlas = texture
    previous.dispose()
    // The new texture uploads whole; growth is rare enough not to throttle.
    fullUpload = true
    texture.needsUpdate = true
    return true
  }

  /** Stable id for a block face, assigned before its texture is available. */
  function material(key: string): number {
    const existing = materialIds.get(key)
    if (existing !== undefined) return existing
    if (nextMaterial >= MAX_MATERIALS) return 0
    const id = nextMaterial++
    materialIds.set(key, id)
    return id
  }

  function isResolved(id: number): boolean {
    return resolved.has(id)
  }

  /** Bind a loaded image to a material id. Every region updates at once. */
  function resolveMaterial(
    id: number,
    imageKey: string,
    texels: BlockTexels,
    tint: TintKind,
    alphaMode: 'opaque' | 'alpha_test' | 'blend' = 'alpha_test'
  ) {
    if (id <= 0 || id >= MAX_MATERIALS || resolved.has(id)) return
    const slot = addImage(imageKey, texels)
    resolved.add(id)
    if (slot < 0) return
    const offset = id * 4
    // Tint and alpha mode stay inert until the slot is written: the shader
    // treats slot 0 as untextured and draws the fallback color.
    tableData[offset + 2] = Math.max(0, TINT_KINDS.indexOf(tint))
    tableData[offset + 3] = ALPHA_MODES[alphaMode]
    if (slot < uploadedLayers) writeSlot(id, slot)
    else heldEntries.push([id, slot])
  }

  function writeSlot(id: number, slot: number) {
    const encoded = slot + 1
    const offset = id * 4
    tableData[offset] = encoded & 0xff
    tableData[offset + 1] = (encoded >>> 8) & 0xff
    tableDirty = true
  }

  /** Untextured color for packed terrain, shown until (or unless) a texture resolves. */
  function setFallbackColor(id: number, rgb: number) {
    if (id <= 0 || id >= MAX_MATERIALS) return
    const offset = id * 4
    const r = (rgb >> 16) & 0xff,
      g = (rgb >> 8) & 0xff,
      b = rgb & 0xff
    if (colorData[offset] === r && colorData[offset + 1] === g && colorData[offset + 2] === b)
      return
    colorData[offset] = r
    colorData[offset + 1] = g
    colorData[offset + 2] = b
    colorsDirty = true
  }

  /** Mark a material as permanently untextured (fallback color). */
  function markMissing(id: number) {
    resolved.add(id)
  }

  /**
   * Commit pending table and atlas changes to Three.js.
   * Returns `true` when new atlas tiles were deferred to avoid regenerating
   * the full texture-array mipmap chain on every streaming frame.
   */
  function flush(now = performance.now()): boolean {
    if (colorsDirty) {
      colorsDirty = false
      colorTable.needsUpdate = true
    }
    let deferred = false
    if (atlasDirty) {
      if (
        lastAtlasUpload === 0 ||
        pendingAtlasLayers >= 16 ||
        now - lastAtlasUpload >= ATLAS_MIPMAP_THROTTLE_MS
      ) {
        atlasDirty = false
        pendingAtlasLayers = 0
        lastAtlasUpload = now
        texture.needsUpdate = true
        uploadedLayers = nextSlot
        // Point materials at their layers only once those layers upload, so
        // they never sample an empty or stale layer.
        for (const [id, slot] of heldEntries) writeSlot(id, slot)
        heldEntries = []
      } else deferred = true
    }
    if (tableDirty) {
      tableDirty = false
      table.needsUpdate = true
    }
    return deferred
  }

  function setFog(color: number, near: number, far: number) {
    fog.fogColor.value.setHex(color)
    fog.fogNear.value = near
    fog.fogFar.value = far
  }

  function dispose() {
    for (const entry of materials) entry.dispose()
    texture.dispose()
    table.dispose()
    colorTable.dispose()
    slots.clear()
    materialIds.clear()
    resolved.clear()
  }

  function clear() {
    slots.clear()
    materialIds.clear()
    resolved.clear()
    nextSlot = 0
    nextMaterial = 1
    tableData.fill(0)
    tableDirty = true
    colorData.fill(NEUTRAL_GRAY)
    colorsDirty = true
    atlasDirty = false
    pendingAtlasLayers = 0
    lastAtlasUpload = 0
    uploadedLayers = 0
    heldEntries = []
  }

  return {
    materials,
    /** GPU inputs the terrain renderer binds itself. */
    textures,
    fog,
    tints,
    material,
    isResolved,
    resolveMaterial,
    setFallbackColor,
    markMissing,
    flush,
    setFog,
    clear,
    dispose
  }
}
