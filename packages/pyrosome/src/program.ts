import type { Pixels } from './material'
import type { EntityImage, PixelRect } from './entity'
const prefix = '#version 300 es\nprecision highp float;precision highp int;\n'
export function linkProgram(
  gl: WebGL2RenderingContext,
  vertex: string,
  fragment: string,
  fields?: readonly (readonly [string, ...number[]])[]
) {
  return linkSource(gl, vertex, fragment, fields, prefix)
}
export function linkSource(
  gl: WebGL2RenderingContext,
  vertex: string,
  fragment: string,
  fields?: readonly (readonly [string, ...number[]])[],
  header = ''
) {
  const program = gl.createProgram()!
  for (const vs of [true, false]) {
    const shader = gl.createShader(vs ? gl.VERTEX_SHADER : gl.FRAGMENT_SHADER)!
    gl.shaderSource(shader, header + (vs ? vertex : fragment))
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
export function paintTexture(
  gl: WebGL2RenderingContext,
  img: EntityImage | Pixels,
  rect?: PixelRect,
  frame = -1
) {
  if (!('data' in img)) gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, img)
  else {
    const x = rect?.left ?? 0,
      y = rect?.top ?? 0
    if (rect) gl.pixelStorei(gl.UNPACK_ROW_LENGTH, img.width)
    try {
      gl.texSubImage2D(
        gl.TEXTURE_2D,
        0,
        x,
        y,
        (rect?.right ?? img.width) - x,
        (rect?.bottom ?? (frame < 0 ? img.height : img.width)) - y,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        img.data,
        ((y + (frame < 0 ? 0 : frame * img.width)) * img.width + x) * 4
      )
    } finally {
      if (rect) gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0)
    }
  }
}

export function atlasTexture(
  gl: WebGL2RenderingContext,
  size: number,
  layers: number,
  mips = false
) {
  const target = gl.TEXTURE_2D_ARRAY
  const texture = gl.createTexture()
  gl.bindTexture(target, texture)
  gl.texStorage3D(target, mips ? 1 + Math.log2(size) : 1, gl.SRGB8_ALPHA8, size, size, layers)
  gl.texParameteri(target, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
  gl.texParameteri(target, gl.TEXTURE_MIN_FILTER, mips ? gl.NEAREST_MIPMAP_LINEAR : gl.NEAREST)
  if (!mips) {
    gl.texParameteri(target, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(target, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
  }
  return texture
}
export function instanceColumns(gl: WebGL2RenderingContext, first: number, count: number) {
  for (let i = 0; i < count; i++) {
    gl.vertexAttribPointer(first + i, 4, gl.FLOAT, false, count * 16, i * 16)
    gl.enableVertexAttribArray(first + i)
    gl.vertexAttribDivisor(first + i, 1)
  }
}
export function glSurface(
  canvas: HTMLCanvasElement,
  antialias = true,
  powerPreference?: WebGLPowerPreference
) {
  const gl = tryGlSurface(canvas, antialias, powerPreference)
  if (!gl) throw new Error('WebGL2 unavailable')
  return gl
}

export function tryGlSurface(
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

/** Starts a frame on the whole canvas. */
export function clearFrame(gl: WebGL2RenderingContext, canvas: HTMLCanvasElement) {
  gl.viewport(0, 0, canvas.width, canvas.height)
  gl.depthMask(true)
  gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT)
}

// A shared canvas can outlive an individual pass.
export function watchContext(
  canvas: HTMLCanvasElement,
  gl: WebGL2RenderingContext,
  lost?: (event: Event) => void,
  release = false
) {
  const name = 'webglcontextlost'
  if (lost) canvas.addEventListener(name, lost)
  return () => {
    if (lost) canvas.removeEventListener(name, lost)
    if (release) gl.getExtension('WEBGL_lose_context')?.loseContext()
  }
}

// A linear range in a data texture touches at most two partial rows
// and one rectangle of complete rows. Offsets are measured in texels.
export function uploadRows(
  gl: WebGL2RenderingContext,
  data: ArrayBufferView,
  stride: number,
  format: number,
  type: number,
  start: number,
  end: number,
  base = 0
) {
  const lanes = format === gl.RED ? 1 : 4
  while (start < end) {
    const x = start % stride
    const rows = x ? 0 : Math.floor((end - start) / stride)
    const width = rows ? stride : Math.min(stride - x, end - start)
    gl.texSubImage2D(
      gl.TEXTURE_2D,
      0,
      x,
      Math.floor(start / stride),
      width,
      rows || 1,
      format,
      type,
      data,
      (start - base) * lanes
    )
    start += width * (rows || 1)
  }
}
