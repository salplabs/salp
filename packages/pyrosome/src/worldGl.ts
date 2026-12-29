import {
  uploadRows,
  watchContext,
  atlasTexture,
  glTexture,
  glSurface,
  tileAttributes,
  linkProgram
} from './program'
import { glPrimitives } from './primitive'
import {
  terrainVertex,
  CLOCK_MASK,
  FADE_MS,
  PAGE_WIDTH,
  type WorldPass,
  type WorldAtlas
} from './world'
// WorldFrame is already laid out in std140 lanes for the two backends.
const frameBlock = `layout(std140) uniform Frame{mat4 view,proj;ivec4 block;vec4 fraction,fog;vec3 tints[6];};
`
// Keep the origin flags intact. Only fading fragments need the timestamp.
const vertexHeader = `${frameBlock}
out vec2 uv;flat out int id;out float lightness;flat out float side;
flat out int flags;out float depth;
void project(vec3 p){
 vec4 v=view*vec4(p,1.);
 depth=-v.z;
 gl_Position=proj*v;
}
`
const vertex = (faceUv: string) => `${vertexHeader}
uniform highp usampler2D uQuads;
uniform highp isampler2D uOrigins;
${faceUv}
#define select(a,b,c) ((c)?(b):(a))
int low(uint v){return int(v<<16u)>>16;}
void main(){
 int i=gl_VertexID>>2;
 uint k=uint(gl_VertexID&3);
 uvec4 q=texelFetch(uQuads,ivec2(i&${PAGE_WIDTH - 1},i>>${Math.log2(PAGE_WIDTH)}),0);
 uint a=q.x,b=q.y,s=q.z,f=q.w;
 ${terrainVertex(false)}
 id=int(b>>16u);
 side=shade;
 uv=faceUv(face,p)/16.;
 lightness=float(light)/3.;
 int j=int(f>>16u);
 ivec4 o=texelFetch(uOrigins,ivec2(j&255,j>>8),0);
 flags=o.w;
 project(vec3(o.xyz-block.xyz)-fraction.xyz+p/16.);
}`
const modelVertex = `${vertexHeader}
layout(location=0) in vec3 point;
layout(location=1) in vec2 tex;
layout(location=2) in vec4 color;
layout(location=3) in uint data;
layout(location=4) in vec3 cell;
uniform ivec3 uOrigin;
out vec4 fallback;
void main(){
 uv=tex/16.;id=int(data&65535u);lightness=color.a;fallback=color;
 int f=int(data>>16u);
 side=f==0?1.:f==1?.5:f==2?.82:.66;
 flags=0;
 project(vec3(uOrigin-block.xyz)-fraction.xyz+cell+point/16.);
}`

