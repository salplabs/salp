import { EntityUniforms } from './entityUniforms'
import type { EntityImage, EntityMesh, EntityPass, PixelRect } from './entity'
import { createGlSurface } from './gl'
import { glGround } from './ground'
import { linkProgram } from './program'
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
layout(location=0) in vec3 origin;
layout(location=4) in vec4 offset;
layout(location=1) in vec3 normal;
layout(location=2) in vec2 uv;
layout(location=3) in uint joint;
uniform highp sampler2D pose;
uniform highp sampler2D visible;
out vec2 tex;
out float shade;
out float depth;
ivec2 slot(int i){return ivec2(i&4095,i>>12);}
void main(){
 vec3 point=origin+offset.xyz;
 uint bone=offset.w<0.?uint(-offset.w-1.):joint;
 int i=int(bone)*3;
 vec4 a=texelFetch(pose,slot(i),0),b=texelFetch(pose,slot(i+1),0),c=texelFetch(pose,slot(i+2),0);
 mat3 basis=mat3(a.xyz,b.xyz,c.xyz);
 vec3 n=normalize(mat3(world)*basis*normal);
 shade=flag(1)?0.75+n.y*0.25-0.15*n.x*n.x+0.05*n.z*n.z:1.;
 tex=vec2(uv.x,1.-uv.y)*anim.zw+anim.xy;
 depth=light.w-(basis*point+vec3(a.w,b.w,c.w)).y;
 gl_Position=texelFetch(visible,slot(int(bone)),0).r>0.?clip*vec4(basis*point+vec3(a.w,b.w,c.w),1.):vec4(0.,0.,-2.,1.);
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
void main(){
 vec2 uv=flag(2)?vec2(fract(tex.x),1.-fract(1.-tex.y)):tex;
 vec4 p=texture(base,uv);
 if(flag(256)&&p.a>0.){
   vec2 size=vec2(textureSize(base,0));
   vec2 xy=clamp(floor(uv*size),vec2(0.),size-1.);
   if(xy.y*size.x+xy.x>=options.w)p=vec4(122./255.,124./255.,132./255.,1.);
 }
 if(options.y>0.)p=over(p,texture(layer1,uv));
 if(options.y>1.)p=over(p,texture(layer2,uv));
 if(options.y>2.)p=over(p,texture(layer3,uv));
 float mask=flag(4)?p.a:1.;
 if(flag(4))p.a=1.;
 if(p.a<0.01)discard;
 vec3 rgb=p.rgb*mix(vec3(1.),light.rgb*shade,flag(8)?p.a:1.);
 bool partial=p.a<0.999;
 if(partial?flag(16):flag(32))rgb*=mix(vec3(1.),tint.rgb,partial?p.a:1.);
 rgb=mix(rgb*mix(vec3(1.),dye.rgb,mask),overlay.rgb,overlay.a);
 if(flag(64)){
   float a=sin((tex.x+1.-tex.y)*18.-options.z*2.6)*0.5+0.5;
   float b=sin((tex.x-(1.-tex.y)*0.6)*11.+options.z*1.7)*0.5+0.5;
   rgb+=vec3(0.5,0.25,0.8)*(pow(a,6.)+pow(b,8.))*0.45;
 }
 float alpha=flag(128)&&!flag(8)?p.a:1.;
 result=vec4(rgb*alpha,alpha);
 if(flag(512)&&depth>0.)result*=mix(0.6,0.3,min(1.,depth/24.));
}`
export function glEntity(
  canvas: HTMLCanvasElement,
  transparent: boolean,
  lost: () => void,
  antialias = false,
  withSprites = false,
  shared = false
): EntityPass {
  const gl = canvas.getContext('webgl2', { alpha: true, antialias })
  if (!gl) throw new Error('No WebGL2 model surface available.')
  const sprites = withSprites
    ? createGlSurface(canvas.width, canvas.height, lost, undefined, canvas, true)
    : null
  const program = linkProgram(gl, vertex, fragment)
  gl.useProgram(program)
  gl.enable(gl.DEPTH_TEST)
  gl.depthFunc(gl.LEQUAL)
  gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
  if (!transparent) gl.clearColor(37 / 255, 42 / 255, 51 / 255, 1)
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1)
  const names = ['base', 'layer1', 'layer2', 'layer3', 'pose', 'visible']
  for (let i = 0; i < names.length; i++) gl.uniform1i(gl.getUniformLocation(program, names[i]!), i)
  const images = new Map<EntityImage, WebGLTexture>()
  function buffer(target: number, data: ArrayBufferView) {
    const b = gl!.createBuffer()!
    gl!.bindBuffer(target, b)
    gl!.bufferData(target, data, gl!.STATIC_DRAW)
    return b
  }
  function texture(unit: number, format: number, width: number, height: number) {
    const t = gl!.createTexture()!
    gl!.activeTexture(gl!.TEXTURE0 + unit)
    gl!.bindTexture(gl!.TEXTURE_2D, t)
    gl!.texStorage2D(gl!.TEXTURE_2D, 1, format, width, height)
    gl!.texParameteri(gl!.TEXTURE_2D, gl!.TEXTURE_MIN_FILTER, gl!.NEAREST)
    gl!.texParameteri(gl!.TEXTURE_2D, gl!.TEXTURE_MAG_FILTER, gl!.NEAREST)
    gl!.texParameteri(gl!.TEXTURE_2D, gl!.TEXTURE_WRAP_S, gl!.CLAMP_TO_EDGE)
    gl!.texParameteri(gl!.TEXTURE_2D, gl!.TEXTURE_WRAP_T, gl!.CLAMP_TO_EDGE)
    return t
  }
  function prepare(m: EntityMesh) {
    const buffers: WebGLBuffer[] = []
    const vao = gl!.createVertexArray()!
    gl!.bindVertexArray(vao)
    for (const [location, data, size] of [
      [0, m.positions, 3],
      [1, m.normals, 3],
      [2, m.uvs, 2],
      [3, m.bones, 1]
    ] as const) {
      buffers.push(buffer(gl!.ARRAY_BUFFER, data))
      if (location === 3) gl!.vertexAttribIPointer(location, 1, gl!.UNSIGNED_SHORT, 0, 0)
      else gl!.vertexAttribPointer(location, size, gl!.FLOAT, false, 0, 0)
      gl!.enableVertexAttribArray(location)
    }
    buffers.push(buffer(gl!.ELEMENT_ARRAY_BUFFER, m.indices))
    if (m.instances) {
      buffers.push(buffer(gl!.ARRAY_BUFFER, m.instances))
      gl!.enableVertexAttribArray(4)
      gl!.vertexAttribPointer(4, 4, gl!.FLOAT, false, 0, 0)
      gl!.vertexAttribDivisor(4, 1)
    }
    const pw = Math.min(4096, m.pose.length / 4),
      ph = m.pose.length / 4 / pw
    const sw = Math.min(4096, m.visibility.length),
      sh = m.visibility.length / sw
    return {
      vao,
      buffers,
      versions: m.edits?.map(e => e.version),
      pw,
      ph,
      sw,
      sh,
      pose: texture(4, gl!.RGBA32F, pw, ph),
      visibility: texture(5, gl!.R8, sw, sh),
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
  function paint(img: EntityImage, rect?: PixelRect) {
    if (!('data' in img))
      gl!.texSubImage2D(gl!.TEXTURE_2D, 0, 0, 0, gl!.RGBA, gl!.UNSIGNED_BYTE, img)
    else if (rect) {
      const { left, top, right, bottom } = rect
      gl!.pixelStorei(gl!.UNPACK_ROW_LENGTH, img.width)
      try {
        gl!.texSubImage2D(
          gl!.TEXTURE_2D,
          0,
          left,
          top,
          right - left,
          bottom - top,
          gl!.RGBA,
          gl!.UNSIGNED_BYTE,
          img.data,
          (top * img.width + left) * 4
        )
      } finally {
        gl!.pixelStorei(gl!.UNPACK_ROW_LENGTH, 0)
      }
    } else
      gl!.texSubImage2D(
        gl!.TEXTURE_2D,
        0,
        0,
        0,
        img.width,
        img.height,
        gl!.RGBA,
        gl!.UNSIGNED_BYTE,
        img.data
      )
  }
  canvas.addEventListener('webglcontextlost', lost)
  return {
    draw(list, ground, matrix, after) {
      frame++
      gl.useProgram(program)
      gl.vertexAttrib4f(4, 0, 0, 0, 0)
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
          if (m.edits && obj.versions) {
            for (let k = 0; k < m.edits.length; k++) {
              const stream = m.edits[k]!
              if (obj.versions[k] === stream.version) continue
              const data = k === 0 ? m.positions : k === 1 ? m.normals : k === 2 ? m.uvs : m.indices
              const target = k === 3 ? gl.ELEMENT_ARRAY_BUFFER : gl.ARRAY_BUFFER
              gl.bindBuffer(target, obj.buffers[k === 3 ? 4 : k]!)
              if (
                !stream.updateRanges.length ||
                obj.versions[k]! < (stream.rangeBase ?? stream.version - 1)
              )
                gl.bufferSubData(target, 0, data)
              else
                for (const { start, count } of stream.updateRanges)
                  gl.bufferSubData(target, start * 4, data, start, count)
              obj.versions[k] = stream.version
            }
          }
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
            images.set(img, (handle = texture(i, gl.RGBA8, img.width, img.height)))
            paint(img)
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
        if (m.instances)
          gl.drawElementsInstanced(
            gl.TRIANGLES,
            item.count,
            gl.UNSIGNED_INT,
            item.first * 4,
            m.instances.length / 4
          )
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
        paint(img, rect)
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
