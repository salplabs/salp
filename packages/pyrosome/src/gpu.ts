import { batch as displayBatch } from '@salpland/gpu'
import {
  varyings,
  fragmentEntry,
  vertexEntry,
  bindings,
  writable,
  bind,
  bindingLayout,
  uniformSlot,
  imageSlot,
  samplerSlot,
  variants
} from './pipeline'
import { spriteTextures } from './spriteTextures'
import { gpuPrimitive } from './primitive'
import { gpuGround } from './ground'
import { createTarget } from './target'
import { perDevice, spriteTexture } from './device'
import type { BillboardSurface } from './billboards'
import {
  SpriteStream,
  spriteShader,
  BILLBOARD_FIELDS,
  spriteLayouts,
  type BillboardMode
} from './billboards'

const body = spriteShader(true)
const shader = /* wgsl */ `
${varyings('uv:vec2f', 'tint:vec4f')}
${bindings('<uniform> transform: mat4x4f', ' sprite: texture_2d<f32>', ' pixels: sampler')}
${vertexEntry('@builtin(vertex_index) i:u32', 'center:vec3f', 'q:vec4f', 'extent:vec2f', 'tint:vec4f', 'rect:vec4f')}
  let uv=vec2f(f32(i&1u),f32(i>>1u));
  ${body.vertex}
  p.z=(p.z+p.w)*0.5;
  return Out(p,rect.xy+uv*rect.zw,tint);
}
override mode:u32;
${fragmentEntry}
  let uv=in.uv;let tint=in.tint;
  ${body.fragment}
}`

async function compile(device: GPUDevice, format: GPUTextureFormat, samples: number) {
  const layout = bindingLayout(device, uniformSlot, imageSlot, samplerSlot)
  const make = variants(device, format, shader, layout)
  function pipeline(mode: BillboardMode | 'glow', layout: (typeof spriteLayouts)[number]) {
    const buffers: GPUVertexBufferLayout[] = []
    for (const fixed of [false, true]) {
      const attributes: GPUVertexAttribute[] = []
      BILLBOARD_FIELDS.forEach(([, size], shaderLocation) => {
        const offset = layout[shaderLocation + 1]!
        if (offset < 0 === fixed)
          attributes.push({
            shaderLocation,
            offset: (offset + (fixed ? 17 - layout[0] : 0)) * 4,
            format: `float32x${size}` as GPUVertexFormat
          })
      })
      if (attributes.length)
        buffers.push({ attributes, stepMode: 'instance', arrayStride: fixed ? 0 : layout[0] * 4 })
    }
    const blend = mode === 'add' || mode === 'blend' || mode === 'glow'
    const dstFactor = mode === 'add' ? 'one' : 'one-minus-src-alpha'
    return make({
      samples,
      depth: mode !== 'glow',
      mode: mode === 'alpha' ? 1 : mode === 'opaque' ? 2 : mode === 'glow' ? 3 : 0,
      blend: blend && {
        color: { srcFactor: 'src-alpha', dstFactor },
        alpha: { srcFactor: mode === 'add' ? 'src-alpha' : 'one', dstFactor }
      },
      buffers
    })
  }
  const pipelines = await Promise.all(
    (['alpha', 'opaque', 'add', 'blend', 'glow'] as const).map(
      async mode =>
        [mode, await Promise.all(spriteLayouts.map(layout => pipeline(mode, layout)))] as const
    )
  )
  return {
    layout,
    pipelines: Object.fromEntries(pipelines),
    sampler: device.createSampler()
  }
}

const open = perDevice(compile)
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
  const gpu = await open(samples)
  if (!gpu) return null
  const { device, format } = gpu
  const { layout, pipelines, sampler } = gpu.programs
  let grid: ReturnType<typeof gpuGround> | undefined
  if (!shared) {
    canvas.width = width
    canvas.height = height
  }
  const target = shared ? null : createTarget(canvas, device, format, onLost, background, samples)
  if (!target && !shared) return null
  let pass: GPURenderPassEncoder
  const sprites = spriteTextures(
    image => spriteTexture(device, image),
    texture => texture.destroy()
  )
  function batch(
    image: HTMLImageElement | { width: number; height: number; data: Uint8Array },
    capacity: number,
    mode: BillboardMode | 'glow'
  ) {
    const texture = sprites.acquire(image)
    let disposed = false
    const packed = new SpriteStream()
    let vertices: GPUBuffer | undefined
    const transform = writable(device, 64)
    const bindings = bind(device, layout, { buffer: transform }, texture.createView(), sampler)
    return {
      draw(
        matrix: Float32Array<ArrayBuffer>,
        stream: Float32Array<ArrayBuffer>,
        count: number,
        centersOnly = false
      ) {
        if (!count) return
        const compact = packed.pack(stream, count, centersOnly)
        const stride = spriteLayouts[packed.layout]![0],
          prefix = 17 - stride
        const length = count * stride + prefix
        if (!vertices || vertices.size < length * 4) {
          capacity = Math.max(capacity, count)
          vertices?.destroy()
          vertices = writable(device, 4 * (capacity * stride + prefix), GPUBufferUsage.VERTEX)
        }
        device.queue.writeBuffer(transform, 0, matrix)
        device.queue.writeBuffer(vertices, 0, compact ? packed.data : stream, 0, length)
        pass.setPipeline(pipelines[mode]![packed.layout]!)
        pass.setBindGroup(0, bindings)
        pass.setVertexBuffer(0, vertices, prefix * 4)
        if (prefix) pass.setVertexBuffer(1, vertices, 0, prefix * 4)
        pass.draw(4, count)
      },
      dispose() {
        if (disposed) return
        disposed = true
        displayBatch?.flush(canvas)
        sprites.release(image)
        vertices?.destroy()
        transform.destroy()
      }
    }
  }
  return {
    canvas,
    batch,
    primitive(input) {
      return gpuPrimitive(canvas, device, format, () => pass, input, samples)
    },
    ground(matrix, params) {
      grid ??= gpuGround(device, format, samples)
      grid.draw(pass, matrix, params)
    },
    begin() {
      return (pass = shared ? shared() : target!.begin())
    },
    end() {
      target?.end(pass)
    },
    dispose() {
      displayBatch?.flush(canvas)
      sprites.dispose()
      grid?.dispose()
      target?.dispose()
    }
  }
}

export { createTarget }
