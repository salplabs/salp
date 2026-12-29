import { spriteTextures } from './spriteTextures'
import { gpuPrimitive } from './primitive'
import { gpuGround } from './ground'
import { createTarget } from './target'
import { acquireDevice } from './device'
import type { BillboardSurface } from './billboards'
import { BILLBOARD_FIELDS, BILLBOARD_STRIDE, type BillboardMode } from './billboards'

const shader = /* wgsl */ `
struct Vertex {
  @builtin(position) clip: vec4f,
  @location(0) uv: vec2f,
  @location(1) tint: vec4f
}
@group(0) @binding(0) var<uniform> transform: mat4x4f;
@group(0) @binding(1) var sprite: texture_2d<f32>;
@group(0) @binding(2) var pixels: sampler;
@vertex fn vertex(@builtin(vertex_index) i:u32, @location(0) center:vec3f,
  @location(1) q:vec4f, @location(2) size:vec2f, @location(3) tint:vec4f,
  @location(4) rect:vec4f) -> Vertex {
  let uv=vec2f(f32(i&1u),f32(i>>1u));
  let v=vec3f((uv*2.-1.)*vec2f(1.,-1.)*size,0.);
  let rotated=v+2.*cross(q.xyz,cross(q.xyz,v)+q.w*v);
  var p=transform*vec4f(center+rotated,1.);
  // Host cameras supply GL clip depth.
  p.z=(p.z+p.w)*0.5;
  return Vertex(p,rect.xy+uv*rect.zw,tint);
}
override mode:u32;
@fragment fn fragment(in:Vertex)->@location(0) vec4f {
  if(mode==3u){
    let a=0.36*pow(max(0.,1.-length(in.uv-0.5)*(64./31.)),2.);
    let grain=fract(sin(dot(in.clip.xy,vec2f(12.9898,78.233)))*43758.5453)-0.5;
    return vec4f(in.tint.rgb,max(0.,a+grain*min(a,0.012)));
  }
  let texel=textureSample(sprite,pixels,in.uv);
  if(mode==1u && texel.a<0.5){discard;}
  if(mode!=0u){return vec4f(texel.rgb*in.tint.rgb,1.);}
  return texel*in.tint;
}`

type Connection = NonNullable<Awaited<ReturnType<typeof acquireDevice>>>
const plain = new WeakMap<GPUDevice, ReturnType<typeof compile>>()
const multisampled = new WeakMap<GPUDevice, ReturnType<typeof compile>>()
async function compile(connection: Connection, samples: number) {
  const { device, format } = connection
  const module = device.createShaderModule({ code: shader })
  const layout = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPUShaderStage.VERTEX, buffer: {} },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: {} },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, sampler: {} }
    ]
  })
  const pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [layout] })
  const attributes = BILLBOARD_FIELDS.map(([, size, offset], shaderLocation) => ({
    shaderLocation,
    offset: offset * 4,
    format: `float32x${size}` as GPUVertexFormat
  }))
  function pipeline(mode: BillboardMode | 'glow') {
    const blend = mode === 'add' || mode === 'blend' || mode === 'glow'
    const dstFactor = mode === 'add' ? 'one' : 'one-minus-src-alpha'
    return device.createRenderPipelineAsync({
      layout: pipelineLayout,
      vertex: {
        module,
        entryPoint: 'vertex',
        buffers: [{ arrayStride: BILLBOARD_STRIDE * 4, stepMode: 'instance', attributes }]
      },
      primitive: { topology: 'triangle-strip' },
      depthStencil: {
        format: 'depth24plus',
        depthWriteEnabled: !blend,
        depthCompare: mode === 'glow' ? 'always' : 'less-equal'
      },
      multisample: { count: samples },
      fragment: {
        module,
        entryPoint: 'fragment',
        constants: { mode: mode === 'alpha' ? 1 : mode === 'opaque' ? 2 : mode === 'glow' ? 3 : 0 },
        targets: [
          {
            format,
            blend: blend
              ? {
                  color: { srcFactor: 'src-alpha', dstFactor },
                  alpha: { srcFactor: mode === 'add' ? 'src-alpha' : 'one', dstFactor }
                }
              : undefined
          }
        ]
      }
    })
  }
  const [alpha, opaque, add, blend, glow] = await Promise.all([
    pipeline('alpha'),
    pipeline('opaque'),
    pipeline('add'),
    pipeline('blend'),
    pipeline('glow')
  ])
  return {
    listeners: connection.listeners,
    device,
    format,
    layout,
    pipelines: { alpha, opaque, add, blend, glow },
    sampler: device.createSampler()
  }
}

