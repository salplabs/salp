import { reportFallback } from './fallback'
import { linkProgram } from './program'
import { createTarget } from './target'
import { acquireDevice } from './device'
import { glMaterialShader, gpuMaterialShader } from './materialShader'

export interface Pixels {
  width: number
  height: number
  data: Uint8Array | Uint8ClampedArray
}
export interface MaterialPass {
  upload(slot: number, image: Pixels | null, frame?: number): void
  draw(params: Float32Array<ArrayBuffer>): void
  dispose(): void
}
const bytes = 13 * 16

export function glMaterial(canvas: HTMLCanvasElement, lost: () => void): MaterialPass {
  const gl = canvas.getContext('webgl2', { alpha: true, antialias: true })
  if (!gl) throw new Error('No WebGL2 material surface available.')
  const program = linkProgram(gl, glMaterialShader(true), glMaterialShader(false))
  gl.useProgram(program)
  const buffer = gl.createBuffer()
  gl.bindBufferBase(gl.UNIFORM_BUFFER, 0, buffer)
  gl.bufferData(gl.UNIFORM_BUFFER, bytes, gl.DYNAMIC_DRAW)
  gl.enable(gl.DEPTH_TEST)
  gl.depthFunc(gl.LEQUAL)
  gl.enable(gl.BLEND)
  gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
  const textures: (WebGLTexture | null)[] = Array(7).fill(null)
  const blank = gl.createTexture()
  gl.bindTexture(gl.TEXTURE_2D, blank)
  gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, 1, 1)
  for (let i = 0; i < 7; i++) {
    gl.uniform1i(gl.getUniformLocation(program, 't' + i), i)
    gl.activeTexture(gl.TEXTURE0 + i)
    gl.bindTexture(gl.TEXTURE_2D, blank)
  }
  const sizes = new Int32Array(14)
  canvas.addEventListener('webglcontextlost', lost)
  return {
    upload(slot, image, frame = -1) {
      gl.activeTexture(gl.TEXTURE0 + slot)
      if (!image) {
        gl.deleteTexture(textures[slot]!)
        textures[slot] = null
        gl.bindTexture(gl.TEXTURE_2D, blank)
        return
      }
      const { width, data } = image
      const height = frame < 0 ? image.height : width
      const offset = frame < 0 ? 0 : frame * width * height * 4
      if (!textures[slot] || sizes[slot * 2] !== width || sizes[slot * 2 + 1] !== height) {
        gl.deleteTexture(textures[slot]!)
        const texture = (textures[slot] = gl.createTexture())
        gl.bindTexture(gl.TEXTURE_2D, texture)
        gl.texStorage2D(gl.TEXTURE_2D, 1, slot === 0 ? gl.SRGB8_ALPHA8 : gl.RGBA8, width, height)
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
        sizes[slot * 2] = width
        sizes[slot * 2 + 1] = height
      }
      gl.texSubImage2D(
        gl.TEXTURE_2D,
        0,
        0,
        0,
        width,
        height,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        data,
        offset
      )
    },
    draw(params) {
      gl.viewport(0, 0, canvas.width, canvas.height)
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT)
      gl.bufferSubData(gl.UNIFORM_BUFFER, 0, params)
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 2 * (params[18]! + 1), 5 + params[19]!)
    },
    dispose() {
      canvas.removeEventListener('webglcontextlost', lost)
      for (const texture of textures) gl.deleteTexture(texture)
      gl.deleteTexture(blank)
      gl.deleteProgram(program)
      gl.deleteBuffer(buffer)
    }
  }
}

const programs = new WeakMap<GPUDevice, Promise<GPURenderPipeline>>()
async function pipeline(device: GPUDevice, format: GPUTextureFormat) {
  const module = device.createShaderModule({ code: gpuMaterialShader() })
  const blend: GPUBlendComponent = { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' }
  return device.createRenderPipelineAsync({
    layout: 'auto',
    vertex: { module, entryPoint: 'vertex' },
    primitive: { topology: 'triangle-strip' },
    depthStencil: { format: 'depth24plus', depthWriteEnabled: true, depthCompare: 'less-equal' },
    multisample: { count: 4 },
    fragment: {
      module,
      entryPoint: 'fragment',
      targets: [{ format, blend: { color: blend, alpha: blend } }]
    }
  })
}

export async function gpuMaterial(
  canvas: HTMLCanvasElement,
  lost: () => void
): Promise<MaterialPass | null> {
  const connection = await acquireDevice()
  if (!connection) return null
  const { device, format, listeners } = connection
  let pending = programs.get(device)
  if (!pending) programs.set(device, (pending = pipeline(device, format)))
  const program = await pending
  const target = createTarget(canvas, device, format)
  if (!target) return null
  const buffer = device.createBuffer({
    size: bytes,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
  })
  const sampler = device.createSampler({ minFilter: 'linear', magFilter: 'nearest' })
  const textures: (GPUTexture | null)[] = Array(7).fill(null)
  const blank = device.createTexture({
    size: [1, 1],
    format: 'rgba8unorm',
    usage: GPUTextureUsage.TEXTURE_BINDING
  })
  const empty = blank.createView()
  const entries: GPUBindGroupEntry[] = [
    { binding: 0, resource: { buffer } },
    { binding: 1, resource: sampler }
  ]
  for (let i = 0; i < 7; i++) entries.push({ binding: i + 2, resource: empty })
  const layout = program.getBindGroupLayout(0)
  let bindings: GPUBindGroup | undefined
  listeners.add(lost)
  return {
    upload(slot, image, frame = -1) {
      let texture = textures[slot]
      if (!image) {
        texture?.destroy()
        textures[slot] = null
        entries[slot + 2]!.resource = empty
        bindings = undefined
        return
      }
      const { width, data } = image
      const height = frame < 0 ? image.height : width
      const offset = frame < 0 ? 0 : frame * width * height * 4
      if (!texture || texture.width !== width || texture.height !== height) {
        texture?.destroy()
        texture = textures[slot] = device.createTexture({
          size: [width, height],
          format: slot === 0 ? 'rgba8unorm-srgb' : 'rgba8unorm',
          usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING
        })
        entries[slot + 2]!.resource = texture.createView()
        bindings = undefined
      }
      device.queue.writeTexture(
        { texture },
        data as Uint8Array<ArrayBuffer>,
        { offset, bytesPerRow: width * 4 },
        [width, height]
      )
    },
    draw(params) {
      bindings ??= device.createBindGroup({ layout, entries })
      device.queue.writeBuffer(buffer, 0, params)
      const pass = target.begin()
      pass.setPipeline(program)
      pass.setBindGroup(0, bindings)
      pass.draw(2 * (params[18]! + 1), 5 + params[19]!)
      target.end(pass)
    },
    dispose() {
      listeners.delete(lost)
      for (const texture of textures) texture?.destroy()
      blank.destroy()
      buffer.destroy()
      target.dispose()
    }
  }
}
export async function openMaterial(canvas: HTMLCanvasElement, lost: () => void) {
  return (await gpuMaterial(canvas, lost).catch(reportFallback)) ?? glMaterial(canvas, lost)
}
