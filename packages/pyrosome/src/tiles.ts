import { reportFallback } from './fallback'
import { acquireDevice } from './device'
import { createTarget } from './target'
import { linkProgram } from './program'

/** One indexed stream in clip coordinates. Vertex payload is xyz, uv,
 * linear RGB multiplier and a byte with two alpha bits and six tile bits. */
export type TileStream = {
  vertices: Float32Array<ArrayBuffer>
  count: number
  indices: Uint32Array
  solid: number
  pixels: Uint8Array<ArrayBuffer>
  layers: number
  size: number
}
export type TilePass = { draw(input: TileStream): void; dispose(): void }

const vertex = `#version 300 es
layout(location=0) in vec3 point;
layout(location=1) in vec2 uv;
layout(location=2) in vec4 tint;
out vec2 tex;
flat out vec4 paint;
void main(){gl_Position=vec4(point.xy,point.z*2.0-1.0,1.0);tex=uv;paint=tint;}`
const fragment = `#version 300 es
precision highp float;
uniform highp sampler2DArray tiles;
in vec2 tex;
flat in vec4 paint;
out vec4 result;
void main(){
 int code=int(paint.w*255.0+0.5);
 vec4 value=texture(tiles,vec3(tex,float(code&63)));
 if(code>=64&&value.a<(code>=128?0.001:0.3))discard;
 float a=code>=128?value.a:1.0;
 vec3 c=value.rgb*paint.rgb;
 result=vec4(mix(12.92*c,1.055*pow(c,vec3(1.0/2.4))-0.055,greaterThan(c,vec3(0.0031308)))*a,a);
}`
const shader = `
struct Out{@builtin(position) clip:vec4f,@location(0) uv:vec2f,@location(1) @interpolate(flat) paint:vec4f}
@vertex fn vertex(@location(0) point:vec3f,@location(1) uv:vec2f,@location(2) tint:vec4f)->Out{
 return Out(vec4f(point,1.),uv,tint);
}
@group(0) @binding(0) var tiles:texture_2d_array<f32>;
@group(0) @binding(1) var pixels:sampler;
@fragment fn fragment(in:Out)->@location(0) vec4f{
 let code=i32(in.paint.w*255.+0.5);
 let value=textureSample(tiles,pixels,in.uv,code&63);
 if(code>=64&&value.a<select(0.3,0.001,code>=128)){discard;}
 let a=select(1.,value.a,code>=128);
 let c=value.rgb*in.paint.rgb;
 return vec4f(select(12.92*c,1.055*pow(c,vec3f(1./2.4))-0.055,c>vec3f(0.0031308))*a,a);
}`
export function glTiles(canvas: HTMLCanvasElement, lost: () => void): TilePass {
  const gl = canvas.getContext('webgl2', { alpha: true, antialias: true })
  if (!gl) throw new Error('No WebGL2 tile surface available.')
  const program = linkProgram(gl, vertex, fragment)
  gl.useProgram(program)
  const vb = gl.createBuffer(),
    ib = gl.createBuffer()
  gl.bindBuffer(gl.ARRAY_BUFFER, vb)
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ib)
  gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 24, 0)
  gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 24, 12)
  gl.vertexAttribPointer(2, 4, gl.UNSIGNED_BYTE, true, 24, 20)
  for (let i = 0; i < 3; i++) gl.enableVertexAttribArray(i)
  gl.enable(gl.CULL_FACE)
  gl.enable(gl.DEPTH_TEST)
  gl.depthFunc(gl.LEQUAL)
  gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
  let texture: WebGLTexture | null = null,
    layerCapacity = 0,
    edge = 0,
    vc = 0,
    ic = 0
  canvas.addEventListener('webglcontextlost', lost)
  return {
    draw({ vertices, count, indices, solid, pixels, layers, size }) {
      if (edge !== size || layerCapacity < layers) {
        gl.deleteTexture(texture)
        texture = gl.createTexture()
        gl.bindTexture(gl.TEXTURE_2D_ARRAY, texture)
        layerCapacity = layers
        edge = size
        gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1, gl.SRGB8_ALPHA8, size, size, layers)
        gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
        gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
        gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
        gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
      }
      gl.texSubImage3D(
        gl.TEXTURE_2D_ARRAY,
        0,
        0,
        0,
        0,
        size,
        size,
        layers,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        pixels
      )
      if (vc < count) {
        vc = vertices.length / 6
        gl.bufferData(gl.ARRAY_BUFFER, vertices.byteLength, gl.DYNAMIC_DRAW)
      }
      if (ic < indices.length) {
        ic = indices.length
        gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices.byteLength, gl.DYNAMIC_DRAW)
      }
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, vertices, 0, count * 6)
      gl.bufferSubData(gl.ELEMENT_ARRAY_BUFFER, 0, indices)
      gl.viewport(0, 0, canvas.width, canvas.height)
      gl.depthMask(true)
      gl.disable(gl.BLEND)
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT)
      if (solid) gl.drawElements(gl.TRIANGLES, solid, gl.UNSIGNED_INT, 0)
      if (indices.length > solid) {
        gl.enable(gl.BLEND)
        gl.depthMask(false)
        gl.drawElements(gl.TRIANGLES, indices.length - solid, gl.UNSIGNED_INT, solid * 4)
      }
    },
    dispose() {
      canvas.removeEventListener('webglcontextlost', lost)
      gl.deleteTexture(texture)
      gl.deleteBuffer(vb)
      gl.deleteBuffer(ib)
      gl.deleteProgram(program)
      gl.getExtension('WEBGL_lose_context')?.loseContext()
    }
  }
}

