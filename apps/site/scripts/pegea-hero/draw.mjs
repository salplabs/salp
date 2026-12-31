import { linkProgram } from '@salplabs/pyrosome/gl'

// One-shot art surface. The page is closed after the PNG has been posted.
export function painter(gl, camera, lights) {
  return function draw(
    { vertexShader, fragmentShader },
    { vertices, indices, normals, sizes, matrices, tints },
    images = [],
    uniforms = {}
  ) {
    const program = linkProgram(
      gl,
      `precision highp float;
 attribute vec3 position,normal,instanceColor;
 attribute mat4 instanceMatrix;
 uniform mat4 projectionMatrix,viewMatrix,modelViewMatrix;
 ${vertexShader}`,
      `precision highp float;
 uniform vec3 cameraPosition;
 ${fragmentShader}`
    )
    gl.useProgram(program)
    gl.bindVertexArray(gl.createVertexArray())
    function bind(type, data) {
      gl.bindBuffer(type, gl.createBuffer())
      gl.bufferData(type, data, gl.STATIC_DRAW)
    }
    function attribute(name, data, width) {
      if (!data) return
      bind(gl.ARRAY_BUFFER, new Float32Array(data))
      const loc = gl.getAttribLocation(program, name)
      for (let i = 0; i < width; i += 4) {
        gl.enableVertexAttribArray(loc + i / 4)
        gl.vertexAttribPointer(loc + i / 4, Math.min(width, 4), gl.FLOAT, false, width * 4, i * 4)
        if (name.startsWith('instance')) gl.vertexAttribDivisor(loc + i / 4, 1)
      }
    }
    attribute('position', vertices, 3)
    attribute('normal', normals, 3)
    attribute('instanceColor', tints, 3)
    attribute('instanceMatrix', matrices, 16)
    attribute('size', sizes, 1)
    const uniform = name => gl.getUniformLocation(program, name)
    gl.uniformMatrix4fv(uniform('projectionMatrix'), false, camera.projectionMatrix.elements)
    for (const key of ['viewMatrix', 'modelViewMatrix'])
      gl.uniformMatrix4fv(uniform(key), false, camera.matrixWorldInverse.elements)
    gl.uniform3fv(uniform('cameraPosition'), camera.position.toArray())
    if (uniform('lights'))
      gl.uniform3fv(
        uniform('lights'),
        lights.flatMap(v => v.toArray())
      )
    for (const [name, value] of Object.entries(uniforms)) gl.uniform1f(uniform(name), value)
    images.forEach(({ texture }, i) => {
      gl.activeTexture(gl.TEXTURE0 + i)
      gl.bindTexture(gl.TEXTURE_2D, texture)
      gl.uniform1i(uniform('t' + i), i)
    })
    if (indices) {
      bind(gl.ELEMENT_ARRAY_BUFFER, new Uint32Array(indices))
      gl.drawElementsInstanced(
        gl.TRIANGLES,
        indices.length,
        gl.UNSIGNED_INT,
        0,
        matrices ? matrices.length / 16 : 1
      )
    } else gl.drawArrays(sizes ? gl.POINTS : gl.TRIANGLES, 0, vertices.length / 3)
  }
}
