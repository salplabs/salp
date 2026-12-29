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