// RGBA8UI carries the exact layer bytes, tint and alpha mode. Keep the
// solid program free of discard so it can reject occluded fragments early.
function fragmentSource(solid: boolean, model: boolean) {
  return `${frameBlock}
uniform highp sampler2DArray uAtlas;
uniform highp usampler2D uMaterialTable;
uniform sampler2D uColorTable;
uniform float uTranslucent;
${model ? 'in vec4 fallback;' : ''}
in vec2 uv;flat in int id;in float lightness;flat in float side;
flat in int flags;in float depth;
out vec4 result;
void main(){
 ${
   solid || model
     ? ''
     : `if((flags&6)!=0){
  int t=(block.w-(flags>>3))&${CLOCK_MASK};
  float noise=fract(52.9829189*fract(dot(gl_FragCoord.xy,vec2(.06711056,.00583715))));
  if(((flags&4)!=0)==(noise<min(1.,float(t)/${FADE_MS}.)))discard;
 }`
 }
 ivec2 at=ivec2(id&255,id>>8);
 vec3 base=${model ? 'fallback.rgb' : 'texelFetch(uColorTable,at,0).rgb'};
 uvec4 e=texelFetch(uMaterialTable,at,0);
 uint layer=e.r+256u*e.g;
 vec4 p=vec4(base,1.);
 if(id>0&&layer>0u){
  vec2 q=${model ? 'clamp(uv,vec2(.00001),vec2(.99999))' : 'fract(uv+.00001)'};
  p=textureGrad(uAtlas,vec3(q.x,1.-q.y,float(layer)-1.),dFdx(uv)*vec2(1.,-1.),dFdy(uv)*vec2(1.,-1.));
  if(e.b>0u)p.rgb*=tints[e.b];
  ${solid ? 'if(p.a<.99)p.rgb=mix(base,p.rgb,p.a);' : ''}
 }
 float alpha=1.;
 ${
   solid
     ? ''
     : `if(uTranslucent>.5){
   if(p.a<.001)discard;
   alpha=${model ? 'p.a' : 'max(p.a,.55)*.78'};
 }else if((flags&1)!=0){p.rgb=mix(base,p.rgb,p.a);}
 else if(e.a!=0u&&p.a<.3)discard;`
 }
 vec3 c=mix(p.rgb*side*(.42+.58*lightness),fog.xyz,smoothstep(fraction.w,fog.w,depth));
 result=vec4(mix(c*12.92,pow(c,vec3(.41666))*1.055-.055,vec3(greaterThan(c,vec3(.0031308))))*alpha,alpha);
}`
}
// Consecutive coplanar faces with the same material, section, dimensions
// and constant AO project UV from position. Their interior edges contribute
// no shading information. Keep the original records for edits and subranges.
export function strips(data: Uint32Array) {
  for (let i = 0; i < data.length; i += 64) {
    const f = data[i + 3]!,
      kind = f & 255,
      step = data[i + 2]! & 65535
    if ((kind !== 1 && kind !== 2 && kind !== 5) || ((f >> 8) & 255) % 85) return false
    for (let j = i + 4; j < i + 64; j += 4) {
      if (
        data[j + 3] !== f ||
        data[j + 2] !== data[i + 2] ||
        data[j + 1] !== data[i + 1] ||
        (data[j]! & 65535) !== (data[i]! & 65535) ||
        data[j]! >> 16 !== (data[j - 4]! >> 16) + step
      )
        return false
    }
  }
  return true
}
export function glWorld(
  canvas: HTMLCanvasElement,
  uv: string,
  lost?: (event: Event) => void
): WorldPass {
  const gl = glSurface(canvas, true, 'high-performance')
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
    const indices = new Uint32Array((quads * 6 * 17) / 16)
    let at = 0
    // Same corner IDs for individual quads and the outer corners of a
    // contiguous strip. The second template adds 6.25% once per context.
    for (const step of [1, 16])
      for (let q = 0; q < quads; q += step) {
        const left = q * 4,
          right = left + step * 4
        indices[at++] = left
        indices[at++] = right - 3
        indices[at++] = right - 2
        indices[at++] = left
        indices[at++] = right - 2
        indices[at++] = left + 3
      }
    gl.bindVertexArray(vao)
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indexBuffer)
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW)
    gl.bindVertexArray(null)
    indexQuads = quads
  }

  const first: number[] = [],
    end: number[] = []
  const joined = { firsts: new Int32Array(2), counts: new Int32Array(2), length: 2 }
  function upload(page: number, start: number, quads: Uint32Array) {
    // Preserve the longest proven suffix after a partial overwrite.
    const stop = start + quads.length / 4
    if (stop >= end[page]! && start % 16 === 0 && stop % 16 === 0 && strips(quads)) {
      first[page] = start
      end[page] = stop
    } else if (start < end[page]!) first[page] = Math.max(first[page]!, Math.ceil(stop / 16) * 16)
    bind(0, pages[page]!)
    uploadRows(
      gl,
      quads,
      PAGE_WIDTH,
      gl.RGBA_INTEGER,
      gl.UNSIGNED_INT,
      start,
      start + quads.length / 4,
      start
    )
  }

  const helpers = glPrimitives(gl)
  const pages: (WebGLTexture | null)[] = []
  let origin: WebGLTexture | null = null,
    originRows = 0
  function bind(unit: number, texture: WebGLTexture | null, array = false) {
    gl.activeTexture(gl.TEXTURE0 + unit)
    gl.bindTexture(array ? gl.TEXTURE_2D_ARRAY : gl.TEXTURE_2D, texture)
  }
  const table = glTexture(gl, 2, gl.RGBA8UI, 256, 16),
    colors = glTexture(gl, 3, gl.RGBA8, 256, 16)
  let atlas: WebGLTexture | null = null,
    pixels: Uint8Array | undefined,
    uploaded = 0,
    version = -1
  const anisotropy = gl.getExtension('EXT_texture_filter_anisotropic')
  function sync(a: WorldAtlas) {
    if (a.pixels !== pixels) {
      gl.deleteTexture(atlas)
      gl.activeTexture(gl.TEXTURE0 + 4)
      atlas = atlasTexture(gl, a.size, a.layers, true)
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
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 256, 16, gl.RGBA_INTEGER, gl.UNSIGNED_BYTE, a.table)
    bind(3, colors)
    if (version !== a.version)
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 256, 16, gl.RGBA, gl.UNSIGNED_BYTE, a.colors)
    version = a.version
  }
  const frame = gl.createBuffer()
  gl.bindBufferBase(gl.UNIFORM_BUFFER, 0, frame)
  gl.bufferData(gl.UNIFORM_BUFFER, 272, gl.DYNAMIC_DRAW)
  const programs = [0, 1, 2].map(i => {
    const p = linkProgram(gl, i === 2 ? modelVertex : vertex(uv), fragmentSource(i === 0, i === 2))
    gl.useProgram(p)
    const u = (name: string) => gl.getUniformLocation(p, 'u' + name)
    ;['Quads', 'Origins', 'MaterialTable', 'ColorTable', 'Atlas'].forEach((name, unit) =>
      gl.uniform1i(u(name), unit)
    )
    return {
      p,
      alpha: u('Translucent'),
      origin: u('Origin')
    }
  })
  let current = -1
  function use(mode: number) {
    const program = programs[mode === 0 ? 0 : mode <= 2 ? 1 : 2]!
    if (mode === current) return program
    const blend = mode === 2 || mode === 4
    current = mode
    if (blend) gl.enable(gl.BLEND)
    else gl.disable(gl.BLEND)
    gl.depthMask(!blend)
    gl.useProgram(program.p)
    gl.uniform1f(program.alpha, +blend)
    return program
  }
  const releaseContext = watchContext(canvas, gl, lost)
  return {
    maxLayers: gl.getParameter(gl.MAX_ARRAY_TEXTURE_LAYERS),
    primitive: helpers.create,
    page(id, rows) {
      first[id] = end[id] = 0
      gl.deleteTexture(pages[id] ?? null)
      pages[id] = rows ? glTexture(gl, 0, gl.RGBA32UI, PAGE_WIDTH, rows) : null
      ensureIndices(rows * PAGE_WIDTH)
    },
    upload,
    origins(data, slot) {
      const rows = data.length / 1024
      if (rows !== originRows) {
        gl.deleteTexture(origin)
        origin = glTexture(gl, 1, gl.RGBA32I, 256, rows)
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
      gl.bindBufferBase(gl.UNIFORM_BUFFER, 0, frame)
      gl.bufferSubData(gl.UNIFORM_BUFFER, 0, input.data)
      sync(a)
      bind(1, origin)
      // The previous view may have drawn a mirrored model or additive sprites.
      gl.frontFace(gl.CCW)
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
      gl.enable(gl.CULL_FACE)
      gl.depthMask(true)
      gl.viewport(0, 0, canvas.width, canvas.height)
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT)
    },
    draw(page, bucket, mode) {
      use(mode)
      gl.bindVertexArray(vao)
      bind(0, pages[page]!)
      if (!mode && bucket.length === 1) {
        const from = bucket.firsts[0]! / 24,
          to = from + bucket.counts[0]! / 6
        const begin = Math.max(first[page]!, Math.ceil(from / 16) * 16)
        if (begin < to && to <= end[page]! && to % 16 === 0) {
          joined.firsts[0] = from * 24
          joined.counts[0] = (begin - from) * 6
          joined.firsts[1] = (indexQuads + begin / 16) * 24
          joined.counts[1] = ((to - begin) * 6) / 16
          bucket = joined
        }
      }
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
          tileAttributes(gl, true)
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
      releaseContext()
      helpers.dispose()
      for (const p of programs) gl.deleteProgram(p.p)
      for (const t of [...pages, origin, atlas, table, colors]) gl.deleteTexture(t)
      gl.deleteBuffer(frame)
      gl.deleteBuffer(indexBuffer)
      gl.deleteVertexArray(vao)
    }
  }
}
