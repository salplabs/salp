import { spriteTextures } from './spriteTextures'
import { glPrimitives } from './primitive'
import { glGround } from './ground'
import { linkProgram } from './program'
import {
  SpriteStream,
  BILLBOARD_FIELDS,
  BILLBOARD_STRIDE,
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
  const gl = canvas.getContext('webgl2', { alpha: true, antialias: true })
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
  gl.enable(gl.DEPTH_TEST)
  gl.depthFunc(gl.LEQUAL)
  gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE)
  const sprites = spriteTextures(
    image => {
      gl.activeTexture(gl.TEXTURE0)
      const texture = gl.createTexture()
      gl.bindTexture(gl.TEXTURE_2D, texture)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
      if ('data' in image)
        gl.texImage2D(
          gl.TEXTURE_2D,
          0,
          gl.RGBA,
          image.width,
          image.height,
          0,
          gl.RGBA,
          gl.UNSIGNED_BYTE,
          image.data
        )
      else gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image)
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
    batch(image, capacity, mode) {
      const texture = sprites.acquire(image)
      let disposed = false
      const vao = gl.createVertexArray()
      gl.bindVertexArray(vao)
      const buffer = gl.createBuffer()
      const packed = new SpriteStream()
      let previous: boolean | undefined
      const transparent = mode === 'add' || mode === 'blend' || mode === 'glow'
      return {
        draw(matrix, stream, count) {
          if (!count) return
          gl.useProgram(program)
          gl.bindVertexArray(vao)
          gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
          const compact = packed.pack(stream, count)
          if (count > capacity || previous !== compact) {
            previous = compact
            capacity = Math.max(capacity, count)
            const stride = 4 * (compact ? 9 : BILLBOARD_STRIDE)
            gl.bufferData(gl.ARRAY_BUFFER, capacity * stride, gl.DYNAMIC_DRAW)
            for (let i = 0; i < 5; i++) {
              const [, size, offset] = BILLBOARD_FIELDS[i]!
              if (compact && (i === 1 || i === 4)) {
                gl.disableVertexAttribArray(i)
                continue
              }
              gl.enableVertexAttribArray(i)
              gl.vertexAttribPointer(
                i,
                size,
                gl.FLOAT,
                false,
                stride,
                (compact && i ? offset - 4 : offset) * 4
              )
              gl.vertexAttribDivisor(i, 1)
            }
          }
          if (compact) {
            const d = packed.data
            gl.vertexAttrib4f(1, d[0]!, d[1]!, d[2]!, d[3]!)
            gl.vertexAttrib4f(4, d[4]!, d[5]!, d[6]!, d[7]!)
            gl.bufferSubData(gl.ARRAY_BUFFER, 0, d, 8, count * 9)
          } else gl.bufferSubData(gl.ARRAY_BUFFER, 0, stream, 0, count * BILLBOARD_STRIDE)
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
