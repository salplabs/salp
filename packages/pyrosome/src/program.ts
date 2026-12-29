import type { EntityImage, PixelRect } from './entity'
export function linkProgram(
  gl: WebGL2RenderingContext,
  vertex: string,
  fragment: string,
  fields?: readonly (readonly [string, ...number[]])[]
) {
  const program = gl.createProgram()!
  for (const vs of [true, false]) {
    const shader = gl.createShader(vs ? gl.VERTEX_SHADER : gl.FRAGMENT_SHADER)!
    gl.shaderSource(shader, vs ? vertex : fragment)
    gl.compileShader(shader)
    gl.attachShader(program, shader)
    gl.deleteShader(shader)
  }
  if (fields)
    for (let i = 0; i < fields.length; i++) gl.bindAttribLocation(program, i, fields[i]![0])
  gl.linkProgram(program)
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const message = gl.getProgramInfoLog(program)
    gl.deleteProgram(program)
    throw new Error(message || 'WebGL shader link failed')
  }
  return program
}
export function glTexture(
  gl: WebGL2RenderingContext,
  unit: number,
  format: number,
  width: number,
  height: number,
  min: number = gl.NEAREST
) {
  const t = gl.createTexture()!
  gl.activeTexture(gl.TEXTURE0 + unit)
  gl.bindTexture(gl.TEXTURE_2D, t)
  gl.texStorage2D(gl.TEXTURE_2D, 1, format, width, height)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, min)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
  return t
}
export function paintTexture(gl: WebGL2RenderingContext, img: EntityImage, rect?: PixelRect) {
  if (!('data' in img)) gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, img)
  else if (rect) {
    const { left, top, right, bottom } = rect
    gl.pixelStorei(gl.UNPACK_ROW_LENGTH, img.width)
    try {
      gl.texSubImage2D(
        gl.TEXTURE_2D,
        0,
        left,
        top,
        right - left,
        bottom - top,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        img.data,
        (top * img.width + left) * 4
      )
    } finally {
      gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0)
    }
  } else
    gl.texSubImage2D(
      gl.TEXTURE_2D,
      0,
      0,
      0,
      img.width,
      img.height,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      img.data
    )
}

export function glSurface(
  canvas: HTMLCanvasElement,
  antialias = true,
  powerPreference?: WebGLPowerPreference
) {
  const gl = canvas.getContext('webgl2', { alpha: true, antialias, powerPreference })
  if (gl) {
    gl.enable(gl.DEPTH_TEST)
    gl.depthFunc(gl.LEQUAL)
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
  }
  return gl
}

export function tileAttributes(gl: WebGL2RenderingContext, model = false) {
  const stride = model ? 28 : 24
  gl.vertexAttribPointer(0, 3, gl.FLOAT, false, stride, 0)
  gl.vertexAttribPointer(1, 2, gl.FLOAT, false, stride, 12)
  gl.vertexAttribPointer(2, 4, gl.UNSIGNED_BYTE, true, stride, 20)
  if (model) gl.vertexAttribIPointer(3, 1, gl.UNSIGNED_INT, stride, 24)
  for (let i = 0; i < (model ? 4 : 3); i++) gl.enableVertexAttribArray(i)
}
