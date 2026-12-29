import { batch } from '@salpland/gpu'
import {
  varyings,
  fragmentEntry,
  vertexEntry,
  bindings,
  writable,
  bind,
  surfacePipeline
} from './pipeline'
import { instanceColumns, linkProgram } from './program'

/** Editor helpers: XYZ, signed dash coordinate and RGBA8. A negative
 * coordinate means a solid line. Handles and planes use the same stream. */
export type Primitive = {
  vertices: Float32Array<ArrayBuffer>
  triangles: boolean
  depth: boolean
  instances?: Float32Array<ArrayBuffer>
}
export type PrimitiveDraw = {
  draw(matrix: Float32Array<ArrayBuffer>, count?: number, limit?: number, dirty?: boolean): void
  update(): void
  dispose(): void
}

const vertex = `layout(location=0) in vec4 point;
layout(location=1) in vec4 color;
layout(location=2) in mat4 model;
uniform mat4 clip;
out vec4 tint;
out float dash;
void main(){
 gl_Position=clip*vec4((model*vec4(point.xyz,1.)).xyz,1.);
 dash=point.w;
 tint=model[3].w<0.?color*vec4(model[0].w,model[1].w,model[2].w,-model[3].w-1.):color;
}`
const fragment = `in vec4 tint;
in float dash;
out vec4 result;
void main(){
 if(dash>=0.&&fract(dash)>0.6)discard;
 result=vec4(tint.rgb*tint.a,tint.a);
}`
export function glPrimitives(gl: WebGL2RenderingContext) {
  const program = linkProgram(gl, vertex, fragment)
  const clip = gl.getUniformLocation(program, 'clip')
  return {
    create({ vertices, triangles, depth, instances }: Primitive): PrimitiveDraw {
      const vao = gl.createVertexArray()
      gl.bindVertexArray(vao)
      const buffer = gl.createBuffer()
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
      gl.bufferData(gl.ARRAY_BUFFER, vertices, gl.STATIC_DRAW)
      gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 20, 0)
      gl.vertexAttribPointer(1, 4, gl.UNSIGNED_BYTE, true, 20, 16)
      gl.enableVertexAttribArray(0)
      gl.enableVertexAttribArray(1)
      const matrices = instances ? gl.createBuffer() : null
      if (matrices && instances) {
        gl.bindBuffer(gl.ARRAY_BUFFER, matrices)
        gl.bufferData(gl.ARRAY_BUFFER, instances.byteLength, gl.DYNAMIC_DRAW)
        instanceColumns(gl, 2, 4)
      }
      const count = vertices.length / 5
      return {
        update() {
          gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
          gl.bufferSubData(gl.ARRAY_BUFFER, 0, vertices)
        },
        draw(matrix, n = 1, limit = count, dirty = true) {
          gl.useProgram(program)
          gl.bindVertexArray(vao)
          gl.disable(gl.CULL_FACE)
          gl.enable(gl.BLEND)
          gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
          gl.depthMask(false)
          if (!depth) gl.disable(gl.DEPTH_TEST)
          gl.uniformMatrix4fv(clip, false, matrix)
          if (instances) {
            gl.bindBuffer(gl.ARRAY_BUFFER, matrices)
            if (dirty) gl.bufferSubData(gl.ARRAY_BUFFER, 0, instances, 0, n * 16)
          } else {
            gl.vertexAttrib4f(2, 1, 0, 0, 0)
            gl.vertexAttrib4f(3, 0, 1, 0, 0)
            gl.vertexAttrib4f(4, 0, 0, 1, 0)
            gl.vertexAttrib4f(5, 0, 0, 0, 1)
          }
          gl.drawArraysInstanced(triangles ? gl.TRIANGLES : gl.LINES, 0, Math.min(count, limit), n)
          if (!depth) gl.enable(gl.DEPTH_TEST)
        },
        dispose() {
          gl.deleteVertexArray(vao)
          gl.deleteBuffer(buffer)
          gl.deleteBuffer(matrices)
        }
      }
    },
    dispose() {
      gl.deleteProgram(program)
    }
  }
}
const shader = (instanced: boolean) => `
${bindings('<uniform> clip:mat4x4f')}
${varyings('dash:f32', 'tint:vec4f')}
${vertexEntry('', 'point:vec4f', 'color:vec4f', ...(instanced ? ['a:vec4f', 'b:vec4f', 'c:vec4f', 'd:vec4f'] : []))}
 var p=clip*vec4f(${instanced ? '(mat4x4f(a,b,c,d)*vec4f(point.xyz,1.)).xyz' : 'point.xyz'},1.);
 p.z=(p.z+p.w)*0.5;
 return Out(p,point.w,${instanced ? 'select(color,color*vec4f(a.w,b.w,c.w,-d.w-1.),d.w<0.)' : 'color'});
}
${fragmentEntry}
 if(in.dash>=0.&&fract(in.dash)>0.6){discard;}
 return vec4f(in.tint.rgb*in.tint.a,in.tint.a);
}`
const pipelines = new WeakMap<GPUDevice, GPURenderPipeline[]>()
export function gpuPrimitive(
  canvas: HTMLCanvasElement,
  device: GPUDevice,
  format: GPUTextureFormat,
  pass: () => GPURenderPassEncoder,
  { vertices, triangles, depth, instances }: Primitive,
  samples = 4
): PrimitiveDraw {
  let programs = pipelines.get(device)
  if (!programs) pipelines.set(device, (programs = []))
  const key = Number(triangles) * 2 + Number(depth) + (instances ? 4 : 0) + (samples === 4 ? 8 : 0)
  let pipeline = programs[key]
  if (!pipeline) {
    const module = device.createShaderModule({
      code: shader(!!instances)
    })
    pipeline = programs[key] = device.createRenderPipeline(
      surfacePipeline(module, format, {
        samples,
        blend: true,
        depth,
        topology: triangles ? 'triangle-list' : 'line-list',
        buffers: [
          {
            arrayStride: 20,
            attributes: [
              { offset: 0, shaderLocation: 0, format: 'float32x4' },
              { offset: 16, shaderLocation: 1, format: 'unorm8x4' }
            ]
          },
          ...(instances
            ? [
                {
                  arrayStride: 64,
                  stepMode: 'instance' as const,
                  attributes: [0, 1, 2, 3].map(i => ({
                    offset: i * 16,
                    shaderLocation: i + 2,
                    format: 'float32x4' as const
                  }))
                }
              ]
            : [])
        ]
      })
    )
  }
  const vb = writable(device, vertices.byteLength, GPUBufferUsage.VERTEX)
  device.queue.writeBuffer(vb, 0, vertices)
  const count = vertices.length / 5
  const matrices = instances
    ? writable(device, instances.byteLength, GPUBufferUsage.VERTEX)
    : undefined
  const transform = writable(device, 64)
  const group = bind(device, pipeline.getBindGroupLayout(0), { buffer: transform })
  return {
    update() {
      batch?.flush(canvas)
      device.queue.writeBuffer(vb, 0, vertices)
    },
    draw(matrix, n = 1, limit = count, dirty = true) {
      device.queue.writeBuffer(transform, 0, matrix)
      const encoder = pass()
      encoder.setPipeline(pipeline!)
      encoder.setVertexBuffer(0, vb)
      encoder.setBindGroup(0, group)
      if (instances && matrices) {
        if (dirty) device.queue.writeBuffer(matrices, 0, instances, 0, n * 16)
        encoder.setVertexBuffer(1, matrices)
      }
      encoder.draw(Math.min(count, limit), n)
    },
    dispose() {
      batch?.flush(canvas)
      vb.destroy()
      matrices?.destroy()
      transform.destroy()
    }
  }
}
