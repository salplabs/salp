import { writable, variants, bind } from './pipeline'
import { tryGpu } from './fallback'
import { paintTexture as paintGl, watchContext, glSurface, linkProgram, glTexture } from './program'
import { createTarget } from './target'
import type { PixelRect } from './entity'
import { paintTexture as paintGpu, perDevice } from './device'
import { glMaterialShader, gpuMaterialShader } from './materialShader'

export interface Pixels {
  width: number
  height: number
  data: Uint8Array | Uint8ClampedArray
}
export interface MaterialPass {
  upload(slot: number, image: Pixels | null, frame?: number, rect?: PixelRect): void
  draw(params: Float32Array<ArrayBuffer>): void
  dispose(): void
}
const bytes = 13 * 16

export function glMaterial(canvas: HTMLCanvasElement, lost: () => void): MaterialPass {
  const gl = glSurface(canvas)
  if (!gl) throw new Error('No WebGL2 material surface available.')
  const program = linkProgram(gl, glMaterialShader(true), glMaterialShader(false))
  gl.useProgram(program)
  const buffer = gl.createBuffer()
  gl.bindBufferBase(gl.UNIFORM_BUFFER, 0, buffer)
  gl.bufferData(gl.UNIFORM_BUFFER, bytes, gl.DYNAMIC_DRAW)
  gl.enable(gl.BLEND)
  const textures: (WebGLTexture | null)[] = Array(7).fill(null)
  const blank = glTexture(gl, 0, gl.RGBA8, 1, 1)
  for (let i = 0; i < 7; i++) {
    gl.uniform1i(gl.getUniformLocation(program, 't' + i), i)
    gl.activeTexture(gl.TEXTURE0 + i)
    gl.bindTexture(gl.TEXTURE_2D, blank)
  }
  const sizes = new Int32Array(14)
  const releaseContext = watchContext(canvas, gl, lost)
  return {
    upload(slot, image, frame = -1, rect) {
      gl.activeTexture(gl.TEXTURE0 + slot)
      if (!image) {
        gl.deleteTexture(textures[slot]!)
        textures[slot] = null
        gl.bindTexture(gl.TEXTURE_2D, blank)
        return
      }
      const { width } = image
      const height = frame < 0 ? image.height : width
      if (!textures[slot] || sizes[slot * 2] !== width || sizes[slot * 2 + 1] !== height) {
        gl.deleteTexture(textures[slot]!)
        textures[slot] = glTexture(
          gl,
          slot,
          slot === 0 ? gl.SRGB8_ALPHA8 : gl.RGBA8,
          width,
          height,
          gl.LINEAR
        )
        rect = undefined
        sizes[slot * 2] = width
        sizes[slot * 2 + 1] = height
      }
      paintGl(gl, image, rect, frame)
    },
    draw(params) {
      gl.viewport(0, 0, canvas.width, canvas.height)
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT)
      gl.bufferSubData(gl.UNIFORM_BUFFER, 0, params)
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 2 * (params[18]! + 1), 5 + params[19]!)
    },
    dispose() {
      releaseContext()
      for (const texture of textures) gl.deleteTexture(texture)
      gl.deleteTexture(blank)
      gl.deleteProgram(program)
      gl.deleteBuffer(buffer)
    }
  }
}

async function pipeline(device: GPUDevice, format: GPUTextureFormat) {
  return variants(device, format, gpuMaterialShader())({ blend: true, write: true })
}

const open = perDevice(pipeline)
export async function gpuMaterial(
  canvas: HTMLCanvasElement,
  lost: () => void
): Promise<MaterialPass | null> {
  const gpu = await open(0)
  if (!gpu) return null
  const { device, format, programs: program } = gpu
  const target = createTarget(canvas, device, format, lost)
  if (!target) return null
  const buffer = writable(device, bytes)
  const sampler = device.createSampler({ minFilter: 'linear', magFilter: 'nearest' })
  const textures: (GPUTexture | null)[] = Array(7).fill(null)
  const blank = device.createTexture({
    size: [1, 1],
    format: 'rgba8unorm',
    usage: GPUTextureUsage.TEXTURE_BINDING
  })
  const empty = blank.createView()
  const views: GPUTextureView[] = Array(7).fill(empty)
  const layout = program.getBindGroupLayout(0)
  let bindings: GPUBindGroup | undefined
  return {
    upload(slot, image, frame = -1, rect) {
      let texture = textures[slot]
      if (!image) {
        texture?.destroy()
        textures[slot] = null
        views[slot] = empty
        bindings = undefined
        return
      }
      const { width } = image
      const height = frame < 0 ? image.height : width
      if (!texture || texture.width !== width || texture.height !== height) {
        texture?.destroy()
        texture = textures[slot] = device.createTexture({
          size: [width, height],
          format: slot === 0 ? 'rgba8unorm-srgb' : 'rgba8unorm',
          usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING
        })
        rect = undefined
        views[slot] = texture.createView()
        bindings = undefined
      }
      paintGpu(device, image, texture, rect, frame)
    },
    draw(params) {
      bindings ??= bind(device, layout, { buffer }, sampler, ...views)
      device.queue.writeBuffer(buffer, 0, params)
      const pass = target.begin()
      pass.setPipeline(program)
      pass.setBindGroup(0, bindings)
      pass.draw(2 * (params[18]! + 1), 5 + params[19]!)
      target.end(pass)
    },
    dispose() {
      for (const texture of textures) texture?.destroy()
      blank.destroy()
      buffer.destroy()
      target.dispose()
    }
  }
}
export async function openMaterial(canvas: HTMLCanvasElement, lost: () => void) {
  return (await tryGpu(() => gpuMaterial(canvas, lost))) ?? glMaterial(canvas, lost)
}
