import { linkProgram } from './program'
import { glPrimitives } from './primitive'
import {
  CLOCK_MASK,
  FADE_MS,
  PAGE_WIDTH,
  type WorldPass,
  type WorldFrame,
  type WorldAtlas
} from './world'
const vertex = (uv: string) => /* glsl */ `#version 300 es
precision highp float;
precision highp int;
precision highp usampler2D;
precision highp isampler2D;
uniform usampler2D uQuads;
uniform isampler2D uOrigins;
uniform mat4 uView;
uniform mat4 uProjection;
uniform ivec3 uCameraBlock;
uniform vec3 uCameraFraction;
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
${uv}
int signed16(uint value) {
  int bits = int(value & 0xffffu);
  return bits >= 32768 ? bits - 65536 : bits;
}
void main() {
  int quad = gl_VertexID >> 2;
  int k = gl_VertexID & 3;
  uvec4 record = texelFetch(uQuads, ivec2(quad & ${PAGE_WIDTH - 1}, quad >> ${Math.log2(PAGE_WIDTH)}), 0);
  int kind = int(record.w & 0xffu);
  int lights = int((record.w >> 8u) & 0xffu);
  vMaterial = int(record.y >> 16u);
  vec3 p;
  int textureFace;
  int normalFace;
  int light;
  if (kind >= 8) {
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
  int slot = int(record.w >> 16u);
  ivec4 originRecord = texelFetch(uOrigins, ivec2(slot & 255, slot >> 8), 0);
  vFar = originRecord.w & 1;
  vFade = (originRecord.w >> 1) & 3;
  int elapsed = (uFadeNow - ((originRecord.w >> 3) & ${CLOCK_MASK})) & ${CLOCK_MASK};
  vFadeProgress = min(1.0, float(elapsed) / ${FADE_MS.toFixed(1)});
  vec3 relative = vec3(originRecord.xyz - uCameraBlock) - uCameraFraction;
  vec4 view = uView * vec4(relative + p / 16.0, 1.0);
  vFogDepth = -view.z;
  gl_Position = uProjection * view;
}
`
function fragmentSource(solidPass: boolean, model = false) {
  return /* glsl */ `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2DArray;
uniform sampler2DArray uAtlas;
uniform sampler2D uMaterialTable;
uniform sampler2D uColorTable;
${solidPass ? '' : 'uniform float uTranslucent;'}
${model ? 'in vec4 fallback;' : ''}
uniform vec3 uTints[6];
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
  ${model ? 'return fallback.rgb;' : 'return texelFetch(uColorTable,ivec2(vMaterial&255,vMaterial>>8),0).rgb;'}
}
void main() {
${
  solidPass
    ? ''
    : `  if (vFade != 0) {
    float noise = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
    if (((vFade & 2) != 0) == (noise < vFadeProgress)) discard;
  }`
}
  vec4 surface = vec4(0.0);
  bool textured = false;
${solidPass ? '' : '  int alphaMode = 1;'}
  if (vMaterial > 0) {
    vec4 entry = texelFetch(uMaterialTable, ivec2(vMaterial & 255, vMaterial >> 8), 0);
    float slot = floor(entry.r * 255.0 + 0.5) + floor(entry.g * 255.0 + 0.5) * 256.0;
    if (slot > 0.5) {
      vec2 tiled = ${model ? 'clamp(vVoxelUv,vec2(.00001),vec2(.99999))' : 'fract(vVoxelUv+vec2(.00001))'};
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
  float shade = n.y > 0.5 ? 1.0 : n.y < -0.5 ? 0.5 : abs(n.z) > 0.5 ? 0.82 : 0.66;
  float ambient = 0.42 + 0.58 * vLight;
  vec3 lit = surface.rgb * shade * ambient;
  float fogAmount = smoothstep(uFogNear, uFogFar, vFogDepth);
  float alpha = ${solidPass ? '1.0' : 'uTranslucent > 0.5 ? ' + (model ? 'surface.a' : 'max(surface.a,0.55)*0.78') + ' : 1.0'};
  vec3 color = mix(lit, uFogColor, fogAmount);
  fragColor = vec4(linearToSrgb(color)*alpha, alpha);
}
`
}