/** One fixed-size multisampled target reused by all particle gallery cards. */
export async function createBillboardSurface(
  width: number,
  height: number,
  onLost: () => void,
  background?: import('./billboards').Background,
  canvas = document.createElement('canvas'),
  shared?: () => GPURenderPassEncoder,
  samples = 4
): Promise<BillboardSurface | null> {
  const connection = await acquireDevice()
  if (!connection) return null
  const programs = samples === 4 ? multisampled : plain
  let pending = programs.get(connection.device)
  if (!pending) programs.set(connection.device, (pending = compile(connection, samples)))
  const gpu = await pending
  const { device, format, layout, pipelines, sampler } = gpu
  let grid: ReturnType<typeof gpuGround> | undefined
  if (!shared) {
    canvas.width = width
    canvas.height = height
  }
  const target = shared ? null : createTarget(canvas, device, format, background, samples)
  if (!target && !shared) return null
  if (!shared) gpu.listeners.add(onLost)
  let pass: GPURenderPassEncoder
  const sprites = spriteTextures(
    image => {
      const texture = device.createTexture({
        size: [image.width, image.height],
        format: 'rgba8unorm',
        usage:
          GPUTextureUsage.COPY_DST |
          GPUTextureUsage.TEXTURE_BINDING |
          GPUTextureUsage.RENDER_ATTACHMENT
      })
      if ('data' in image)
        device.queue.writeTexture(
          { texture },
          image.data as Uint8Array<ArrayBuffer>,
          { bytesPerRow: image.width * 4 },
          [image.width, image.height]
        )
      else
        device.queue.copyExternalImageToTexture({ source: image }, { texture }, [
          image.width,
          image.height
        ])
      return texture
    },
    texture => texture.destroy()
  )
  function batch(
    image: HTMLImageElement | { width: number; height: number; data: Uint8Array },
    capacity: number,
    mode: BillboardMode | 'glow'
  ) {
    const texture = sprites.acquire(image)
    let disposed = false
    const vertexBuffer = () =>
      device.createBuffer({
        size: capacity * BILLBOARD_STRIDE * 4,
        usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST
      })
    let vertices = vertexBuffer()
    const transform = device.createBuffer({
      size: 64,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    })
    const bindings = device.createBindGroup({
      layout,
      entries: [
        { binding: 0, resource: { buffer: transform } },
        { binding: 1, resource: texture.createView() },
        { binding: 2, resource: sampler }
      ]
    })
    return {
      draw(matrix: Float32Array<ArrayBuffer>, stream: Float32Array<ArrayBuffer>, count: number) {
        if (!count) return
        if (count > capacity) {
          capacity = stream.length / BILLBOARD_STRIDE
          vertices.destroy()
          vertices = vertexBuffer()
        }
        device.queue.writeBuffer(transform, 0, matrix)
        device.queue.writeBuffer(vertices, 0, stream, 0, count * BILLBOARD_STRIDE)
        pass.setPipeline(pipelines[mode])
        pass.setBindGroup(0, bindings)
        pass.setVertexBuffer(0, vertices)
        pass.draw(4, count)
      },
      dispose() {
        if (disposed) return
        disposed = true
        sprites.release(image)
        vertices.destroy()
        transform.destroy()
      }
    }
  }
  return {
    canvas,
    batch,
    primitive(input) {
      return gpuPrimitive(device, format, () => pass, input, samples)
    },
    ground(matrix, params) {
      grid ??= gpuGround(device, format, samples)
      grid.draw(pass, matrix, params)
    },
    begin() {
      pass = shared ? shared() : target!.begin()
    },
    end() {
      target?.end(pass)
    },
    dispose() {
      sprites.dispose()
      grid?.dispose()
      if (!shared) gpu.listeners.delete(onLost)
      target?.dispose()
    }
  }
}
