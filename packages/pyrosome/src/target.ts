import { onLoss } from './device'

/**
 * How many triangles a frame can have whose targets live in tile memory. If it has more than the
 * graphics chip can hold, it can't be drawn without real memory: Chrome then loses the device, with
 * every canvas on it, and Safari leaves the old picture. On an Apple M chip, that happens somewhere
 * between 8 and 16 million, and smaller chips can hold less.
 */
const MOST_IN_TILES = 400_000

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
    throw new Error('No WebGPU context.')
  }
  context.configure({ device, format, alphaMode: 'premultiplied' })
  let color: GPUTexture | undefined, depth: GPUTexture | undefined
  let inTiles: boolean | undefined
  const target = (format: GPUTextureFormat) =>
    device.createTexture({
      size: [canvas.width, canvas.height],
      sampleCount,
      format,
      // Each frame clears them and keeps only the resolved image, so they need no memory in between.
      usage:
        GPUTextureUsage.RENDER_ATTACHMENT |
        (inTiles ? (GPUTextureUsage.TRANSIENT_ATTACHMENT ?? 0) : 0)
    })
  const free = () => {
    color?.destroy()
    depth?.destroy()
    color = depth = undefined
  }
  let encoder: GPUCommandEncoder
  return {
    /** `triangles` is how many the frame has at most. Leave it out if nobody knows. */
    begin(triangles = Infinity) {
      const fits = triangles <= MOST_IN_TILES
      if (depth?.width !== canvas.width || depth.height !== canvas.height || inTiles !== fits) {
        inTiles = fits
        free()
        if (sampleCount > 1) color = target(format)
        depth = target('depth24plus')
      }
      const image = context.getCurrentTexture().createView()
      encoder = device.createCommandEncoder()
      return encoder.beginRenderPass({
        colorAttachments: [
          {
            view: color?.createView() ?? image,
            resolveTarget: color && image,
            loadOp: 'clear',
            storeOp: color ? 'discard' : 'store',
            clearValue: background
          }
        ],
        depthStencilAttachment: {
          view: depth.createView(),
          depthLoadOp: 'clear',
          depthClearValue: 1,
          depthStoreOp: 'discard'
        }
      })
    },
    end(pass: GPURenderPassEncoder) {
      pass.end()
      device.queue.submit([encoder.finish()])
    },
    /**
     * Gives up the memory of the targets until the next frame, for a view that nobody sees. All
     * drawn frames have to be submitted before.
     */
    rest: free,
    dispose() {
      release()
      free()
      context.unconfigure()
    }
  }
}