const modelVertex = `#version 300 es
layout(location=0) in vec3 point;
layout(location=1) in vec2 uv;
layout(location=2) in vec4 color;
layout(location=3) in uint flags;
layout(location=4) in vec3 cell;
uniform mat4 uView,uProjection;
uniform ivec3 uOrigin,uCameraBlock;
uniform vec3 uCameraFraction;
out vec2 vVoxelUv;flat out int vMaterial;out float vLight;flat out vec3 vNormal;
flat out int vFar;flat out int vFade;flat out float vFadeProgress;out float vFogDepth;out vec4 fallback;
void main(){
 vVoxelUv=uv/16.;vMaterial=int(flags&65535u);vLight=color.a;fallback=color;
 int face=int(flags>>16u);
 vNormal=face==0?vec3(0,1,0):face==1?vec3(0,-1,0):face==2?vec3(0,0,1):vec3(1,0,0);
 vFar=0;vFade=0;vFadeProgress=0.;
 vec4 view=uView*vec4(vec3(uOrigin-uCameraBlock)-uCameraFraction+cell+point/16.,1.);
 vFogDepth=-view.z;gl_Position=uProjection*view;
}`
export function glWorld(
  canvas: HTMLCanvasElement,
  uv: string,
  lost?: (event: Event) => void
): WorldPass {
  const gl = canvas.getContext('webgl2', {
    alpha: true,
    antialias: true,
    powerPreference: 'high-performance'
  })!
  if (!gl) throw Error('WebGL2 unavailable')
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
    gl.bindVertexArray(vao)
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indexBuffer)
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW)
    gl.bindVertexArray(null)
    indexQuads = quads
  }
  function upload(page: number, start: number, quads: Uint32Array) {
    bind(0, pages[page]!)
    // A range spans a partial first row, whole rows and a partial last row.
    let quad = start
    const end = start + quads.length / 4
    while (quad < end) {
      const column = quad % PAGE_WIDTH
      const row = Math.floor(quad / PAGE_WIDTH)
      const rows = column === 0 ? Math.floor((end - quad) / PAGE_WIDTH) : 0
      const width = rows > 0 ? PAGE_WIDTH : Math.min(PAGE_WIDTH - column, end - quad)
      const height = Math.max(1, rows)
      const offset = (quad - start) * 4
      gl.texSubImage2D(
        gl.TEXTURE_2D,
        0,
        column,
        row,
        width,
        height,
        gl.RGBA_INTEGER,
        gl.UNSIGNED_INT,
        quads,
        offset
      )
      quad += width * height
    }
  }

  const helpers = glPrimitives(gl)
  const pages: (WebGLTexture | null)[] = []
  let origin: WebGLTexture | null = null,
    originRows = 0
  function bind(unit: number, texture: WebGLTexture | null, array = false) {
    gl.activeTexture(gl.TEXTURE0 + unit)
    gl.bindTexture(array ? gl.TEXTURE_2D_ARRAY : gl.TEXTURE_2D, texture)
  }
  function allocate(unit: number, format: number, width: number, rows: number) {
    const texture = gl.createTexture()
    bind(unit, texture)
    gl.texStorage2D(gl.TEXTURE_2D, 1, format, width, rows)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
    return texture
  }
  const table = allocate(2, gl.RGBA8, 256, 16),
    colors = allocate(3, gl.RGBA8, 256, 16)
  let atlas: WebGLTexture | null = null,
    pixels: Uint8Array | undefined,
    uploaded = 0,
    version = -1
  const anisotropy = gl.getExtension('EXT_texture_filter_anisotropic')
  function sync(a: WorldAtlas) {
    if (a.pixels !== pixels) {
      gl.deleteTexture(atlas)
      atlas = gl.createTexture()
      bind(4, atlas, true)
      gl.texStorage3D(
        gl.TEXTURE_2D_ARRAY,
        1 + Math.log2(a.size),
        gl.SRGB8_ALPHA8,
        a.size,
        a.size,
        a.layers
      )
      gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
      gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.NEAREST_MIPMAP_LINEAR)
      if (anisotropy)
        gl.texParameterf(gl.TEXTURE_2D_ARRAY, anisotropy.TEXTURE_MAX_ANISOTROPY_EXT, 4)
      pixels = a.pixels
      uploaded = 0
    } else bind(4, atlas, true)
    if (uploaded < a.uploaded) {
      gl.texSubImage3D(
        gl.TEXTURE_2D_ARRAY,
        0,
        0,
        0,
        uploaded,
        a.size,
        a.size,
        a.uploaded - uploaded,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        a.pixels,
        uploaded * a.size * a.size * 4
      )
      gl.generateMipmap(gl.TEXTURE_2D_ARRAY)
    }
    uploaded = a.uploaded
    bind(2, table)
    if (version !== a.version)
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 256, 16, gl.RGBA, gl.UNSIGNED_BYTE, a.table)
    bind(3, colors)
    if (version !== a.version)
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 256, 16, gl.RGBA, gl.UNSIGNED_BYTE, a.colors)
    version = a.version
  }
  const tints = new Float32Array(18)
  const programs = [0, 1, 2].map(i => {
    const p = linkProgram(gl, i === 2 ? modelVertex : vertex(uv), fragmentSource(i === 0, i === 2))
    gl.useProgram(p)
    const u = (name: string) => gl.getUniformLocation(p, 'u' + name)
    ;['Quads', 'Origins', 'MaterialTable', 'ColorTable', 'Atlas'].forEach((name, unit) =>
      gl.uniform1i(u(name), unit)
    )
    return {
      p,
      view: u('View'),
      proj: u('Projection'),
      block: u('CameraBlock'),
      fraction: u('CameraFraction'),
      now: u('FadeNow'),
      tints: u('Tints'),
      fog: u('FogColor'),
      near: u('FogNear'),
      far: u('FogFar'),
      alpha: u('Translucent'),
      origin: u('Origin')
    }
  })
  let current = -1,
    frame: WorldFrame
  function use(mode: number) {
    const program = programs[mode === 0 ? 0 : mode <= 2 ? 1 : 2]!
    if (mode === current) return program
    const blend = mode === 2 || mode === 4
    current = mode
    if (blend) gl.enable(gl.BLEND)
    else gl.disable(gl.BLEND)
    gl.depthMask(!blend)
    const { data: d, words: w } = frame
    gl.useProgram(program.p)
    gl.uniformMatrix4fv(program.view, false, d, 0, 16)
    gl.uniformMatrix4fv(program.proj, false, d, 16, 16)
    gl.uniform3i(program.block, w[32]!, w[33]!, w[34]!)
    gl.uniform3fv(program.fraction, d, 36, 3)
    gl.uniform1i(program.now, w[35]!)
    gl.uniform3fv(program.fog, d, 40, 3)
    gl.uniform1f(program.near, d[39]!)
    gl.uniform1f(program.far, d[43]!)
    gl.uniform3fv(program.tints, tints)
    gl.uniform1f(program.alpha, +blend)
    return program
  }
  gl.enable(gl.DEPTH_TEST)
  gl.depthFunc(gl.LEQUAL)
  gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
  if (lost) canvas.addEventListener('webglcontextlost', lost)
  return {
    maxLayers: gl.getParameter(gl.MAX_ARRAY_TEXTURE_LAYERS),
    primitive: helpers.create,
    page(id, rows) {
      gl.deleteTexture(pages[id] ?? null)
      pages[id] = rows ? allocate(0, gl.RGBA32UI, PAGE_WIDTH, rows) : null
      ensureIndices(rows * PAGE_WIDTH)
    },
    upload,
    origins(data, slot) {
      const rows = data.length / 1024
      if (rows !== originRows) {
        gl.deleteTexture(origin)
        origin = allocate(1, gl.RGBA32I, 256, rows)
        originRows = rows
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 256, rows, gl.RGBA_INTEGER, gl.INT, data)
      } else {
        bind(1, origin)
        gl.texSubImage2D(
          gl.TEXTURE_2D,
          0,
          slot & 255,
          slot >> 8,
          1,
          1,
          gl.RGBA_INTEGER,
          gl.INT,
          data,
          slot * 4
        )
      }
    },
    begin(input, a) {
      current = -1
      frame = input
      for (let i = 0; i < 18; i++) tints[i] = frame.data[44 + i + Math.floor(i / 3)]!
      sync(a)
      bind(1, origin)
      gl.enable(gl.CULL_FACE)
      gl.depthMask(true)
      gl.viewport(0, 0, canvas.width, canvas.height)
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT)
    },
    draw(page, bucket, mode) {
      use(mode)
      gl.bindVertexArray(vao)
      bind(0, pages[page]!)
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
        return 1
      }
      for (let i = 0; i < bucket.length; i++)
        gl.drawElements(gl.TRIANGLES, bucket.counts[i]!, gl.UNSIGNED_INT, bucket.firsts[i]!)
      return bucket.length
    },
    shape() {
      const vb = gl.createBuffer(),
        ib = gl.createBuffer()
      return {
        update(vertices, indices) {
          gl.bindVertexArray(null)
          gl.bindBuffer(gl.ARRAY_BUFFER, vb)
          gl.bufferData(gl.ARRAY_BUFFER, vertices, gl.STATIC_DRAW)
          gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ib)
          gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW)
        },
        instances(x, y, z, capacity) {
          const array = gl.createVertexArray()
          gl.bindVertexArray(array)
          gl.bindBuffer(gl.ARRAY_BUFFER, vb)
          gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ib)
          gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 28, 0)
          gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 28, 12)
          gl.vertexAttribPointer(2, 4, gl.UNSIGNED_BYTE, true, 28, 20)
          gl.vertexAttribIPointer(3, 1, gl.UNSIGNED_INT, 28, 24)
          for (let i = 0; i < 4; i++) gl.enableVertexAttribArray(i)
          const cells = capacity ? gl.createBuffer() : null
          if (cells) {
            gl.bindBuffer(gl.ARRAY_BUFFER, cells)
            gl.bufferData(gl.ARRAY_BUFFER, capacity * 6, gl.DYNAMIC_DRAW)
            gl.vertexAttribPointer(4, 3, gl.SHORT, false, 6, 0)
            gl.vertexAttribDivisor(4, 1)
            gl.enableVertexAttribArray(4)
          }
          return {
            update(data, start, end) {
              gl.bindBuffer(gl.ARRAY_BUFFER, cells)
              gl.bufferSubData(gl.ARRAY_BUFFER, start * 2, data, start, end - start)
            },
            draw(first, count, n, blend) {
              const p = use(blend ? 4 : 3)
              gl.uniform3i(p.origin, x, y, z)
              gl.bindVertexArray(array)
              if (!cells) gl.vertexAttrib3f(4, 0, 0, 0)
              gl.drawElementsInstanced(gl.TRIANGLES, count, gl.UNSIGNED_INT, first * 4, n)
            },
            dispose() {
              gl.deleteVertexArray(array)
              gl.deleteBuffer(cells)
            }
          }
        },
        dispose() {
          gl.deleteBuffer(vb)
          gl.deleteBuffer(ib)
        }
      }
    },
    end() {
      gl.bindVertexArray(null)
    },
    dispose() {
      if (lost) canvas.removeEventListener('webglcontextlost', lost)
      helpers.dispose()
      for (const p of programs) gl.deleteProgram(p.p)
      for (const t of [...pages, origin, atlas, table, colors]) gl.deleteTexture(t)
      gl.deleteBuffer(indexBuffer)
      gl.deleteVertexArray(vao)
    }
  }
}
