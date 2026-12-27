import type * as Three from 'three'
import { glslFaceUv } from '~/features/shared/blockUv'
import { VOXEL_QUAD_WORDS } from '@salpland/ide-runtime/protocol'
import { TINT_KINDS } from './blockTextures'
import { ARENA_ROW_QUADS, createTerrainArena, type ArenaRange } from './terrainArena'
import {
  ALL_FACES_CONNECTED,
  buildSectionGrid,
  walkVisibleSections,
  type SectionGrid
} from './terrainVisibility'
import type { VoxelAtlas } from './voxelAtlas'

/** Block size of a world render section, for occlusion culling. */
export const SECTION_SIZE = [64, 32, 64] as const

export type TerrainSectionInput = {
  /** Block-space origin; quad positions are sixteenths relative to it. */
  origin: { x: number; y: number; z: number }
  /** Quad records with materials, ordered solid, cutout, blended. */
  quads: Uint32Array
  /** Strictly opaque quads drawn without alpha discard (Early-Z / HSR). */
  solid: number
  /** Alpha-test cutout quads (leaves, plants, partial shapes). */
  cutout: number
  /** World-space bounds `[minX, minY, minZ, maxX, maxY, maxZ]` in blocks. */
  bounds: readonly [number, number, number, number, number, number]
  /** Grid cell and face connectivity of a world section, for occlusion culling. */
  cell?: { x: number; y: number; z: number; visibility: number }
  /** Distant coarse terrain: cutout quads fill transparent texels with fallback color. */
  far?: boolean
}

type TerrainStats = {
  sections: number
  drawn: number
  culled: number
  quads: number
  drawCalls: number
}

/** A section fading in or out since `start` (`performance.now()` ms). */
type Fade = { start: number; out: boolean }

type Section = {
  key: string
  origin: [number, number, number]
  far: boolean
  fade: Fade | null
  range: ArenaRange | null
  solid: number
  cutout: number
  blended: number
  bounds: Float64Array
  cell: [number, number, number] | null
  visibility: number
}

type DrawBucket = { firsts: Int32Array; counts: Int32Array; length: number }
type PageBuckets = { solid: DrawBucket; cutout: DrawBucket }
type BlendedRun = { page: number; bucket: DrawBucket }

const TABLE_WIDTH = 256
/** Section origins per texture row; a quad's record names its section slot. */
const ORIGIN_ROW = 256
/** Slots fit the 16 spare bits of a quad record's last word. */
const MAX_SECTIONS = 1 << 16
/**
 * How long a section takes to fade in or out. A level change cross-fades the
 * old mesh into the new one instead of swapping them in one frame.
 */
const TERRAIN_FADE_MS = 320
/** Fade start times keep the 29 bits above the origin's flags (about six days). */
const FADE_CLOCK_MASK = 0x1fffffff

