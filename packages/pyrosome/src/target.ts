import { batch } from '@salpland/gpu'
import { onLoss } from './device'

/** A surface owns its multisample targets. Reallocate only on pixel size changes. */
export function createTarget(
  canvas: HTMLCanvasElement,
  device: GPUDevice,
  format: GPUTextureFormat,
  lost: () => void,
  background?: GPUColor,
  sampleCount = 4
) {
  // A canvas keeps the kind of its first context, so WebGL2 needs this one untouched.
  const release = onLoss(device, lost)
  const context = canvas.getContext('webgpu')
  if (!context) {
    release()
    return null
  }
  context.configure({ device, format, alphaMode: 'premultiplied' })
  let color: GPUTexture | undefined, depth: GPUTexture | undefined
  const target = (format: GPUTextureFormat) =>
    device.createTexture({
      size: [canvas.width, canvas.height],
      sampleCount,
      format,
      usage: GPUTextureUsage.RENDER_ATTACHMENT
    })
  let colorAttachment: GPURenderPassColorAttachment
  let descriptor: GPURenderPassDescriptor
  const commands: GPUCommandBuffer[] = []
  let encoder: GPUCommandEncoder
  return {
    begin() {
      const view = context.getCurrentTexture().createView()
      if (!depth || depth.width !== canvas.width || depth.height !== canvas.height) {
        color?.destroy()
        depth?.destroy()
        if (sampleCount > 1) color = target(format)
        depth = target('depth24plus')
        colorAttachment = {
          view: color?.createView() ?? view,
          loadOp: 'clear',
          storeOp: color ? 'discard' : 'store',
          clearValue: background ?? [0, 0, 0, 0]
        }
        descriptor = {
          colorAttachments: [colorAttachment],
          depthStencilAttachment: {
            view: depth.createView(),
            depthLoadOp: 'clear',
            depthClearValue: 1,
            depthStoreOp: 'discard'
          }
        }
      }
      encoder = device.createCommandEncoder()
      if (color) colorAttachment.resolveTarget = view
      else colorAttachment.view = view
      return encoder.beginRenderPass(descriptor)
    },
    end(pass: GPURenderPassEncoder, display = false) {
      pass.end()
      const command = encoder.finish()
      if (display && batch) batch.add(device.queue, command, canvas)
      else {
        commands[0] = command
        device.queue.submit(commands)
        commands.length = 0
      }
      colorAttachment.resolveTarget = undefined
    },
    dispose() {
      batch?.flush(canvas)
      release()
      color?.destroy()
      depth?.destroy()
      context.unconfigure()
    }
  }
}