async function compile(device: GPUDevice, format: GPUTextureFormat) {
  const module = device.createShaderModule({ code: shader })
  const layout = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { viewDimension: '2d-array' } },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: {} }
    ]
  })
  const pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [layout] })
  const blend: GPUBlendComponent = { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' }
  const pipeline = (transparent: boolean) =>
    device.createRenderPipelineAsync({
      layout: pipelineLayout,
      vertex: {
        module,
        entryPoint: 'vertex',
        buffers: [
          {
            arrayStride: 24,
            attributes: [
              { shaderLocation: 0, offset: 0, format: 'float32x3' },
              { shaderLocation: 1, offset: 12, format: 'float32x2' },
              { shaderLocation: 2, offset: 20, format: 'unorm8x4' }
            ]
          }
        ]
      },
      primitive: { cullMode: 'back' },
      multisample: { count: 4 },
      depthStencil: {
        format: 'depth24plus',
        depthWriteEnabled: !transparent,
        depthCompare: 'less-equal'
      },
      fragment: {
        module,
        entryPoint: 'fragment',
        targets: [{ format, blend: transparent ? { color: blend, alpha: blend } : undefined }]
      }
    })
  const [opaque, alpha] = await Promise.all([pipeline(false), pipeline(true)])
  return { layout, opaque, alpha, sampler: device.createSampler() }
}
const programs = new WeakMap<GPUDevice, ReturnType<typeof compile>>()
export async function gpuTiles(
  canvas: HTMLCanvasElement,
  lost: () => void
): Promise<TilePass | null> {
  const connection = await acquireDevice()
  if (!connection) return null
  const { device, format, listeners } = connection
  let pending = programs.get(device)
  if (!pending) programs.set(device, (pending = compile(device, format)))
  const { layout, opaque, alpha, sampler } = await pending
  const target = createTarget(canvas, device, format)
  if (!target) return null
  let vb: GPUBuffer | undefined,
    ib: GPUBuffer | undefined,
    atlas: GPUTexture | undefined,
    bindings: GPUBindGroup
  listeners.add(lost)
  return {
    draw({ vertices, count, indices, solid, pixels, layers, size }) {
      if (!atlas || atlas.width !== size || atlas.depthOrArrayLayers < layers) {
        atlas?.destroy()
        atlas = device.createTexture({
          size: [size, size, layers],
          format: 'rgba8unorm-srgb',
          usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING
        })
        bindings = device.createBindGroup({
          layout,
          entries: [
            { binding: 0, resource: atlas.createView({ dimension: '2d-array' }) },
            { binding: 1, resource: sampler }
          ]
        })
      }
      device.queue.writeTexture(
        { texture: atlas },
        pixels,
        { bytesPerRow: size * 4, rowsPerImage: size },
        [size, size, layers]
      )
      if (!vb || vb.size < count * 24) {
        vb?.destroy()
        vb = device.createBuffer({
          size: vertices.byteLength,
          usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST
        })
      }
      if (!ib || ib.size < indices.byteLength) {
        ib?.destroy()
        ib = device.createBuffer({
          size: indices.byteLength,
          usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST
        })
      }
      device.queue.writeBuffer(vb, 0, vertices, 0, count * 6)
      device.queue.writeBuffer(ib, 0, indices as Uint32Array<ArrayBuffer>)
      const pass = target.begin()
      pass.setVertexBuffer(0, vb)
      pass.setIndexBuffer(ib, 'uint32')
      pass.setBindGroup(0, bindings)
      if (solid) {
        pass.setPipeline(opaque)
        pass.drawIndexed(solid)
      }
      if (indices.length > solid) {
        pass.setPipeline(alpha)
        pass.drawIndexed(indices.length - solid, 1, solid)
      }
      target.end(pass)
    },
    dispose() {
      listeners.delete(lost)
      vb?.destroy()
      ib?.destroy()
      atlas?.destroy()
      target.dispose()
    }
  }
}
export async function openTiles(canvas: HTMLCanvasElement, lost: () => void, glOnly = false) {
  return (!glOnly && (await gpuTiles(canvas, lost).catch(reportFallback))) || glTiles(canvas, lost)
}