const VERTEX_SOURCE = /* glsl */ `#version 300 es
precision highp float;
precision highp int;
precision highp usampler2D;
precision highp isampler2D;
uniform usampler2D uQuads;
uniform isampler2D uOrigins;
uniform mat4 uView;
uniform mat4 uProjection;
// Camera position split into whole blocks and the rest, so origins far from
// zero subtract exactly.
uniform ivec3 uCameraBlock;
uniform vec3 uCameraFraction;
// performance.now() in whole ms, wrapped to the 29 bits fades store.
uniform int uFadeNow;
out vec2 vVoxelUv;
flat out int vMaterial;
out float vLight;
flat out vec3 vNormal;
flat out int vFar;
flat out int vFade;
flat out float vFadeProgress;
out float vFogDepth;

vec3 faceNormal(int face) {
  if (face == 0) return vec3(-1.0, 0.0, 0.0);
  if (face == 1) return vec3(1.0, 0.0, 0.0);
  if (face == 2) return vec3(0.0, -1.0, 0.0);
  if (face == 4) return vec3(0.0, 0.0, -1.0);
  if (face == 5) return vec3(0.0, 0.0, 1.0);
  return vec3(0.0, 1.0, 0.0);
}
${glslFaceUv()}
int signed16(uint value) {
  int bits = int(value & 0xffffu);
  return bits >= 32768 ? bits - 65536 : bits;
}

void main() {
  // Indexed: vertex 4q + k is corner k of quad q; the shared index buffer
  // draws corners 0-1-2, 0-2-3, so each corner is shaded once.
  int quad = gl_VertexID >> 2;
  int k = gl_VertexID & 3;
  // Rows are powers of two wide: shifts and masks, never integer division.
  uvec4 record = texelFetch(uQuads, ivec2(quad & ${ARENA_ROW_QUADS - 1}, quad >> ${Math.log2(ARENA_ROW_QUADS)}), 0);
  int kind = int(record.w & 0xffu);
  int lights = int((record.w >> 8u) & 0xffu);
  vMaterial = int(record.y >> 16u);
  vec3 p;
  int textureFace;
  int normalFace;
  int light;
  if (kind >= 8) {
    // Crossed plant quad (Rust \`cross_quads\`): corners a, b, b + up, a + up.
    vec3 base = vec3(float(signed16(record.x)), float(signed16(record.x >> 16u)), float(signed16(record.y)));
    int part = kind - 8;
    vec2 a = part == 0 ? vec2(0.0) : part == 1 ? vec2(16.0) : part == 2 ? vec2(0.0, 16.0) : vec2(16.0, 0.0);
    vec2 b = vec2(16.0) - a;
    vec2 corner = (k == 0 || k == 3) ? a : b;
    p = base + vec3(corner.x, k >= 2 ? 16.0 : 0.0, corner.y);
    textureFace = 4;
    normalFace = 3;
    light = 3;
  } else {
    // Rectangle (Rust \`QuadRect\`): A(u0,v0) B(u1,v0) C(u1,v1) D(u0,v1), wound
    // counter-clockwise from outside and split along the brighter diagonal.
    float plane = float(signed16(record.x));
    float u0 = float(signed16(record.x >> 16u));
    float v0 = float(signed16(record.y));
    float u1 = u0 + float(record.z & 0xffffu);
    float v1 = v0 + float(record.z >> 16u);
    int first = (lights & 3) + ((lights >> 4) & 3) > ((lights >> 2) & 3) + (lights >> 6) ? 1 : 0;
    bool keep = kind == 1 || kind == 2 || kind == 5;
    int corner = (first + k) & 3;
    bool side = corner == 1 || corner == 2;
    bool far = corner >= 2;
    float u = (keep ? side : far) ? u1 : u0;
    float v = (keep ? far : side) ? v1 : v0;
    light = (lights >> (keep ? corner * 2 : (8 - corner * 2) & 7)) & 3;
    if (kind < 2) p = vec3(plane, u, v);
    else if (kind < 4) p = vec3(u, plane, v);
    else p = vec3(u, v, plane);
    textureFace = kind;
    normalFace = kind;
  }
  vVoxelUv = faceUv(textureFace, p) / 16.0;
  vLight = float(light) / 3.0;
  vNormal = faceNormal(normalFace);
  // Origins are camera-relative, so far-away worlds keep float precision.
  // The w lane carries the per-section distant flag, so distant cutouts need no
  // duplicate material ids, and the section's fade.
  int slot = int(record.w >> 16u);
  ivec4 originRecord = texelFetch(uOrigins, ivec2(slot & ${ORIGIN_ROW - 1}, slot >> ${Math.log2(ORIGIN_ROW)}), 0);
  // Bit 0: distant; bits 1..: fade state (see \`writeOrigin\`).
  vFar = originRecord.w & 1;
  vFade = (originRecord.w >> 1) & 3;
  // Fades store their start time, so progress needs no per-frame uploads.
  int elapsed = (uFadeNow - ((originRecord.w >> 3) & ${FADE_CLOCK_MASK})) & ${FADE_CLOCK_MASK};
  vFadeProgress = min(1.0, float(elapsed) / ${TERRAIN_FADE_MS.toFixed(1)});
  vec3 relative = vec3(originRecord.xyz - uCameraBlock) - uCameraFraction;
  vec4 view = uView * vec4(relative + p / 16.0, 1.0);
  vFogDepth = -view.z;
  gl_Position = uProjection * view;
}
`

function fragmentSource(solidPass: boolean) {
  return /* glsl */ `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2DArray;
uniform sampler2DArray uAtlas;
uniform sampler2D uMaterialTable;
// Untextured color per material: until a texture loads, and behind the
// see-through texels of distant cut-out blocks. Read per fragment only then,
// which keeps the vertex shader to one texture fetch.
uniform sampler2D uColorTable;
${solidPass ? '' : 'uniform float uTranslucent;'}
uniform float uSrgbOutput;
uniform vec3 uTints[${TINT_KINDS.length}];
uniform vec3 uFogColor;
uniform float uFogNear;
uniform float uFogFar;
in vec2 vVoxelUv;
flat in int vMaterial;
in float vLight;
flat in vec3 vNormal;
flat in int vFar;
flat in int vFade;
flat in float vFadeProgress;
in float vFogDepth;
out vec4 fragColor;

vec3 linearToSrgb(vec3 color) {
  return mix(color * 12.92, pow(color, vec3(0.41666)) * 1.055 - vec3(0.055), vec3(greaterThan(color, vec3(0.0031308))));
}

vec3 fallbackColor() {
  return texelFetch(uColorTable, ivec2(vMaterial & ${TABLE_WIDTH - 1}, vMaterial >> ${Math.log2(TABLE_WIDTH)}), 0).rgb;
}

void main() {
${
  solidPass
    ? ''
    : `  if (vFade != 0) {
    // Dithered cross-fade: a section fading in keeps the pixels whose noise
    // lies below its progress, one fading out exactly the others, so a level
    // change never shows a hole or a double surface.
    float noise = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
    if (((vFade & 2) != 0) == (noise < vFadeProgress)) discard;
  }`
}
  vec4 surface = vec4(0.0);
  bool textured = false;
${solidPass ? '' : '  int alphaMode = 1;'}
  if (vMaterial > 0) {
    vec4 entry = texelFetch(uMaterialTable, ivec2(vMaterial & ${TABLE_WIDTH - 1}, vMaterial >> ${Math.log2(TABLE_WIDTH)}), 0);
    float slot = floor(entry.r * 255.0 + 0.5) + floor(entry.g * 255.0 + 0.5) * 256.0;
    if (slot > 0.5) {
      // Repeat each block texture across merged quads. Gradients come from
      // the unwrapped coordinates so tile seams keep the right mip level.
      vec2 tiled = fract(vVoxelUv + vec2(0.00001));
      textured = true;
      surface = textureGrad(uAtlas, vec3(tiled.x, 1.0 - tiled.y, slot - 1.0), dFdx(vVoxelUv) * vec2(1.0, -1.0), dFdy(vVoxelUv) * vec2(1.0, -1.0));
      int tint = int(floor(entry.b * 255.0 + 0.5));
      if (tint > 0) surface.rgb *= uTints[tint];
${solidPass ? '' : '      alphaMode = int(floor(entry.a * 255.0 + 0.5));'}
    }
  }
  if (!textured) surface = vec4(fallbackColor(), 1.0);
${
  solidPass
    ? '  else if (surface.a < 0.99) surface.rgb = mix(fallbackColor(), surface.rgb, surface.a);'
    : `  if (uTranslucent < 0.5) {
    if (vFar != 0) {
      // Distant cut-out blocks: solid, with gaps in the block's average color.
      surface = vec4(mix(fallbackColor(), surface.rgb, surface.a), 1.0);
    } else if (alphaMode == 0) {
      surface.a = 1.0;
    } else if (surface.a < 0.3) {
      discard;
    }
  } else if (surface.a < 0.001) {
    discard;
  }`
}
  vec3 n = vNormal;
  // Minecraft-style directional shading: top, sides, bottom.
  float shade = n.y > 0.5 ? 1.0 : n.y < -0.5 ? 0.5 : abs(n.z) > 0.5 ? 0.82 : 0.66;
  float ambient = 0.42 + 0.58 * vLight;
  vec3 lit = surface.rgb * shade * ambient;
  float fogAmount = smoothstep(uFogNear, uFogFar, vFogDepth);
  float alpha = ${solidPass ? '1.0' : 'uTranslucent > 0.5 ? max(surface.a, 0.55) * 0.78 : 1.0'};
  vec3 color = mix(lit, uFogColor, fogAmount);
  fragColor = vec4(uSrgbOutput > 0.5 ? linearToSrgb(color) : color, alpha);
}
`
}

