import { spriteTextures } from './spriteTextures'
import { glPrimitives } from './primitive'
import { glGround } from './ground'
import { glSurface, linkProgram, glTexture, paintTexture } from './program'
import {
  BILLBOARD_FIELDS,
  SpriteStream,
  spriteLayouts,
  spriteShader,
  type BillboardSurface
} from './billboards'

export function createGlSurface(
  width: number,
  height: number,
  onLost: () => void,
  background?: import('./billboards').Background,
  canvas = document.createElement('canvas'),
  shared = false
): BillboardSurface | null {
  let helpers: ReturnType<typeof glPrimitives> | undefined
  let grid: ReturnType<typeof glGround> | undefined
  if (!shared) {
    canvas.width = width
    canvas.height = height
  }
  const gl = glSurface(canvas)
  if (!gl) return null
  const body = spriteShader(false)
  const header = '#version 300 es\nprecision highp float;\n'
  const vertex = `${header}
    uniform mat4 transform;
    in vec3 center;in vec4 q,color,rect;in vec2 extent;
    out vec2 coord;out vec4 tint;
    void main(){
      vec2 uv=vec2(float(gl_VertexID&1),float(gl_VertexID>>1));
      ${body.vertex}
      gl_Position=p;coord=rect.xy+uv*rect.zw;tint=color;
    }`
  const fragment = `${header}
    uniform sampler2D sprite;uniform int mode;
    in vec2 coord;in vec4 tint;out vec4 result;
    void main(){vec2 uv=coord;${body.fragment}}`
  const program = linkProgram(gl, vertex, fragment, BILLBOARD_FIELDS)
  if (!shared) canvas.addEventListener('webglcontextlost', onLost)
  gl.useProgram(program)
  const transform = gl.getUniformLocation(program, 'transform')
  const material = gl.getUniformLocation(program, 'mode')
  if (background) gl.clearColor(...background)
  gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE)
  const sprites = spriteTextures(
    image => {
      const texture = glTexture(gl, 0, gl.RGBA8, image.width, image.height)
      paintTexture(gl, image)
      return texture
    },
    texture => gl.deleteTexture(texture)
  )
  return {
    canvas,
    primitive(input) {
      return (helpers ??= glPrimitives(gl)).create(input)
    },
    ground(matrix, params) {
      grid ??= glGround(gl)
      grid.draw(matrix, params)
      gl.useProgram(program)
    },
    begin() {
      if (shared) {
        gl.useProgram(program)
        gl.disable(gl.CULL_FACE)
        gl.activeTexture(gl.TEXTURE0)
        return
      }
      gl.viewport(0, 0, canvas.width, canvas.height)
      gl.depthMask(true)
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT)
    },
    end() {},
    batch(image, _capacity, mode) {
      const texture = sprites.acquire(image)
      let disposed = false
      const vao = gl.createVertexArray()
      const packed = new SpriteStream()
      let layout = -1,
        size = 0
      const buffer = gl.createBuffer()
      const transparent = mode === 'add' || mode === 'blend' || mode === 'glow'
      return {
        draw(matrix, stream, count) {
          if (!count) return
          gl.useProgram(program)
          gl.bindVertexArray(vao)
          gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
          const data = packed.pack(stream, count) ? packed.data : stream
          const offsets = spriteLayouts[packed.layout]!
          const stride = offsets[0]
          if (size < data.byteLength) {
            size = data.byteLength
            gl.bufferData(gl.ARRAY_BUFFER, size, gl.DYNAMIC_DRAW)
          }
          for (let i = 0; i < BILLBOARD_FIELDS.length; i++) {
            const offset = offsets[i + 1]!
            const start = 17 - stride + offset
            const lanes = BILLBOARD_FIELDS[i]![1]
            if (offset < 0) {
              if (layout !== packed.layout) gl.disableVertexAttribArray(i)
              if (lanes === 2) gl.vertexAttrib2f(i, data[start]!, data[start + 1]!)
              else
                gl.vertexAttrib4f(
                  i,
                  data[start]!,
                  data[start + 1]!,
                  data[start + 2]!,
                  data[start + 3]!
                )
            } else if (layout !== packed.layout) {
              gl.enableVertexAttribArray(i)
              gl.vertexAttribPointer(i, lanes, gl.FLOAT, false, stride * 4, start * 4)
              gl.vertexAttribDivisor(i, 1)
            }
          }
          layout = packed.layout
          gl.bufferSubData(gl.ARRAY_BUFFER, 0, data, 0, count * stride + 17 - stride)
          gl.bindTexture(gl.TEXTURE_2D, texture)
          gl.uniformMatrix4fv(transform, false, matrix)
          gl.uniform1i(
            material,
            mode === 'alpha' ? 1 : mode === 'opaque' ? 2 : mode === 'glow' ? 3 : 0
          )
          gl.depthMask(!transparent)
          if (transparent) {
            gl.enable(gl.BLEND)
            if (mode === 'add') gl.blendFunc(gl.SRC_ALPHA, gl.ONE)
            else
              gl.blendFuncSeparate(
                gl.SRC_ALPHA,
                gl.ONE_MINUS_SRC_ALPHA,
                gl.ONE,
                gl.ONE_MINUS_SRC_ALPHA
              )
          } else gl.disable(gl.BLEND)
          if (mode === 'glow') gl.disable(gl.DEPTH_TEST)
          gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, count)
          if (mode === 'glow') gl.enable(gl.DEPTH_TEST)
        },
        dispose() {
          if (disposed) return
          disposed = true
          sprites.release(image)
          gl.deleteVertexArray(vao)
          gl.deleteBuffer(buffer)
        }
      }
    },
    dispose() {
      canvas.removeEventListener('webglcontextlost', onLost)
      sprites.dispose()
      helpers?.dispose()
      grid?.dispose()
      gl.deleteProgram(program)
      if (!shared) gl.getExtension('WEBGL_lose_context')?.loseContext()
    }
  }
}
export { linkProgram } from './program'
