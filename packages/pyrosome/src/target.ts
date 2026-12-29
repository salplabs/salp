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
  let encoder: GPUCommandEncoder
  const commands: GPUCommandBuffer[] = []
  return {
    begin() {
      if (!depth || depth.width !== canvas.width || depth.height !== canvas.height) {
        color?.destroy()
        depth?.destroy()
        if (sampleCount > 1) color = target(format)
        depth = target('depth24plus')
        colorAttachment = {
          view: color?.createView() ?? context.getCurrentTexture().createView(),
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
      if (color) colorAttachment.resolveTarget = context.getCurrentTexture().createView()
      else colorAttachment.view = context.getCurrentTexture().createView()
      return encoder.beginRenderPass(descriptor)
    },
    end(pass: GPURenderPassEncoder) {
      pass.end()
      commands[0] = encoder.finish()
      device.queue.submit(commands)
      commands.length = 0
      colorAttachment.resolveTarget = undefined
    },
    dispose() {
      release()
      color?.destroy()
      depth?.destroy()
      context.unconfigure()
    }
  }
}