function compile(gl: WebGL2RenderingContext, vertex: string, fragment: string): WebGLProgram {
  const program = gl.createProgram()!
  for (const [type, source] of [
    [gl.VERTEX_SHADER, vertex],
    [gl.FRAGMENT_SHADER, fragment]
  ] as const) {
    const shader = gl.createShader(type)!
    gl.shaderSource(shader, source)
    gl.compileShader(shader)
    gl.attachShader(program, shader)
    gl.deleteShader(shader)
  }
  gl.linkProgram(program)
  if (!gl.getProgramParameter(program, gl.LINK_STATUS) && !gl.isContextLost()) {
    const log = gl.getProgramInfoLog(program)
    gl.deleteProgram(program)
    throw new Error(`Terrain shader failed to link: ${log}`)
  }
  return program
}

/**
 * Terrain of every region in a handful of draw calls. Each section's quad
 * records (16 bytes per quad) live in one range of a shared integer texture
 * page; a shared index buffer draws four corners per quad, which the vertex
 * shader expands from the record, and it
 * finds the section's origin through the slot each record carries, so draws
 * need no per-section uniforms.
 * Installing a section is one texture upload, and each frame draws the
 * sections that survive frustum and occlusion culling with one multi-draw
 * per page. Two proxy meshes place the opaque and blended passes in the
 * scene's normal render order.
 */
