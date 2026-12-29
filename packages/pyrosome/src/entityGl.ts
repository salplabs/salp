import { corners, masks, refresh, entityFragment, EntityUniforms } from './entityUniforms'
import type { EntityImage, EntityMesh, EntityPass } from './entity'
import { createGlSurface } from './gl'
import { glGround } from './ground'
import { glSurface, linkProgram, glTexture, paintTexture } from './program'
/** Layout in vec4 units: clip, world, UV transform, light, tint, dye,
 * overlay and flags/layer count/time. Authoring pixels are top-down sRGB. */
const common = `
layout(std140) uniform Draw {mat4 clip;mat4 world;vec4 anim;vec4 light;vec4 tint;vec4 dye;vec4 overlay;vec4 options;};
bool flag(int bit){return (int(options.x)&bit)!=0;}
`
const vertex = `#version 300 es
precision highp float;
precision highp int;
${common}
layout(location=0) in vec4 lo;
layout(location=1) in vec4 hi;
${Array.from('ABCDEF', (name, i) => `layout(location=${i + 2}) in vec4 ${name};`).join('')}
uniform bool box;
uniform highp sampler2D pose;
uniform highp sampler2D visible;
out vec2 tex;
out float shade;
out float depth;
ivec2 slot(int i){return ivec2(i&4095,i>>12);}
vec4 row(int i){return texelFetch(pose,slot(i),0);}
void main(){
 vec3 origin=lo.xyz,normal=hi.xyz;
 vec2 uv=A.xy;
 int joint=int(B.x);
 if(box){
  int v=gl_VertexID,f=v>>2;
  origin=mix(lo.xyz,hi.xyz,notEqual(ivec3(${masks})>>v&1,ivec3(0)));
  normal=vec3(0.);
  normal[f>>1]=float((f&1)*2-1);
  vec4 r=vec4[6](A,B,C,D,E,F)[f];
  uv=vec2((v&1)==0?r.x:r.z,(v&2)==0?r.y:r.w);
  joint=int(lo.w);
 }
 int i=joint*3;
 vec4 a=row(i),b=row(i+1),c=row(i+2);
 mat3 basis=mat3(a.xyz,b.xyz,c.xyz);
 vec3 n=normalize(mat3(world)*basis*normal);
 shade=flag(1)?0.75+n.y*0.25-0.15*n.x*n.x+0.05*n.z*n.z:1.;
 tex=vec2(uv.x,1.-uv.y)*anim.zw+anim.xy;
 depth=light.w-(basis*origin+vec3(a.w,b.w,c.w)).y;
 gl_Position=texelFetch(visible,slot(int(joint)),0).r>0.?clip*vec4(basis*origin+vec3(a.w,b.w,c.w),1.):vec4(0.,0.,-2.,1.);
}`
const fragment = `#version 300 es
precision highp float;
precision highp int;
${common}
uniform sampler2D base,layer1,layer2,layer3;
in vec2 tex;
in float shade;
in float depth;
out vec4 result;
vec4 over(vec4 a, vec4 b){return vec4(mix(a.rgb,b.rgb,b.a),max(a.a,b.a));}
#define select(a,b,c) ((c)?(b):(a))
#define sampleAt texture
#define dimensions textureSize(base,0)
vec4 surface(){
 ${entityFragment(false)}
}
void main(){result=surface();}`
export function glEntity(
  canvas: HTMLCanvasElement,
  transparent: boolean,
  lost: () => void,
  antialias = false,
  withSprites = false,
  shared = false
): EntityPass {
  const gl = glSurface(canvas, antialias)
  if (!gl) throw new Error('No WebGL2 model surface available.')
  const sprites = withSprites
    ? createGlSurface(canvas.width, canvas.height, lost, undefined, canvas, true)
    : null
  const program = linkProgram(gl, vertex, fragment)
  gl.useProgram(program)
  if (!transparent) gl.clearColor(37 / 255, 42 / 255, 51 / 255, 1)
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1)
  const names = ['base', 'layer1', 'layer2', 'layer3', 'pose', 'visible']
  for (let i = 0; i < names.length; i++) gl.uniform1i(gl.getUniformLocation(program, names[i]!), i)
  const box = gl.getUniformLocation(program, 'box')
  const images = new Map<EntityImage, WebGLTexture>()
  function buffer(target: number, data: ArrayBufferView) {
    const b = gl!.createBuffer()!
    gl!.bindBuffer(target, b)
    gl!.bufferData(target, data, gl!.STATIC_DRAW)
    return b
  }
  function prepare(m: EntityMesh) {
    const buffers: WebGLBuffer[] = []
    const vao = gl!.createVertexArray()!
    gl!.bindVertexArray(vao)
    if (m.boxes) {
      buffers.push(buffer(gl!.ARRAY_BUFFER, m.boxes))
      for (let i = 0; i < 8; i++) {
        gl!.enableVertexAttribArray(i)
        gl!.vertexAttribPointer(i, 4, gl!.FLOAT, false, 128, i * 16)
        gl!.vertexAttribDivisor(i, 1)
      }
    } else {
      for (const [location, data, size] of [
        [0, m.positions, 3],
        [1, m.normals, 3],
        [2, m.uvs, 2],
        [3, m.bones, 1]
      ] as const) {
        buffers.push(buffer(gl!.ARRAY_BUFFER, data))
        gl!.vertexAttribPointer(
          location,
          size,
          location === 3 ? gl!.UNSIGNED_SHORT : gl!.FLOAT,
          false,
          0,
          0
        )
        gl!.enableVertexAttribArray(location)
      }
    }
    buffers.push(buffer(gl!.ELEMENT_ARRAY_BUFFER, m.boxes ? corners : m.indices))
    const pw = Math.min(4096, m.pose.length / 4),
      ph = m.pose.length / 4 / pw
    const sw = Math.min(4096, m.visibility.length),
      sh = m.visibility.length / sw
    return {
      vao,
      buffers,
      versions: m.edits?.map(e => e.version),
      write: ((k, offset, data, start, count) => {
        const target = k === 3 ? gl!.ELEMENT_ARRAY_BUFFER : gl!.ARRAY_BUFFER
        gl!.bindBuffer(target, buffers[m.boxes ? 0 : k === 3 ? 4 : k]!)
        gl!.bufferSubData(target, offset, data, start, count)
      }) as Parameters<typeof refresh>[2],
      pw,
      ph,
      sw,
      sh,
      pose: glTexture(gl!, 4, gl!.RGBA32F, pw, ph),
      visibility: glTexture(gl!, 5, gl!.R8, sw, sh),
      poseVersion: -1,
      stateVersion: -1
    }
  }
  const meshes = new Map<EntityMesh, ReturnType<typeof prepare>>()
  const uniform = gl.createBuffer()
  const uniforms = new EntityUniforms(gl.getParameter(gl.UNIFORM_BUFFER_OFFSET_ALIGNMENT))
  let capacity = 0
  const boundImages: EntityImage[] = []
  gl.uniformBlockBinding(program, gl.getUniformBlockIndex(program, 'Draw'), 0)
  let frame = 0
  let grid: ReturnType<typeof glGround> | undefined
  const releaseModels = (keep?: readonly EntityMesh[], live?: readonly EntityImage[]) => {
    for (const [mesh, obj] of meshes) {
      if (keep?.includes(mesh)) continue
      gl!.deleteVertexArray(obj.vao)
      for (const buffer of obj.buffers) gl!.deleteBuffer(buffer)
      gl!.deleteTexture(obj.pose)
      gl!.deleteTexture(obj.visibility)
      meshes.delete(mesh)
    }
    for (const [image, t] of images) {
      if (live?.includes(image)) continue
      gl!.deleteTexture(t)
      images.delete(image)
    }
    boundImages.length = 0
    if (keep?.length) return
    uniforms.clear()
    gl.bindBuffer(gl.UNIFORM_BUFFER, uniform)
    gl.bufferData(gl.UNIFORM_BUFFER, 0, gl.DYNAMIC_DRAW)
    capacity = 0
  }
  canvas.addEventListener('webglcontextlost', lost)
  return {
    draw(list, ground, matrix, after) {
      frame++
      gl.useProgram(program)
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
      gl.viewport(0, 0, canvas.width, canvas.height)
      gl.depthMask(true)
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT)
      if (list.length) {
        const data = uniforms.pack(list)
        gl.bindBuffer(gl.UNIFORM_BUFFER, uniform)
        if (capacity < data.byteLength) {
          capacity = data.byteLength
          gl.bufferData(gl.UNIFORM_BUFFER, capacity, gl.DYNAMIC_DRAW)
        }
        gl.bufferSubData(
          gl.UNIFORM_BUFFER,
          0,
          data,
          0,
          ((list.length - 1) * uniforms.stride + 224) / 4
        )
      }
      let bound: EntityMesh | undefined
      boundImages.length = 0
      for (let i = 0; i < list.length; i++) {
        const item = list[i]!
        if (ground && matrix && item.blend) {
          grid ??= glGround(gl)
          gl.disable(gl.CULL_FACE)
          grid.draw(matrix, ground)
          gl.useProgram(program)
          ground = undefined
          bound = undefined
        }
        const m = item.mesh
        if (bound !== m) {
          bound = m
          let obj = meshes.get(m)
          if (!obj) meshes.set(m, (obj = prepare(m)))
          gl.bindVertexArray(obj.vao)
          gl.uniform1i(box, Number(!!m.boxes))
          refresh(m, obj.versions, obj.write)
          gl.activeTexture(gl.TEXTURE4)
          gl.bindTexture(gl.TEXTURE_2D, obj.pose)
          if (obj.poseVersion !== (m.poseVersion ?? frame)) {
            const first = (m.poseStart ?? 0) / 4,
              end = (m.poseEnd ?? 0) / 4
            if (
              obj.poseVersion >= 0 &&
              m.poseVersion === obj.poseVersion + 1 &&
              end > first &&
              first >> 12 === (end - 1) >> 12
            )
              gl.texSubImage2D(
                gl.TEXTURE_2D,
                0,
                first & 4095,
                first >> 12,
                end - first,
                1,
                gl.RGBA,
                gl.FLOAT,
                m.pose,
                first * 4
              )
            else gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, obj.pw, obj.ph, gl.RGBA, gl.FLOAT, m.pose)
          }
          gl.activeTexture(gl.TEXTURE5)
          gl.bindTexture(gl.TEXTURE_2D, obj.visibility)
          if (obj.stateVersion !== (m.stateVersion ?? frame)) {
            if (
              obj.stateVersion >= 0 &&
              m.stateVersion === obj.stateVersion + 1 &&
              m.stateSlot !== undefined
            )
              gl.texSubImage2D(
                gl.TEXTURE_2D,
                0,
                m.stateSlot & 4095,
                m.stateSlot >> 12,
                1,
                1,
                gl.RED,
                gl.UNSIGNED_BYTE,
                m.visibility,
                m.stateSlot
              )
            else
              gl.texSubImage2D(
                gl.TEXTURE_2D,
                0,
                0,
                0,
                obj.sw,
                obj.sh,
                gl.RED,
                gl.UNSIGNED_BYTE,
                m.visibility
              )
          }
          obj.poseVersion = m.poseVersion ?? frame
          obj.stateVersion = m.stateVersion ?? frame
        }
        for (let i = 0; i < 4; i++) {
          const img = item.images[i] ?? item.images[0]!
          if (boundImages[i] === img) continue
          boundImages[i] = img
          let handle = images.get(img)
          if (!handle) {
            images.set(img, (handle = glTexture(gl, i, gl.RGBA8, img.width, img.height)))
            paintTexture(gl, img)
          } else {
            gl.activeTexture(gl.TEXTURE0 + i)
            gl.bindTexture(gl.TEXTURE_2D, handle)
          }
        }
        gl.bindBufferRange(gl.UNIFORM_BUFFER, 0, uniform, i * uniforms.stride, 224)
        gl.depthMask(!item.blend)
        if (item.blend) gl.enable(gl.BLEND)
        else gl.disable(gl.BLEND)
        if (item.cull) gl.enable(gl.CULL_FACE)
        else gl.disable(gl.CULL_FACE)
        gl.frontFace(item.mirrored ? gl.CW : gl.CCW)
        if (m.boxes) gl.drawElementsInstanced(gl.TRIANGLES, 36, gl.UNSIGNED_INT, 0, item.count / 36)
        else gl.drawElements(gl.TRIANGLES, item.count, gl.UNSIGNED_INT, item.first * 4)
      }
      if (ground && matrix) {
        grid ??= glGround(gl)
        gl.disable(gl.CULL_FACE)
        grid.draw(matrix, ground)
        gl.useProgram(program)
      }
      if (after && sprites) after(sprites)
    },
    repaint(img, rect) {
      const texture = images.get(img)
      if (texture) {
        gl.bindTexture(gl.TEXTURE_2D, texture)
        paintTexture(gl, img, rect)
      }
    },
    releaseModels,
    dispose() {
      sprites?.dispose()
      grid?.dispose()
      canvas.removeEventListener('webglcontextlost', lost)
      releaseModels()
      gl.deleteBuffer(uniform)
      gl.deleteProgram(program)
      if (!shared) gl.getExtension('WEBGL_lose_context')?.loseContext()
    }
  }
}