export function createVoxelTerrain(
  three: typeof import('three'),
  renderer: Three.WebGLRenderer,
  atlas: VoxelAtlas
) {
  const gl = renderer.getContext() as WebGL2RenderingContext
  const multiDraw = gl.getExtension('WEBGL_multi_draw') as {
    multiDrawElementsWEBGL(
      mode: number,
      counts: Int32Array,
      countsOffset: number,
      type: number,
      offsets: Int32Array,
      offsetsOffset: number,
      drawCount: number
    ): void
  } | null
  function buildPassProgram(solidPass: boolean) {
    const program = compile(gl, VERTEX_SOURCE, fragmentSource(solidPass))
    const uniform = (name: string) => gl.getUniformLocation(program, name)
    return {
      program,
      locations: {
        quads: uniform('uQuads'),
        origins: uniform('uOrigins'),
        colorTable: uniform('uColorTable'),
        atlas: uniform('uAtlas'),
        materialTable: uniform('uMaterialTable'),
        view: uniform('uView'),
        projection: uniform('uProjection'),
        cameraBlock: uniform('uCameraBlock'),
        cameraFraction: uniform('uCameraFraction'),
        fadeNow: uniform('uFadeNow'),
        translucent: solidPass ? null : uniform('uTranslucent'),
        srgb: uniform('uSrgbOutput'),
        tints: uniform('uTints'),
        fogColor: uniform('uFogColor'),
        fogNear: uniform('uFogNear'),
        fogFar: uniform('uFogFar')
      }
    }
  }
  const solidPass = buildPassProgram(true)
  const alphaPass = buildPassProgram(false)
  const vao = gl.createVertexArray()
  // Quad corners 4q..4q+3 as two triangles, for the largest page; draws
  // start at a section's first quad, so vertex IDs name its records.
  const indexBuffer = gl.createBuffer()
  let indexQuads = 0

  function ensureIndices(quads: number) {
    if (quads <= indexQuads) return
    const indices = new Uint32Array(quads * 6)
    for (let quad = 0, at = 0; quad < quads; quad++, at += 6) {
      const corner = quad * 4
      indices[at] = corner
      indices[at + 1] = corner + 1
      indices[at + 2] = corner + 2
      indices[at + 3] = corner
      indices[at + 4] = corner + 2
      indices[at + 5] = corner + 3
    }
    // The element binding belongs to the bound VAO: bind ours, not Three's.
    const previousVao = gl.getParameter(gl.VERTEX_ARRAY_BINDING) as WebGLVertexArrayObject | null
    gl.bindVertexArray(vao)
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indexBuffer)
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW)
    gl.bindVertexArray(previousVao)
    indexQuads = quads
  }
  const units = Number(gl.getParameter(gl.MAX_COMBINED_TEXTURE_IMAGE_UNITS)) || 16
  const pageTextures: Array<WebGLTexture | null> = []
  const pageBuckets: PageBuckets[] = []
  const blendedRuns: BlendedRun[] = []
  let blendedRunCount = 0

  function createBucket(): DrawBucket {
    return { firsts: new Int32Array(32), counts: new Int32Array(32), length: 0 }
  }

  function pushDraw(bucket: DrawBucket, firstBytes: number, indexCount: number) {
    const at = bucket.length
    if (at >= bucket.firsts.length) {
      const nextSize = bucket.firsts.length * 2
      const nextFirsts = new Int32Array(nextSize)
      nextFirsts.set(bucket.firsts)
      bucket.firsts = nextFirsts
      const nextCounts = new Int32Array(nextSize)
      nextCounts.set(bucket.counts)
      bucket.counts = nextCounts
    }
    bucket.firsts[at] = firstBytes
    bucket.counts[at] = indexCount
    bucket.length = at + 1
  }

  const arena = createTerrainArena(
    (page, rows) => {
      pageTextures[page] = createIntegerTexture(gl.RGBA32UI, ARENA_ROW_QUADS, rows)
      pageBuckets[page] ??= {
        solid: createBucket(),
        cutout: createBucket()
      }
      ensureIndices(rows * ARENA_ROW_QUADS)
    },
    page => {
      const texture = pageTextures[page]
      if (texture) gl.deleteTexture(texture)
      pageTextures[page] = null
    }
  )
  // Block origin + distant flag (`.w`) of every section slot, read by the vertex shader.
  let originRows = 0
  let originData = new Int32Array(0)
  let originTexture: WebGLTexture | null = null

  function createIntegerTexture(format: number, width: number, rows: number): WebGLTexture {
    const texture = gl.createTexture()!
    bindForUpload(texture)
    gl.texStorage2D(gl.TEXTURE_2D, 1, format, width, rows)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    return texture
  }

  function resetUnpack() {
    gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, null)
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4)
    gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0)
    gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, 0)
    gl.pixelStorei(gl.UNPACK_SKIP_ROWS, 0)
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false)
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false)
  }

  /**
   * Store a slot's origin and its w word, growing the origin texture by
   * doublings. The w word holds the distant flag in bit 0, then a fading
   * bit, an outgoing bit and the fade's start time in whole milliseconds.
   */
  function writeOrigin(
    slot: number,
    origin: readonly [number, number, number],
    far: boolean,
    fade: Fade | null = null
  ) {
    const farFlag =
      (far ? 1 : 0) |
      (fade ? 2 | (fade.out ? 4 : 0) | ((Math.floor(fade.start) & FADE_CLOCK_MASK) << 3) : 0)
    if (slot >= originRows * ORIGIN_ROW) {
      let rows = Math.max(16, originRows)
      while (slot >= rows * ORIGIN_ROW) rows *= 2
      const data = new Int32Array(rows * ORIGIN_ROW * 4)
      data.set(originData)
      if (originTexture) gl.deleteTexture(originTexture)
      originTexture = createIntegerTexture(gl.RGBA32I, ORIGIN_ROW, rows)
      originRows = rows
      originData = data
      const offset = slot * 4
      originData[offset] = origin[0]
      originData[offset + 1] = origin[1]
      originData[offset + 2] = origin[2]
      originData[offset + 3] = farFlag
      resetUnpack()
      gl.texSubImage2D(
        gl.TEXTURE_2D,
        0,
        0,
        0,
        ORIGIN_ROW,
        rows,
        gl.RGBA_INTEGER,
        gl.INT,
        originData
      )
      return
    }
    const offset = slot * 4
    originData[offset] = origin[0]
    originData[offset + 1] = origin[1]
    originData[offset + 2] = origin[2]
    originData[offset + 3] = farFlag
    bindForUpload(originTexture!)
    resetUnpack()
    gl.texSubImage2D(
      gl.TEXTURE_2D,
      0,
      slot % ORIGIN_ROW,
      Math.floor(slot / ORIGIN_ROW),
      1,
      1,
      gl.RGBA_INTEGER,
      gl.INT,
      originData.subarray(offset, offset + 4)
    )
  }

  const sections: Section[] = []
  const freeIds: number[] = []
  /** Sections with a fade in progress. */
  const fading = new Set<number>()
  let fadedCount = 0
  const byKey = new Map<string, number>()
  let grid: SectionGrid | null = null
  let gridDirty = false
  const walk = { visited: new Uint8Array(0), queue: new Int32Array(0) }
  // Reusable scratch lists so `prepare()` allocates nothing while moving.
  const liveIdList: number[] = []
  const visible: number[] = []
  const otherIds: number[] = []
  let otherDistById = new Float64Array(64)
  let visibleDirty = true
  let visibleSolid = 0
  let visibleCutout = 0
  let visibleBlended = 0
  let lastFogFar = -1
  const lastViewProjection = new Float64Array(16)
  const stats: TerrainStats = {
    sections: 0,
    drawn: 0,
    culled: 0,
    quads: 0,
    drawCalls: 0
  }

  function bindForUpload(texture: WebGLTexture) {
    const unit = gl.TEXTURE0 + units - 1
    renderer.state.activeTexture(unit)
    renderer.state.bindTexture(gl.TEXTURE_2D, texture, unit)
  }

  function upload(range: ArenaRange, quads: Uint32Array) {
    bindForUpload(pageTextures[range.page]!)
    resetUnpack()
    // A range spans a partial first row, whole rows and a partial last row.
    let quad = range.start
    const end = range.start + range.count
    while (quad < end) {
      const column = quad % ARENA_ROW_QUADS
      const row = Math.floor(quad / ARENA_ROW_QUADS)
      const rows = column === 0 ? Math.floor((end - quad) / ARENA_ROW_QUADS) : 0
      const width = rows > 0 ? ARENA_ROW_QUADS : Math.min(ARENA_ROW_QUADS - column, end - quad)
      const height = Math.max(1, rows)
      const offset = (quad - range.start) * VOXEL_QUAD_WORDS
      gl.texSubImage2D(
        gl.TEXTURE_2D,
        0,
        column,
        row,
        width,
        height,
        gl.RGBA_INTEGER,
        gl.UNSIGNED_INT,
        quads.subarray(offset, offset + width * height * VOXEL_QUAD_WORDS)
      )
      quad += width * height
    }
  }

  /**
   * Insert or replace a section; empty quads keep only its occlusion cell.
   * With `fade`, a new section fades in and one it replaces fades out under
   * a temporary key, as a cross-fade; edits replace sections in place.
   */
  function set(key: string, input: TerrainSectionInput, options: { fade?: boolean } = {}) {
    if (options.fade) {
      const replaced = byKey.get(key)
      if (replaced !== undefined) fadeOut(replaced)
    }
    let id = byKey.get(key)
    let section = id === undefined ? undefined : sections[id]
    // A reused slot still holds its previous section's origin.
    const fresh = !section
    if (!section) {
      const slot = freeIds.pop() ?? sections.length
      if (slot >= MAX_SECTIONS) {
        console.warn('Terrain section limit reached; section skipped.')
        return
      }
      id = slot
      section = {
        key,
        origin: [0, 0, 0],
        far: false,
        fade: null,
        range: null,
        solid: 0,
        cutout: 0,
        blended: 0,
        bounds: new Float64Array(6),
        cell: null,
        visibility: ALL_FACES_CONNECTED
      }
      sections[id] = section
      byKey.set(key, id)
      if (options.fade) {
        section.fade = { start: performance.now(), out: false }
        fading.add(id)
      }
    }
    const slot = id!
    const count = input.quads.length / VOXEL_QUAD_WORDS
    const origin: [number, number, number] = [input.origin.x, input.origin.y, input.origin.z]
    const far = input.far === true
    if (
      fresh ||
      far !== section.far ||
      origin[0] !== section.origin[0] ||
      origin[1] !== section.origin[1] ||
      origin[2] !== section.origin[2] ||
      slot >= originRows * ORIGIN_ROW
    )
      writeOrigin(slot, origin, far, section.fade)
    // Each record names its section slot in the high half of its last word.
    const high = slot << 16
    const quads = input.quads
    for (let word = 3; word < quads.length; word += VOXEL_QUAD_WORDS)
      quads[word] = (quads[word]! & 0xffff) | high
    const previous = section.range
    // Allocate before releasing so the old range stays drawable until replaced.
    const range = count > 0 ? arena.allocate(count) : null
    if (range) upload(range, quads)
    if (previous) arena.release(previous)
    const cell = input.cell
      ? ([input.cell.x, input.cell.y, input.cell.z] as [number, number, number])
      : null
    if (
      section.cell?.[0] !== cell?.[0] ||
      section.cell?.[1] !== cell?.[1] ||
      section.cell?.[2] !== cell?.[2]
    )
      gridDirty = true
    section.origin = origin
    section.far = far
    section.range = range
    section.solid = input.solid
    section.cutout = input.cutout
    section.blended = count - input.solid - input.cutout
    section.bounds.set(input.bounds)
    section.cell = cell
    section.visibility = input.cell?.visibility ?? ALL_FACES_CONNECTED
    visibleDirty = true
  }

  /** Remove a section, or with `fade` let it fade out first. */
  function remove(key: string, options: { fade?: boolean } = {}) {
    const id = byKey.get(key)
    if (id === undefined) return
    if (options.fade) fadeOut(id)
    else removeId(id)
  }

  function removeId(id: number) {
    const section = sections[id]!
    if (section.range) arena.release(section.range)
    if (section.cell) gridDirty = true
    byKey.delete(section.key)
    fading.delete(id)
    sections[id] = undefined as unknown as Section
    freeIds.push(id)
    visibleDirty = true
  }

  /**
   * Keep drawing section `id` under a temporary key while it fades out, so
   * its key is free for a replacement. It leaves the occlusion grid, whose
   * cells belong to the sections that stay.
   */
  function fadeOut(id: number) {
    const section = sections[id]!
    if (!section.range) {
      removeId(id)
      return
    }
    byKey.delete(section.key)
    section.key = `${section.key}\u0000fading${fadedCount++}`
    byKey.set(section.key, id)
    if (section.cell) {
      section.cell = null
      gridDirty = true
    }
    section.visibility = ALL_FACES_CONNECTED
    section.fade = { start: performance.now(), out: true }
    writeOrigin(id, section.origin, section.far, section.fade)
    // Re-adding keeps `fading` in start order.
    fading.delete(id)
    fading.add(id)
    visibleDirty = true
  }

  /**
   * End finished fades. The shader derives progress from each start time, so
   * running fades cost nothing here; `fading` is in start order and all fades
   * last equally long, so the walk stops at the first one still running.
   */
  function advanceFades() {
    if (!fading.size) return
    const now = performance.now()
    for (const id of fading) {
      const section = sections[id]!
      const fade = section.fade!
      if (now - fade.start < TERRAIN_FADE_MS) break
      if (fade.out) removeId(id)
      else {
        fading.delete(id)
        section.fade = null
        writeOrigin(id, section.origin, section.far)
        visibleDirty = true
      }
    }
  }

  function clear() {
    for (const key of [...byKey.keys()]) remove(key)
  }

  function refreshLiveIds(): number[] {
    liveIdList.length = 0
    for (const id of byKey.values()) liveIdList.push(id)
    return liveIdList
  }

  const frustum = new three.Frustum()
  const viewProjection = new three.Matrix4()
  const box = new three.Box3()
  const position = new three.Vector3()

  function boxVisible(
    minX: number,
    minY: number,
    minZ: number,
    maxX: number,
    maxY: number,
    maxZ: number
  ) {
    box.min.set(minX, minY, minZ)
    box.max.set(maxX, maxY, maxZ)
    return frustum.intersectsBox(box)
  }

  /** Visible sections: occlusion walk over world sections, frustum for the rest. */
  function prepare(camera: Three.Camera) {
    camera.updateMatrixWorld()
    viewProjection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse)
    const elements = viewProjection.elements
    let moved = false
    for (let index = 0; index < 16; index++) {
      if (lastViewProjection[index] !== elements[index]) {
        moved = true
        lastViewProjection[index] = elements[index]!
      }
    }
    const fogFar = atlas.fog.fogFar.value
    if (fogFar !== lastFogFar) {
      lastFogFar = fogFar
      moved = true
    }
    if (!moved && !visibleDirty) return
    visibleDirty = false
    frustum.setFromProjectionMatrix(viewProjection)
    const ids = refreshLiveIds()
    if (gridDirty) {
      gridDirty = false
      grid = buildSectionGrid(ids, id => sections[id]!.cell)
    }
    camera.getWorldPosition(position)
    visible.length = 0
    if (grid) {
      const [w, h, d] = SECTION_SIZE
      walkVisibleSections(
        grid,
        [Math.floor(position.x / w), Math.floor(position.y / h), Math.floor(position.z / d)],
        id => sections[id]!.visibility,
        (x, y, z) => boxVisible(x * w, y * h, z * d, (x + 1) * w, (y + 1) * h, (z + 1) * d),
        id => {
          if (sections[id]!.range) visible.push(id)
        },
        walk
      )
    }
    // Sections without a grid cell (coarse levels, structures) use the frustum alone.
    if (otherDistById.length < sections.length)
      otherDistById = new Float64Array(Math.max(sections.length, otherDistById.length * 2))
    otherIds.length = 0
    const fogFarSq = fogFar > 0 ? fogFar * fogFar : Infinity
    let drawable = 0
    for (let index = 0; index < ids.length; index++) {
      const id = ids[index]!
      const section = sections[id]!
      if (!section.range) continue
      drawable++
      if (section.cell) continue
      const b = section.bounds
      if (section.far) {
        // Skip coarse sections completely hidden beyond the horizon fog.
        const nx = Math.max(b[0]! - position.x, 0, position.x - b[3]!)
        const ny = Math.max(b[1]! - position.y, 0, position.y - b[4]!)
        const nz = Math.max(b[2]! - position.z, 0, position.z - b[5]!)
        if (nx * nx + ny * ny + nz * nz > fogFarSq) continue
      }
      if (!boxVisible(b[0]!, b[1]!, b[2]!, b[3]!, b[4]!, b[5]!)) continue
      const dx = (b[0]! + b[3]!) / 2 - position.x
      const dy = (b[1]! + b[4]!) / 2 - position.y
      const dz = (b[2]! + b[5]!) / 2 - position.z
      otherDistById[id] = dx * dx + dy * dy + dz * dz
      otherIds.push(id)
    }
    otherIds.sort((a, b) => otherDistById[a]! - otherDistById[b]!)
    for (let index = 0; index < otherIds.length; index++) visible.push(otherIds[index]!)
    // Bucket visible sections by arena page and pass once, so `draw()` only
    // visits non-empty pages instead of scanning every section per page.
    for (let page = 0; page < pageBuckets.length; page++) {
      const buckets = pageBuckets[page]!
      buckets.solid.length = 0
      buckets.cutout.length = 0
    }
    blendedRunCount = 0
    visibleSolid = 0
    visibleCutout = 0
    visibleBlended = 0
    for (let index = 0; index < visible.length; index++) {
      const section = sections[visible[index]!]!
      const range = section.range!
      const buckets = pageBuckets[range.page]!
      if (section.fade && section.solid + section.cutout > 0) {
        // The opaque pass never discards; fading quads dither in the cut-out
        // pass, solid and cut-out ranges together.
        visibleCutout += section.solid + section.cutout
        pushDraw(buckets.cutout, range.start * 6 * 4, (section.solid + section.cutout) * 6)
        continue
      }
      if (section.solid > 0) {
        visibleSolid += section.solid
        pushDraw(buckets.solid, range.start * 6 * 4, section.solid * 6)
      }
      if (section.cutout > 0) {
        visibleCutout += section.cutout
        pushDraw(buckets.cutout, (range.start + section.solid) * 6 * 4, section.cutout * 6)
      }
    }
    // Blended sections draw farthest first, preserving order across arena pages
    // by grouping only contiguous same-page draws into each multi-draw run.
    let currentRun: BlendedRun | null = null
    for (let index = visible.length - 1; index >= 0; index--) {
      const section = sections[visible[index]!]!
      if (section.blended <= 0) continue
      const range = section.range!
      visibleBlended += section.blended
      if (!currentRun || currentRun.page !== range.page) {
        let run = blendedRuns[blendedRunCount]
        if (!run) {
          run = { page: range.page, bucket: createBucket() }
          blendedRuns.push(run)
        } else {
          run.page = range.page
          run.bucket.length = 0
        }
        blendedRunCount++
        currentRun = run
      }
      pushDraw(
        currentRun.bucket,
        (range.start + section.solid + section.cutout) * 6 * 4,
        section.blended * 6
      )
    }
    stats.sections = drawable
    stats.drawn = visible.length
    stats.culled = drawable - visible.length
    stats.quads = visibleSolid + visibleCutout + visibleBlended
  }

  const tints = new Float32Array(atlas.tints.length * 3)
  const viewMatrix = new three.Matrix4()
  const passMaterials = [
    new three.MeshBasicMaterial({ side: three.FrontSide }),
    new three.MeshBasicMaterial({ side: three.FrontSide, transparent: true, depthWrite: false })
  ] as const
  // Each pass counts its own draws; the opaque pass starts a frame's count.
  let drawCalls = 0

  function textureHandle(texture: Three.Texture): WebGLTexture {
    renderer.initTexture(texture)
    return (renderer.properties.get(texture) as { __webglTexture: WebGLTexture }).__webglTexture
  }

  function bindProgramUniforms(
    pass: typeof solidPass,
    camera: Three.Camera,
    translucent: boolean,
    atlasUnit: number,
    materialUnit: number,
    colorUnit: number,
    originsUnit: number,
    quadsUnit: number,
    srgb: number
  ) {
    renderer.state.useProgram(pass.program)
    const { locations } = pass
    gl.uniform1i(locations.atlas, atlasUnit)
    gl.uniform1i(locations.materialTable, materialUnit)
    gl.uniform1i(locations.colorTable, colorUnit)
    gl.uniform1i(locations.origins, originsUnit)
    gl.uniform1i(locations.quads, quadsUnit)
    gl.uniformMatrix4fv(locations.view, false, viewMatrix.elements)
    gl.uniformMatrix4fv(locations.projection, false, camera.projectionMatrix.elements)
    const cx = camera.matrixWorld.elements[12]!
    const cy = camera.matrixWorld.elements[13]!
    const cz = camera.matrixWorld.elements[14]!
    const bx = Math.floor(cx)
    const by = Math.floor(cy)
    const bz = Math.floor(cz)
    gl.uniform3i(locations.cameraBlock, bx, by, bz)
    gl.uniform3f(locations.cameraFraction, cx - bx, cy - by, cz - bz)
    gl.uniform1i(locations.fadeNow, Math.floor(performance.now()) & FADE_CLOCK_MASK)
    if (locations.translucent !== null) gl.uniform1f(locations.translucent, translucent ? 1 : 0)
    gl.uniform1f(locations.srgb, srgb)
    const fog = atlas.fog
    gl.uniform3f(
      locations.fogColor,
      fog.fogColor.value.r,
      fog.fogColor.value.g,
      fog.fogColor.value.b
    )
    gl.uniform1f(locations.fogNear, fog.fogNear.value)
    gl.uniform1f(locations.fogFar, fog.fogFar.value)
    gl.uniform3fv(locations.tints, tints)
  }

  function drawBucket(page: number, bucket: DrawBucket, quadsUnit: number) {
    const texture = pageTextures[page]
    if (!texture || !bucket.length) return
    renderer.state.bindTexture(gl.TEXTURE_2D, texture, gl.TEXTURE0 + quadsUnit)
    if (multiDraw) {
      multiDraw.multiDrawElementsWEBGL(
        gl.TRIANGLES,
        bucket.counts,
        0,
        gl.UNSIGNED_INT,
        bucket.firsts,
        0,
        bucket.length
      )
      drawCalls++
    } else {
      // No uniform changes between draws: each record names its origin.
      for (let index = 0; index < bucket.length; index++)
        gl.drawElements(gl.TRIANGLES, bucket.counts[index]!, gl.UNSIGNED_INT, bucket.firsts[index]!)
      drawCalls += bucket.length
    }
  }

  function drawBuckets(kind: keyof PageBuckets, quadsUnit: number) {
    for (let page = 0; page < pageTextures.length; page++) {
      const buckets = pageBuckets[page]
      if (buckets) drawBucket(page, buckets[kind], quadsUnit)
    }
  }

  function drawBlendedRuns(quadsUnit: number) {
    for (let index = 0; index < blendedRunCount; index++) {
      const run = blendedRuns[index]!
      drawBucket(run.page, run.bucket, quadsUnit)
    }
  }

  function draw(camera: Three.Camera, blended: boolean) {
    if (!blended) {
      drawCalls = 0
      advanceFades()
    }
    prepare(camera)
    stats.drawCalls = drawCalls
    if (blended ? !visibleBlended : !visibleSolid && !visibleCutout) return
    const { state } = renderer
    const textures = atlas.textures
    // Three uploads pending atlas and table changes when it initializes them.
    const atlasHandle = textureHandle(textures.atlas)
    const materialHandle = textureHandle(textures.materialTable)
    const colorHandle = textureHandle(textures.colorTable)
    const previousVao = gl.getParameter(gl.VERTEX_ARRAY_BINDING) as WebGLVertexArrayObject | null
    state.setMaterial(passMaterials[blended ? 1 : 0], false, 0)
    gl.bindVertexArray(vao)
    const quadsUnit = units - 1
    const originsUnit = units - 2
    const colorUnit = units - 3
    const materialUnit = units - 4
    const atlasUnit = units - 5
    state.bindTexture(gl.TEXTURE_2D_ARRAY, atlasHandle, gl.TEXTURE0 + atlasUnit)
    state.bindTexture(gl.TEXTURE_2D, materialHandle, gl.TEXTURE0 + materialUnit)
    state.bindTexture(gl.TEXTURE_2D, colorHandle, gl.TEXTURE0 + colorUnit)
    state.bindTexture(gl.TEXTURE_2D, originTexture!, gl.TEXTURE0 + originsUnit)
    // Camera-relative rendering: the view keeps its rotation only.
    viewMatrix.copy(camera.matrixWorldInverse)
    viewMatrix.elements[12] = 0
    viewMatrix.elements[13] = 0
    viewMatrix.elements[14] = 0
    const target = renderer.getRenderTarget()
    const outputSpace = target ? target.texture.colorSpace : renderer.outputColorSpace
    const srgb = outputSpace === three.SRGBColorSpace ? 1 : 0
    atlas.tints.forEach((tint, index) => {
      tints[index * 3] = tint.x
      tints[index * 3 + 1] = tint.y
      tints[index * 3 + 2] = tint.z
    })
    if (blended) {
      bindProgramUniforms(
        alphaPass,
        camera,
        true,
        atlasUnit,
        materialUnit,
        colorUnit,
        originsUnit,
        quadsUnit,
        srgb
      )
      drawBlendedRuns(quadsUnit)
    } else {
      if (visibleSolid > 0) {
        bindProgramUniforms(
          solidPass,
          camera,
          false,
          atlasUnit,
          materialUnit,
          colorUnit,
          originsUnit,
          quadsUnit,
          srgb
        )
        drawBuckets('solid', quadsUnit)
      }
      if (visibleCutout > 0) {
        bindProgramUniforms(
          alphaPass,
          camera,
          false,
          atlasUnit,
          materialUnit,
          colorUnit,
          originsUnit,
          quadsUnit,
          srgb
        )
        drawBuckets('cutout', quadsUnit)
      }
    }
    stats.drawCalls = drawCalls
    gl.bindVertexArray(previousVao)
  }

  // Proxies draw nothing themselves; their hooks run the passes at the right
  // point of Three's opaque and transparent lists.
  function proxy(blended: boolean) {
    const material = new three.ShaderMaterial({
      vertexShader: 'void main() { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); }',
      fragmentShader: 'void main() { gl_FragColor = vec4(0.0); }',
      transparent: blended,
      depthWrite: false,
      colorWrite: false
    })
    const mesh = new three.Mesh(new three.BufferGeometry(), material)
    mesh.geometry.setDrawRange(0, 0)
    mesh.frustumCulled = false
    mesh.matrixAutoUpdate = false
    // First in its list: opaque terrain fills depth early, blended terrain
    // lies under overlays and translucent models.
    mesh.renderOrder = -1
    mesh.name = blended ? 'voxel-terrain-blended' : 'voxel-terrain-opaque'
    mesh.onBeforeRender = (_renderer, _scene, camera) => draw(camera, blended)
    return mesh
  }
  const proxies = [proxy(false), proxy(true)] as const

  function dispose() {
    clear()
    for (const texture of pageTextures) if (texture) gl.deleteTexture(texture)
    pageTextures.length = 0
    pageBuckets.length = 0
    blendedRuns.length = 0
    blendedRunCount = 0
    if (originTexture) gl.deleteTexture(originTexture)
    originTexture = null
    gl.deleteVertexArray(vao)
    gl.deleteBuffer(indexBuffer)
    gl.deleteProgram(solidPass.program)
    gl.deleteProgram(alphaPass.program)
    for (const mesh of proxies) {
      mesh.geometry.dispose()
      ;(mesh.material as Three.Material).dispose()
    }
    for (const material of passMaterials) material.dispose()
  }

  return {
    proxies,
    set,
    remove,
    clear,
    has: (key: string) => byKey.has(key),
    /** Whether fades are in progress and need further frames. */
    animating: () => fading.size > 0,
    keys: () => [...byKey.keys()],
    stats: () => ({ ...stats }),
    dispose
  }
}
